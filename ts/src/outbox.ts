/** Messages for a terminal chat that cannot read them yet. Claude reads typed
 *  text only when its reply ends, so the daemon keeps the text until then and
 *  you can edit or unsend it. Only the daemon writes this file. */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { monitorDir } from "./monitor.ts";

export type HeldState = "held" | "sending" | "unsure";
export interface Held {
  id: string;
  text: string;
  images: string[];
  at: number;
  state: HeldState;
  error?: string;
}
export interface OutboxChat {
  profile: string;
  sid: string;
  items: Held[];
}

const MAX_TEXT = 128 * 1024,
  MAX_PER_CHAT = 50;

export class Outbox {
  private chats = new Map<string, OutboxChat>();
  private listeners = new Set<() => void>();

  constructor(private file = join(monitorDir(), "outbox.json")) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as OutboxChat[];
      for (const c of saved) {
        // The daemon stopped while it typed these: they may or may not be in the terminal.
        for (const i of c.items) if (i.state === "sending") i.state = "unsure";
        if (c.items.length) this.chats.set(key(c.profile, c.sid), c);
      }
    } catch {}
  }

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  view(): { chats: OutboxChat[] } {
    return { chats: [...this.chats.values()] };
  }

  items(profile: string, sid: string): Held[] {
    return this.chats.get(key(profile, sid))?.items ?? [];
  }

  add(profile: string, sid: string, text: string, images: string[]): Held {
    if (text.length > MAX_TEXT) throw new Error("Message too long");
    const k = key(profile, sid),
      chat = this.chats.get(k) ?? { profile, sid, items: [] };
    if (chat.items.length >= MAX_PER_CHAT) throw new Error("Too many messages are waiting for this chat");
    const item: Held = { id: randomBytes(6).toString("hex"), text, images, at: Date.now(), state: "held" };
    chat.items.push(item);
    this.chats.set(k, chat);
    this.changed();
    return item;
  }

  /** Edit and unsend work only while the text has not gone to the terminal. */
  edit(profile: string, sid: string, id: string, text: string) {
    const item = this.find(profile, sid, id);
    if (text.length > MAX_TEXT) throw new Error("Message too long");
    item.text = text;
    item.state = "held";
    delete item.error;
    this.changed();
    return item;
  }

  unsend(profile: string, sid: string, id: string) {
    this.find(profile, sid, id);
    this.remove(profile, sid, [id]);
  }

  /** Marks items as on their way, before any key is typed, so a crash shows them as unsure. */
  sending(profile: string, sid: string, ids: string[]) {
    for (const i of this.items(profile, sid)) if (ids.includes(i.id)) i.state = "sending";
    this.changed();
  }

  failed(profile: string, sid: string, ids: string[], error: string) {
    for (const i of this.items(profile, sid))
      if (ids.includes(i.id)) {
        i.state = "held";
        i.error = error;
      }
    this.changed();
  }

  remove(profile: string, sid: string, ids: string[]) {
    const k = key(profile, sid),
      chat = this.chats.get(k);
    if (!chat) return;
    chat.items = chat.items.filter((i) => !ids.includes(i.id));
    if (!chat.items.length) this.chats.delete(k);
    this.changed();
  }

  private find(profile: string, sid: string, id: string) {
    const item = this.items(profile, sid).find((i) => i.id === id);
    if (!item) throw new Error("This message was already sent or removed");
    if (item.state === "sending") throw new Error("This message is being typed into the terminal now");
    return item;
  }

  private changed() {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = this.file + ".tmp";
    writeFileSync(temp, JSON.stringify([...this.chats.values()], null, 2) + "\n", { mode: 0o600 });
    renameSync(temp, this.file);
    for (const fn of this.listeners) fn();
  }
}

const key = (profile: string, sid: string) => `${profile}|${sid}`;

/** Local agent dashboard. Bind loopback only; authenticate every API request. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  createReadStream,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  rmSync,
  realpathSync,
  watch,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { platform } from "node:os";
import { basename, isAbsolute, relative, resolve } from "node:path";

import { debug } from "./debug.ts";
import { fileStat, fileToSend, previewFile, previewTicket } from "./paths.ts";
import {
  remoteConversationCounts,
  hostDisplayName,
  lastPingedAt,
  recordPing,
  renderRemoteTranscript,
} from "./remote.ts";
import {
  relativeTime,
  codexRoots,
  conversationCounts,
  projectsRoots,
  prettyPath,
  renderTranscript,
  sessionId,
  type Line,
  type Session,
} from "./store.ts";
import { Search } from "./search.ts";
import { SearchBusyError, localSearch } from "./searchpool.ts";
import { join } from "node:path";
import {
  Monitor,
  dashboardProfiles,
  monitorDir,
  type LiveRecord,
} from "./monitor.ts";
import { AgentWorkspace } from "./agents.ts";
import { ChatFeeds } from "./chatfeed.ts";
import { Deltas } from "./delta.ts";
import { addItem, allLists, projectName, setItem, todoDir } from "./todo.ts";
import { Outbox } from "./outbox.ts";
import { Sleeper, transcriptFacts } from "./sleeper.ts";
import {
  answerMenu,
  capturePane,
  bootTime,
  codexHolder,
  endChat,
  inShell,
  isAgy,
  paneSpots,
  procStart,
  resuming,
  queueCodex,
  sendKey,
  startInTmux,
  startOf,
  stopPane,
  sendToPane,
  takeOver,
  tmuxStart,
  typeInShell,
  typeText,
  reopen,
  zoomPane,
} from "./live.ts";
import { Devices, tailscaleHost } from "./devices.ts";
import {
  MAX_UPLOAD,
  pruneUploads,
  saveUpload,
  uploadIds,
  uploadPath,
  uploadStats,
  uploadType,
  withPaths,
} from "./uploads.ts";
import { serviceState } from "./service.ts";

function json(res: ServerResponse, code: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json" });
  res.end(text);
}

/** Best-effort open in the default browser; the URL is always printed too. */
export function openBrowser(url: string): void {
  const cmd =
    platform() === "darwin"
      ? "open"
      : platform() === "win32"
        ? "cmd"
        : "xdg-open";
  const args = platform() === "win32" ? ["/c", "start", "", url] : [url];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).unref();
  } catch {
    /* no opener; the printed URL still works */
  }
}

export function isPermittedHost(
  hostHeader: string | undefined,
  permittedPort: number,
): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.trim().toLowerCase();
  const allowed = new Set([
    `127.0.0.1:${permittedPort}`,
    `localhost:${permittedPort}`,
    `[::1]:${permittedPort}`,
  ]);
  if (permittedPort === 80) {
    allowed.add("127.0.0.1");
    allowed.add("localhost");
    allowed.add("[::1]");
  }
  return allowed.has(host);
}

/** A request from this Mac itself. A proxy such as Tailscale Serve also connects
 *  from loopback, so the Host header alone cannot tell; a proxy adds forwarding
 *  headers, which a browser or app on the Mac does not send. */
export function isLocalRequest(req: IncomingMessage, port: number): boolean {
  const h = req.headers;
  return (
    isPermittedHost(h.host, port) &&
    !h["x-forwarded-for"] &&
    !h["x-forwarded-host"] &&
    !h["forwarded"]
  );
}

export function resolveConfiguredHost(
  requested: string,
  configuredHosts: string[],
): string | undefined {
  const exact = configuredHosts.find((h) => h === requested);
  if (exact) return exact;
  const byDisplayName = configuredHosts.filter(
    (h) => hostDisplayName(h) === requested,
  );
  if (byDisplayName.length === 1) return byDisplayName[0];
  return undefined;
}

function safeRealPath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

export function isPathContained(
  targetPath: string,
  parentDir: string,
): boolean {
  const rel = relative(parentDir, targetPath);
  return !rel.startsWith("..") && !isAbsolute(rel);
}

export function createWebServer(
  hosts: string[],
  port = 0,
  token = randomBytes(16).toString("hex"),
) {
  const profiles = dashboardProfiles();
  const monitor = new Monitor({ roots: profiles });
  const workspace = new AgentWorkspace(profiles);
  const devices = new Devices();
  // A phone may retry a send after a dropped connection; one clientId runs once.
  const sent = new Map<string, { at: number; value?: unknown }>();
  // Agents moved to tmux, until Claude records the session itself. It does that
  // only after a folder trust question, which the terminal view can answer.
  const started = new Map<string, LiveRecord>();
  const terminalOf = (profile: string, sid: string) => {
    const key = `${profile}|${sid}`,
      real = monitor.live(profile, sid);
    if (real) started.delete(key);
    const r = real ?? started.get(key);
    if (r && !real && procStart(r.pid) !== r.procStart) {
      started.delete(key);
      return undefined;
    }
    return r;
  };
  /** A waking chat's terminal, found by its resume process, so a startup
   *  question can be answered here before Claude records the session. */
  const terminalOrStarting = async (profile: string, sid: string) => {
    const r = terminalOf(profile, sid);
    if (r || sleeper.row(profile, sid)?.state !== "waking") return r;
    const s = await resuming(profile, sid);
    if (s?.tmux) started.set(`${profile}|${sid}`, s);
    return s?.tmux ? s : undefined;
  };
  const readJson = async (req: IncomingMessage, max: number) => {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (Buffer.byteLength(body) > max) throw new Error("Request too large");
    }
    return JSON.parse(body || "{}");
  };
  let monitorStarted = false;
  const startMonitor = () => {
    if (!monitorStarted) {
      monitorStarted = true;
      monitor.start();
      // The first full-text search then answers from memory.
      localSearch.warm();
    }
  };
  // Streams that asked for deltas (?delta=1) get the full snapshot once, then only
  // what changed. Older apps keep getting full snapshots.
  const peers = new Set<ServerResponse>(),
    deltaPeers = new Set<ServerResponse>(),
    chatPeers = new Set<ServerResponse>(),
    // The device id of each phone stream; Mac streams are not in it.
    phoneOf = new Map<ServerResponse, string>();
  const forget = (peer: ServerResponse) => {
    peers.delete(peer);
    deltaPeers.delete(peer);
    chatPeers.delete(peer);
    phoneOf.delete(peer);
  };
  /** Ends the streams of phones that are no longer paired. Runs after a removal
   *  here and on each heartbeat, for a device file changed some other way. */
  const dropUnpaired = () => {
    if (!phoneOf.size) return;
    const paired = new Set(devices.list().map((d) => d.id));
    for (const [peer, id] of phoneOf)
      if (!paired.has(id)) {
        forget(peer);
        peer.destroy();
      }
  };
  const write = (peer: ServerResponse, frame: string) => {
    // A peer that cannot keep up is closed; it reconnects and starts from a snapshot.
    if (peer.writableLength > 2 * 1024 * 1024) {
      peer.end();
      forget(peer);
    } else peer.write(frame);
  };
  const sse = (event: string, value: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;
  /** Sign-in output stays on the Mac. Phones never get `logins`, not in the
   *  snapshot and not in a delta, so they need no delta state of their own. */
  const phoneView = (v: any) =>
    v?.logins !== undefined
      ? { ...v, logins: undefined }
      : v?.set?.logins !== undefined
        ? { ...v, set: { ...v.set, logins: undefined } }
        : v;
  const send = (set: Set<ServerResponse>, event: string, value: unknown) => {
    let mac: string | undefined, phone: string | undefined;
    for (const peer of set)
      write(
        peer,
        phoneOf.has(peer)
          ? (phone ??= sse(event, phoneView(value)))
          : (mac ??= sse(event, value)),
      );
  };
  const streams = {
    metrics: { deltas: new Deltas(), read: () => monitor.snapshot() },
    workspace: { deltas: new Deltas(), read: () => workspace.snapshot() },
  };
  /** Sends what changed to every stream; returns the snapshot it compared. */
  const flush = (name: keyof typeof streams) => {
    const s = streams[name],
      snap = s.read(),
      delta = s.deltas.next(snap);
    if (delta) send(deltaPeers, name + "-delta", delta);
    if (peers.size) send(peers, name, snap);
    return snap;
  };
  monitor.subscribe(() => flush("metrics"));
  // Agents change on every streamed token; one frame per 16 ms is enough.
  let workspaceQueued: ReturnType<typeof setTimeout> | undefined;
  workspace.subscribe(() => {
    workspaceQueued ??= setTimeout(() => {
      workspaceQueued = undefined;
      flush("workspace");
    }, 16);
  });
  const chats = new ChatFeeds();
  // Messages for a terminal chat that is busy. Claude reads typed text only when its
  // reply ends, so they wait here, where they can still be edited or unsent.
  const outbox = new Outbox();
  outbox.subscribe(() => {
    const view = outbox.view();
    send(peers, "outbox", view);
    send(deltaPeers, "outbox", view);
  });
  const delivering = new Set<string>(),
    idleSince = new Map<string, number>(),
    lastTry = new Map<string, number>();
  /** Types held messages into the chat's pane as one message. `now` also stops
   *  the reply so Claude reads them at once (Ctrl+X Ctrl+S). */
  const deliver = async (profile: string, sid: string, ids?: string[], now = false) => {
    const k = `${profile}|${sid}`;
    if (delivering.has(k)) throw new Error("Already sending to this chat");
    const live = terminalOf(profile, sid);
    if (!live) throw new Error("This session is no longer open in a terminal");
    const items = outbox
      .items(profile, sid)
      .filter((i) => (ids ? ids.includes(i.id) : i.state === "held"));
    if (!items.length) return;
    const chosen = items.map((i) => i.id);
    delivering.add(k);
    outbox.sending(profile, sid, chosen);
    try {
      await sendToPane(
        live,
        items.map((i) => withPaths(i.text, i.images)).join("\n\n"),
        () => terminalOf(profile, sid),
      );
      // Antigravity has no such key; it holds what is typed until its reply ends.
      if (now && !isAgy(live) && terminalOf(profile, sid)?.status !== "idle") await sendKey(live, "send-now");
      outbox.remove(profile, sid, chosen);
    } catch (error) {
      outbox.failed(profile, sid, chosen, (error as Error).message);
      throw error;
    } finally {
      delivering.delete(k);
    }
  };
  // A reply has ended once the chat stays idle for a second; a failed try waits 10 s.
  const drainOutbox = () => {
    for (const c of outbox.view().chats) {
      const k = `${c.profile}|${c.sid}`,
        live = terminalOf(c.profile, c.sid);
      if (live?.status !== "idle" || !c.items.some((i) => i.state === "held")) {
        idleSince.delete(k);
        continue;
      }
      if (!idleSince.has(k)) idleSince.set(k, Date.now());
      if (Date.now() - idleSince.get(k)! < 1000 || Date.now() - (lastTry.get(k) ?? 0) < 10000)
        continue;
      lastTry.set(k, Date.now());
      deliver(c.profile, c.sid).then(
        () => lastTry.delete(k),
        () => {},
      );
    }
  };
  const drainTimer = setInterval(drainOutbox, 500);
  drainTimer.unref();
  // Idle Claude chats close to free memory; a message or Wake starts them again.
  const sleeper = new Sleeper({
    sessions: () => {
      startMonitor();
      return monitor.snapshot().sessions;
    },
    live: () => monitor.liveRecords(),
    held: (profile, sid) => outbox.items(profile, sid).length,
    watched: (path) => {
      try {
        return chats.watched(realpathSync(path));
      } catch {
        return false;
      }
    },
    spots: paneSpots,
    end: (r) => endChat(r),
    startOf,
    typeInShell,
    start: (cwd, words, session, profile, sid) => {
      // In your login shell, so the pane stays after Claude ends and can be reused.
      const t = startInTmux(cwd, inShell(words), session);
      started.set(`${profile}|${sid}`, {
        profile,
        sessionId: sid,
        pid: t.pid,
        procStart: procStart(t.pid),
        tmux: t.pane,
        status: "busy",
        updatedAt: Date.now(),
      });
    },
    words: (profile, sid, mode, model) => workspace.resumeWords(profile, sid, mode, model),
    resuming: async (profile, sid) => !!(await resuming(profile, sid)),
    agents: () => workspace.sleepable(),
    sleepAgent: (id) => workspace.sleepAgent(id),
    bootTime,
    tmuxStart,
    reopen,
  });
  sleeper.subscribe(() => {
    const view = sleeper.view();
    send(peers, "sleep", view);
    send(deltaPeers, "sleep", view);
  });
  sleeper.start();
  // Each project's goals and open questions. Done items stay in view for a week.
  const todosView = () => ({
    projects: allLists()
      .map((l) => ({
        root: l.root,
        name: projectName(l.root),
        items: l.items.filter(
          (i) => i.status !== "done" || Date.now() - i.updated < 7 * 24 * 3600 * 1000,
        ),
      }))
      .filter((p) => p.items.length),
  });
  mkdirSync(todoDir(), { recursive: true, mode: 0o700 });
  // Agents write the lists from their own processes; the folder tells us when.
  let todosQueued: ReturnType<typeof setTimeout> | undefined;
  const todoWatch = watch(todoDir(), (_, name) => {
    if (name && !String(name).endsWith(".json")) return;
    todosQueued ??= setTimeout(() => {
      todosQueued = undefined;
      const view = todosView();
      send(peers, "todos", view);
      send(deltaPeers, "todos", view);
    }, 150);
  });
  todoWatch.unref();
  const heartbeat = setInterval(() => {
    dropUnpaired();
    for (const peer of [...peers, ...deltaPeers, ...chatPeers])
      peer.write(": heartbeat\n\n");
  }, 15000);
  heartbeat.unref();
  // Old attached images go even when nothing new is attached.
  pruneUploads();
  const prune = setInterval(() => pruneUploads(), 24 * 3600 * 1000);
  prune.unref();
  // Dashboard files come from memory; a stat still notices a new build.
  const assets = new Map<string, { mtime: number; data: Buffer }>();
  const asset = (name: string) => {
    const file = new URL("./dashboard/" + name, import.meta.url),
      mtime = statSync(file).mtimeMs,
      hit = assets.get(name);
    if (hit && hit.mtime === mtime) return hit.data;
    const data = readFileSync(file);
    assets.set(name, { mtime, data });
    return data;
  };
  /** The dashboard build: the newest file time in the served folder. "" while it
   *  cannot be read, for example while a build replaces it. */
  const dashboardVersion = () => {
    const dir = new URL("./dashboard/", import.meta.url);
    try {
      return String(Math.max(...readdirSync(dir).map((f) => statSync(new URL(f, dir)).mtimeMs)));
    } catch {
      return "";
    }
  };
  // A build copies the files one at a time, so a new build is told to the Mac
  // pages only after it holds for two checks.
  let seenVersion = dashboardVersion(),
    toldVersion = seenVersion;
  const versionCheck = setInterval(() => {
    const v = dashboardVersion();
    if (v && v === seenVersion && v !== toldVersion) {
      toldVersion = v;
      for (const peer of [...peers, ...deltaPeers])
        if (!phoneOf.has(peer)) peer.write(sse("version", v));
    }
    seenVersion = v;
  }, 2000);
  versionCheck.unref();
  const localRoots = [...profiles.map((p) => p.path)].map((r) => resolve(r));
  /** Canonical transcript path, or the refusal for a path outside the stores. */
  const containedTranscript = (path: string): string | [number, string] => {
    const realTarget = safeRealPath(resolve(path));
    if (!realTarget) return [404, "path not found"];
    const realRoots = localRoots
      .map(safeRealPath)
      .filter((r): r is string => r !== null);
    return realRoots.some((r) => isPathContained(realTarget, r))
      ? realTarget
      : [403, "path outside transcript stores"];
  };

  const asRow = (s: Session) => ({
    path: s.path,
    source: s.source,
    cwd: s.cwd,
    branch: s.branch,
    summary: s.summary,
    mtime: s.mtime,
    sid: sessionId(s),
    host: s.host ? hostDisplayName(s.host) : null,
    hostLabel: s.host != null ? hostDisplayName(s.host) : null,
    pretty: prettyPath(s.cwd),
  });

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const addr = server.address();
    const currentPort = addr && typeof addr === "object" ? addr.port : port;
    if (
      !isPermittedHost(req.headers.host, currentPort) &&
      !(devices.host() && req.headers.host?.toLowerCase() === devices.host())
    ) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("forbidden: invalid host header");
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://127.0.0.1:${currentPort}`);
    } catch {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("bad request");
      return;
    }
    // The Mac token works, and the page that carries it loads, only for a
    // request from this Mac. Through the phone proxy only paired devices get in.
    const local = isLocalRequest(req, currentPort);

    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("content-security-policy", "frame-ancestors 'none'");
    if (
      url.pathname === "/dashboard.css" ||
      url.pathname === "/dashboard.js" ||
      url.pathname === "/markdown.js" ||
      url.pathname === "/delta.js"
    ) {
      res.writeHead(200, {
        "content-type": url.pathname.endsWith(".css")
          ? "text/css"
          : "text/javascript",
      });
      res.end(asset(url.pathname.slice(1)));
      return;
    }
    // An HTML file's preview. The key in the path is the access; the page runs
    // in a sandbox with its own origin, so it cannot use the dashboard's token.
    const preview = /^\/preview\/([0-9a-f]{32})\/(.+)$/.exec(url.pathname);
    if (preview) {
      let file: ReturnType<typeof previewFile>;
      try {
        file = previewFile(preview[1]!, decodeURIComponent(preview[2]!));
      } catch {}
      if (!file) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("This preview has ended. Open the file again from the chat.");
        return;
      }
      res.removeHeader("x-frame-options");
      res.writeHead(200, {
        "content-type": file.type,
        // A PDF viewer does not run in a sandbox; a PDF key opens only that file.
        "content-security-policy": file.type === "application/pdf"
          ? "frame-ancestors 'self'"
          : "sandbox allow-scripts allow-forms; frame-ancestors 'self'",
      });
      createReadStream(file.real).pipe(res);
      return;
    }
    if (url.pathname === "/") {
      if (!local) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        res.end("Open the dashboard on the Mac");
        return;
      }
      // Scripts only from this server, and the one inline script with this
      // response's nonce. Inline style attributes are part of the page's markup.
      const nonce = randomBytes(16).toString("base64");
      res.setHeader(
        "content-security-policy",
        `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
      );
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        asset("index.html")
          .toString("utf8")
          .replace("__TOKEN__", token)
          .replace("__NONCE__", nonce)
          .replace("__VERSION__", dashboardVersion()),
      );
      return;
    }

    const bearer = /^Bearer ([0-9a-f]{64})$/.exec(
        req.headers.authorization ?? "",
      )?.[1],
      device = bearer ? devices.check(bearer) : undefined;
    if (url.pathname === "/api/pair") {
      try {
        if (req.method !== "POST") throw new Error("POST required");
        const data = await readJson(req, 4096);
        if (data.action === "unpair") {
          if (!device) throw new Error("Not paired");
          devices.revoke(device.id);
          dropUnpaired();
          json(res, 200, { ok: true });
        } else if (devices.limited())
          json(res, 429, { error: "Too many tries. Wait a minute" });
        else json(res, 200, devices.pair(data.code, data.name));
      } catch (error) {
        json(res, 403, { error: (error as Error).message });
      }
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      // localhost + unguessable token: another origin cannot read the token, so
      // it cannot reach this corpus even though the port is open on the machine.
      // A paired phone sends its own token instead.
      const mac = local && url.searchParams.get("t") === token;
      if (!mac && !device) {
        json(res, 403, { error: "forbidden" });
        return;
      }
      // Pairing and sign-in stay on the Mac.
      if (
        !mac &&
        (url.pathname === "/api/devices" || url.pathname === "/api/login")
      ) {
        json(res, 403, { error: "Only from the Mac" });
        return;
      }
      const origin = req.headers.origin;
      if (
        origin &&
        origin !== `http://127.0.0.1:${currentPort}` &&
        origin !== `http://localhost:${currentPort}`
      ) {
        json(res, 403, { error: "forbidden origin" });
        return;
      }
      let clientId = "";
      try {
        if (url.pathname === "/api/devices") {
          if (req.method === "POST") {
            const data = await readJson(req, 4096);
            if (data.action === "pair-start") {
              const host = tailscaleHost();
              if (host) devices.setHost(host);
              json(res, 200, {
                ...devices.startPairing(),
                url: host ? `https://${host}` : null,
              });
            } else if (data.action === "revoke") {
              devices.revoke(data.id);
              dropUnpaired();
              json(res, 200, { ok: true });
            } else throw new Error("Unknown devices action");
          } else
            json(res, 200, { devices: devices.list(), host: devices.host() });
          return;
        }
        if (url.pathname === "/api/events") {
          startMonitor();
          res.writeHead(200, {
            "content-type": "text/event-stream",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          });
          const deltas = url.searchParams.get("delta") === "1";
          // Flushing first makes this snapshot the base of the next delta.
          res.write(
            sse("metrics", deltas ? flush("metrics") : monitor.snapshot()),
          );
          const snap = deltas ? flush("workspace") : workspace.snapshot();
          res.write(sse("workspace", mac ? snap : phoneView(snap)));
          res.write(sse("todos", todosView()));
          res.write(sse("outbox", outbox.view()));
          res.write(sse("sleep", sleeper.view()));
          // The page reloads itself when this differs from the build it loaded.
          if (mac) res.write(sse("version", dashboardVersion()));
          const set = deltas ? deltaPeers : peers;
          set.add(res);
          if (!mac) phoneOf.set(res, device!.id);
          req.on("close", () => forget(res));
          return;
        }
        if (url.pathname === "/api/chat-events") {
          const target = containedTranscript(
            url.searchParams.get("path") ?? "",
          );
          if (Array.isArray(target)) {
            json(res, target[0], { error: target[1] });
            return;
          }
          res.writeHead(200, {
            "content-type": "text/event-stream",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          });
          try {
            await chats.prime(target);
            if (res.destroyed) return;
            const stop = chats.subscribe(target, (event, view) => {
              if (res.writableEnded) return;
              if (res.writableLength > 2 * 1024 * 1024) res.end();
              else res.write(sse(event, view));
            });
            chatPeers.add(res);
            if (!mac) phoneOf.set(res, device!.id);
            req.on("close", () => {
              stop();
              forget(res);
            });
          } catch (e) {
            res.end(sse("error", { error: (e as Error).message }));
          }
          return;
        }
        if (url.pathname === "/api/metrics") {
          startMonitor();
          await monitor.refresh();
          json(res, 200, monitor.snapshot());
          return;
        }
        if (url.pathname === "/api/outbox") {
          json(res, 200, outbox.view());
          return;
        }
        if (url.pathname === "/api/todos") {
          if (req.method === "POST") {
            const data = await readJson(req, 16 * 1024);
            // Only lists an agent made: a request cannot start a file for any path.
            if (!allLists().some((l) => l.root === data.root))
              throw new Error("Unknown project");
            const id = Number(data.id),
              text = typeof data.text === "string" ? data.text : "";
            if (data.action === "add") {
              if (!text.trim()) throw new Error("Write the goal first");
              // A step added in a chat view belongs to that chat.
              const chat =
                data.kind === "step" &&
                (data.chat?.source === "claude" || data.chat?.source === "codex" || data.chat?.source === "agy") &&
                typeof data.chat.sid === "string" &&
                /^[\w-]{1,100}$/.test(data.chat.sid)
                  ? { source: data.chat.source as "claude" | "codex" | "agy", sid: data.chat.sid as string }
                  : undefined;
              if (data.kind === "step" && !chat) throw new Error("A step needs its chat");
              json(res, 200, { ok: true, item: addItem(data.root, chat ? "step" : "goal", text, chat).item });
            } else if (["done", "reopen", "answer", "drop"].includes(data.action)) {
              if (data.action === "answer" && !text.trim())
                throw new Error("Write the answer first");
              const item = setItem(
                data.root,
                id,
                data.action === "drop"
                  ? "drop"
                  : data.action === "answer"
                    ? { status: "answered", answer: text }
                    : { status: data.action === "done" ? "done" : "open" },
              );
              json(res, 200, { ok: true, item });
            } else throw new Error("Unknown todo action");
          } else json(res, 200, todosView());
          return;
        }
        if (url.pathname === "/api/workspace") {
          const snap = workspace.snapshot();
          json(res, 200, mac ? snap : phoneView(snap));
          return;
        }
        if (url.pathname === "/api/commands") {
          startMonitor();
          const profile = url.searchParams.get("profile") ?? "",
            cwd = url.searchParams.get("cwd") ?? "",
            seen = (x: { profile: string; cwd: string }) =>
              x.profile === profile && x.cwd === cwd;
          // Claude starts in this folder to list its commands, so only
          // folders where this profile already ran.
          if (
            !workspace.snapshot().agents.some(seen) &&
            !monitor.snapshot().sessions.some(seen)
          ) {
            json(res, 403, { error: "Unknown folder" });
            return;
          }
          json(res, 200, {
            commands: await workspace.commands(profile, cwd),
          });
          return;
        }
        if (url.pathname === "/api/live-screen") {
          startMonitor();
          const live = await terminalOrStarting(
            url.searchParams.get("profile") ?? "",
            url.searchParams.get("sid") ?? "",
          );
          if (!live) {
            json(res, 404, { error: "This session is not open in a terminal" });
            return;
          }
          json(res, 200, await capturePane(live));
          return;
        }
        if (url.pathname === "/api/accounts") {
          json(res, 200, { accounts: await workspace.accounts() });
          return;
        }
        if (url.pathname === "/api/upload") {
          if (req.method === "POST") {
            if (!(req.headers["content-type"] ?? "").startsWith("image/")) {
              json(res, 415, { error: "Image required" });
              return;
            }
            const parts: Buffer[] = [];
            let size = 0;
            for await (const chunk of req) {
              size += (chunk as Buffer).length;
              if (size > MAX_UPLOAD) {
                json(res, 413, { error: "Images must be 10 MB or smaller" });
                return;
              }
              parts.push(chunk as Buffer);
            }
            const id = saveUpload(Buffer.concat(parts));
            if (id) json(res, 200, { id });
            else
              json(res, 415, {
                error: "Only PNG, JPEG, GIF and WebP images are supported",
              });
            return;
          }
          let path: string;
          try {
            path = uploadPath(url.searchParams.get("id"));
          } catch (e) {
            const bad = (e as Error).message === "Bad image id";
            json(res, bad ? 400 : 404, { error: (e as Error).message });
            return;
          }
          res.writeHead(200, {
            "content-type": uploadType(basename(path)),
            "x-content-type-options": "nosniff",
            "cache-control": "private, max-age=86400",
          });
          createReadStream(path).pipe(res);
          return;
        }
        // A file a chat named, for its preview: an image, or text.
        if (url.pathname === "/api/file" && url.searchParams.get("stat")) {
          const st = fileStat(url.searchParams.get("path") ?? "");
          if ("status" in st) json(res, st.status, { error: st.error });
          else json(res, 200, st);
          return;
        }
        if (url.pathname === "/api/file") {
          const file = fileToSend(url.searchParams.get("path") ?? "");
          if ("status" in file) {
            json(res, file.status, { error: file.error });
            return;
          }
          res.writeHead(200, {
            "content-type": file.type,
            "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
          });
          createReadStream(file.real).pipe(res);
          return;
        }
        if (url.pathname === "/api/preview" && req.method === "POST") {
          const data = await readJson(req, 16 * 1024),
            t = previewTicket(typeof data.path === "string" ? data.path : "");
          if ("status" in t) json(res, t.status, { error: t.error });
          else json(res, 200, t);
          return;
        }
        if (url.pathname === "/api/uploads") {
          if (req.method === "POST") {
            const data = await readJson(req, 1024);
            if (data.action !== "clear") {
              json(res, 400, { error: "Unknown action" });
              return;
            }
            // Messages still waiting to be sent keep their images.
            const keep = new Set(
              workspace
                .snapshot()
                .agents.flatMap((a) =>
                  a.queue.flatMap((q) => q.images ?? []),
                ),
            );
            json(res, 200, { removed: pruneUploads(true, keep) });
            return;
          }
          json(res, 200, uploadStats());
          return;
        }
        if (url.pathname === "/api/agent" || url.pathname === "/api/login") {
          if (
            req.method !== "POST" ||
            !(req.headers["content-type"] ?? "").startsWith(
              "application/json",
            )
          ) {
            json(res, 405, { error: "POST JSON required" });
            return;
          }
          let body = "";
          for await (const chunk of req) {
            body += chunk;
            if (Buffer.byteLength(body) > 128 * 1024) {
              json(res, 413, { error: "Request too large" });
              return;
            }
          }
          const data = JSON.parse(body);
          if (url.pathname === "/api/login") {
            if (typeof data.profile !== "string")
              throw new Error("Profile required");
            if (data.action === "input") {
              workspace.loginInput(data.profile, String(data.input ?? ""));
              json(res, 200, { ok: true });
            } else json(res, 200, await workspace.login(data.profile));
            return;
          }
          clientId =
            typeof data.clientId === "string"
              ? data.clientId.slice(0, 100)
              : "";
          if (clientId) {
            const prior = sent.get(clientId);
            if (prior) {
              if (prior.value === undefined)
                json(res, 409, { error: "Still sending" });
              else json(res, 200, prior.value);
              return;
            }
            for (const [k, v] of sent)
              if (Date.now() - v.at > 10 * 60 * 1000) sent.delete(k);
            sent.set(clientId, { at: Date.now() });
          }
          const ok = (value: unknown) => {
            if (clientId) sent.set(clientId, { at: Date.now(), value });
            json(res, 200, value);
          };
          const images = uploadIds(data.images);
          if (data.action === "attach") {
            const session = monitor.snapshot().sessions.find(
              s => s.id === data.sid && s.profile === data.profile && s.source === "codex" && !s.parent,
            );
            if (!session) throw new Error("Unknown local Codex session");
            if ((await codexHolder(session.path)) === "other")
              throw new Error("This Codex session uses a separate server. Open it with the shared Codex server to connect here.");
            ok(await workspace.attach(session.profile, session.cwd, session.id,
              session.path, session.title, session.updatedAt, session.startedAt));
            return;
          }
          const said = (v: unknown) =>
            typeof v === "string" && (!!v.trim() || images.length > 0);
          if (data.action === "create") {
            if (!said(data.prompt) || typeof data.cwd !== "string")
              throw new Error("Project folder and prompt required");
            if (data.prompt.trim().startsWith("!"))
              throw new Error("Send a message first, then use ! to run a command");
            // An external live process cannot be safely attached by resuming it a second time.
            const session = data.sid
              ? monitor
                  .snapshot()
                  .sessions.find(
                    (s) => s.id === data.sid && s.profile === data.profile,
                  )
              : undefined;
            // Codex: whoever has the session file open owns it, whatever the state says.
            const holder =
              data.sid && session?.source === "codex"
                ? await codexHolder(session.path)
                : undefined;
            if (holder === "helper") {
              await queueCodex(session!.id, withPaths(data.prompt, images));
              ok({
                queued: true,
                busy: ["running", "waiting"].includes(session!.state),
              });
              return;
            }
            if (holder === "other")
              throw new Error(
                "Open in a Codex window that does not use the background helper. Reply there.",
              );
            // An asleep chat starts again in its old place; the message waits until Claude is ready.
            const nap = data.sid ? sleeper.row(String(data.profile), String(data.sid))?.state : undefined;
            if (nap === "asleep" || nap === "waking" || nap === "sleeping") {
              const profile = String(data.profile),
                sid = String(data.sid),
                item = outbox.add(profile, sid, data.prompt, images);
              if (nap === "asleep")
                await sleeper.wake(profile, sid).catch((e) => {
                  outbox.failed(profile, sid, [item.id], (e as Error).message);
                  throw e;
                });
              ok({ terminal: true, queued: true, profile, sid, held: item.id });
              return;
            }
            if (data.sid && terminalOf(String(data.profile), String(data.sid)))
              throw new Error("This session is open in a terminal");
            if (
              data.sid &&
              !holder &&
              (!session ||
                session.open ||
                ["running", "waiting", "stale"].includes(session.state))
            )
              throw new Error("Resume requires an inactive local session");
            if (data.sid) {
              const facts = transcriptFacts(session!.path),
                t = workspace.resumeInTerminal(
                  session!.profile,
                  session!.cwd,
                  session!.id,
                  withPaths(data.prompt, images),
                  {
                    session: sleeper.row(session!.profile, session!.id)?.tmuxSession,
                    mode: facts.mode,
                    model: facts.model,
                  },
                ),
                key = `${t.profile}|${t.sid}`;
              started.set(key, {
                profile: t.profile,
                sessionId: t.sid,
                pid: t.pid,
                procStart: procStart(t.pid),
                tmux: t.pane,
                status: "busy",
                updatedAt: Date.now(),
              });
              // A wrong session id or folder ends the program at once.
              await new Promise((r) => setTimeout(r, 1500));
              if (!terminalOf(t.profile, t.sid))
                throw new Error(
                  "The terminal closed right away. Resume the session in a terminal to see why.",
                );
              // Phone apps before this read `queued` and would fail on the rest.
              ok({ terminal: true, queued: true, profile: t.profile, sid: t.sid });
              return;
            }
            ok(
              await workspace.create(
                data.profile,
                data.cwd,
                data.prompt,
                data.sid,
                session?.path,
                images,
              ),
            );
            return;
          }
          if (data.action === "wake") {
            await sleeper.wake(String(data.profile), String(data.sid));
            ok({ ok: true });
            return;
          }
          if (data.action === "reopen") {
            ok({ ok: true, reopened: await sleeper.reopenLost() });
            return;
          }
          if (data.action === "reopen-dismiss") {
            sleeper.dismissLost();
            ok({ ok: true });
            return;
          }
          if (data.action === "sleep-setting") {
            sleeper.setOn(data.on === true);
            ok({ ok: true });
            return;
          }
          if (data.action === "outbox-edit" || data.action === "outbox-unsend" || data.action === "outbox-send-now") {
            const profile = String(data.profile),
              sid = String(data.sid),
              id = String(data.id);
            if (data.action === "outbox-edit") {
              if (typeof data.prompt !== "string" || !data.prompt.trim())
                throw new Error("Write the message, or unsend it");
              outbox.edit(profile, sid, id, data.prompt);
            } else if (data.action === "outbox-unsend") outbox.unsend(profile, sid, id);
            else await deliver(profile, sid, [id], true);
            ok({ ok: true });
            return;
          }
          if (
            data.action === "live-send" ||
            data.action === "live-key" ||
            data.action === "live-zoom" ||
            data.action === "live-stop" ||
            data.action === "live-answer" ||
            data.action === "takeover"
          ) {
            const live = await terminalOrStarting(String(data.profile), String(data.sid));
            if (!live)
              throw new Error("This session is not open in a terminal");
            if (data.action === "takeover") await takeOver(live);
            else if (data.action === "live-answer") {
              // The question and labels come from Claude's hook, not the page.
              const q = monitor
                .snapshot()
                .sessions.find((s) => s.profile === live.profile && s.id === live.sessionId)
                ?.choices?.questions[0];
              if (!q) throw new Error("The question is no longer waiting");
              const option = Number(data.option);
              await answerMenu(live, q.question, option, q.options[option]?.label ?? "");
            }
            else if (data.action === "live-key")
              await (typeof data.text === "string"
                ? typeText(live, data.text)
                : sendKey(live, String(data.key)));
            else if (data.action === "live-zoom")
              await zoomPane(live, data.on === true);
            else if (data.action === "live-stop") await stopPane(live);
            else if (!said(data.prompt)) throw new Error("Prompt required");
            else if (
              live.status !== "idle" ||
              outbox.items(String(data.profile), String(data.sid)).length ||
              sleeper.row(String(data.profile), String(data.sid))?.state === "sleeping"
            ) {
              // Busy, or earlier messages still wait: keep the order and keep it editable.
              const item = outbox.add(String(data.profile), String(data.sid), data.prompt, images);
              ok({ ok: true, queued: item.id });
              return;
            } else
              await sendToPane(live, withPaths(data.prompt, images), () =>
                terminalOf(String(data.profile), String(data.sid)),
              );
            ok({ ok: true });
            return;
          }
          if (typeof data.id !== "string")
            throw new Error("Agent id required");
          if (data.action === "send") {
            if (!said(data.prompt)) throw new Error("Prompt required");
            ok(await workspace.send(data.id, data.prompt, images));
            return;
          }
          if (data.action === "cancel") {
            await workspace.cancel(data.id);
            ok({ ok: true });
            return;
          }
          if (data.action === "terminal") {
            const t = await workspace.openInTerminal(data.id);
            started.set(`${t.profile}|${t.sid}`, {
              profile: t.profile,
              sessionId: t.sid,
              pid: t.pid,
              procStart: procStart(t.pid),
              tmux: t.pane,
              // Starting, or asking whether to trust the folder.
              status: "waiting",
              updatedAt: Date.now(),
            });
            ok({ profile: t.profile, sid: t.sid });
            return;
          }
          if (data.action === "mode") {
            ok(workspace.setMode(data.id, String(data.mode)));
            return;
          }
          if (data.action === "send-now") {
            ok(await workspace.sendNow(data.id));
            return;
          }
          if (data.action === "unqueue") {
            ok(workspace.unqueue(data.id, Number(data.index)));
            return;
          }
          if (data.action === "dismiss") {
            workspace.dismiss(data.id);
            ok({ ok: true });
            return;
          }
          if (data.action === "respond") {
            await workspace.respond(data.id, data.answer ?? {});
            ok({ ok: true });
            return;
          }
          throw new Error("Unknown agent action");
        }
        if (url.pathname === "/api/search") {
          const q = url.searchParams.get("q") ?? "";
          const scope = url.searchParams.get("scope");
          if (scope !== null && scope !== "local" && scope !== "remote") {
            json(res, 400, { error: "scope must be local or remote" });
            return;
          }
          // A client that leaves stops its own search: queued work is dropped, ssh is killed.
          const gone = new AbortController();
          res.on("close", () => {
            if (!res.writableFinished) gone.abort();
          });
          const search = new Search(q, hosts, undefined, {
            scope: scope ?? "all",
            signal: gone.signal,
          });
          try {
            await search.wait();
          } catch (error) {
            if (gone.signal.aborted) return;
            if (error instanceof SearchBusyError) json(res, 429, { error: error.message });
            else throw error;
            return;
          }
          const errors = search.errors.map(([host, message]) => ({ host, message }));
          json(res, 200, {
            sessions: search.sessions.map(asRow),
            errors,
            ...(scope === "local" ? { pending: [] } : {}),
          });
          return;
        }
        if (url.pathname === "/api/machines") {
          const row = (
            name: string,
            tally: Record<string, number> | null,
            status: string,
            error: string | null,
          ) => ({
            name,
            claude: tally ? (tally["claude"] ?? 0) : null,
            codex: tally ? (tally["codex"] ?? 0) : null,
            agy: tally ? (tally["agy"] ?? 0) : null,
            total: tally
              ? (tally["claude"] ?? 0) + (tally["codex"] ?? 0) + (tally["agy"] ?? 0)
              : null,
            last: tally ? relativeTime(tally["last"]) : null,
            status,
            error,
          });
          const machines = [
            row("this machine", conversationCounts(), "ready", null),
          ];
          await Promise.all(
            hosts.map(async (spec) => {
              try {
                const tally = await remoteConversationCounts(spec);
                recordPing(spec);
                machines.push(
                  row(
                    hostDisplayName(spec),
                    tally,
                    `last pinged ${relativeTime(lastPingedAt(spec))}`,
                    null,
                  ),
                );
              } catch (error) {
                const last = lastPingedAt(spec);
                machines.push(
                  row(
                    hostDisplayName(spec),
                    null,
                    last
                      ? `unreachable, last ok ${relativeTime(last)}`
                      : "unreachable",
                    (error as Error).message,
                  ),
                );
              }
            }),
          );
          json(res, 200, { machines });
          return;
        }
        if (url.pathname === "/api/conversation") {
          const target = containedTranscript(
            url.searchParams.get("path") ?? "",
          );
          if (Array.isArray(target)) {
            json(res, target[0], { error: target[1] });
            return;
          }
          await chats.prime(target);
          json(res, 200, chats.view(target));
          return;
        }
        if (url.pathname === "/api/session") {
          const path = url.searchParams.get("path") ?? "";
          const requestedHost = url.searchParams.get("host") || undefined;
          const showAll = url.searchParams.get("all") === "1";
          let resolvedHost: string | undefined;
          let targetPath = path;

          if (requestedHost) {
            resolvedHost = resolveConfiguredHost(requestedHost, hosts);
            if (!resolvedHost) {
              json(res, 403, { error: "unknown host" });
              return;
            }
          } else {
            const target = containedTranscript(path);
            if (Array.isArray(target)) {
              json(res, target[0], { error: target[1] });
              return;
            }
            targetPath = target;
          }

          const lines: Line[] = resolvedHost
            ? await renderRemoteTranscript(
                resolvedHost,
                targetPath,
                100,
                showAll,
                false,
              )
            : renderTranscript(targetPath, 100, showAll, false);
          json(res, 200, { lines });
          return;
        }
      } catch (error) {
        if (clientId && sent.get(clientId)?.value === undefined)
          sent.delete(clientId);
        json(res, 500, { error: (error as Error).message });
        return;
      }
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  };
  // One bad request must not stop the daemon.
  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else json(res, 500, { error: "Internal error" });
    });
  });

  server.on("close", () => {
    clearInterval(heartbeat);
    clearInterval(versionCheck);
    clearInterval(prune);
    todoWatch.close();
    clearInterval(drainTimer);
    sleeper.stop();
    clearTimeout(todosQueued);
    localSearch.close();
    monitor.stop();
    workspace.close();
  });
  return { server, token, monitor, workspace };
}

/** The daemon keeps one URL token, so open tabs survive a restart. */
function daemonToken() {
  const file = join(monitorDir(), "token");
  try {
    const saved = readFileSync(file, "utf8").trim();
    if (/^[0-9a-f]{32}$/.test(saved)) return saved;
  } catch {}
  mkdirSync(monitorDir(), { recursive: true, mode: 0o700 });
  const token = randomBytes(16).toString("hex");
  writeFileSync(file, token, { mode: 0o600 });
  return token;
}

export function serveWeb(
  hosts: string[],
  port: number,
  background = false,
): Promise<number> {
  const existing = serviceState();
  if (!background && existing) {
    openBrowser(`http://127.0.0.1:${existing.port}/?t=${existing.token}`);
    console.log(`Dashboard: http://127.0.0.1:${existing.port}/`);
    return Promise.resolve(0);
  }
  const { server, token, monitor, workspace } = createWebServer(
    hosts,
    port,
    background ? daemonToken() : undefined,
  );
  return new Promise((_resolve, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const url = `http://127.0.0.1:${port}/`;
      debug(`web server listening on ${url}`);
      console.log(`context-find dashboard: ${url}\nCtrl-C to stop`);
      if (background) {
        mkdirSync(monitorDir(), { recursive: true, mode: 0o700 });
        writeFileSync(
          join(monitorDir(), "service.json"),
          JSON.stringify({ pid: process.pid, port, token }),
          { mode: 0o600 },
        );
        monitor.start();
      } else openBrowser(url + `?t=${token}`);
      const stop = () => {
        if (background)
          rmSync(join(monitorDir(), "service.json"), { force: true });
        monitor.stop();
        workspace.close();
        server.closeAllConnections();
        server.close();
        setTimeout(() => process.exit(0), 1000).unref();
      };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    });
    // resolves only if the server closes; Ctrl-C ends the process
    server.on("close", () => _resolve(0));
  });
}

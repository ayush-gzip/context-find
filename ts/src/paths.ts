// File paths in chat messages become links. The daemon finds them, so the page
// and the iPhone app show the same links. A path is a link only when the file
// exists in an allowed place, and only a linked path can be read back.
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";

export type LinkKind = "file" | "dir" | "image" | "html" | "markdown" | "csv" | "pdf";
export interface PathLink {
  /** The words in the message that are the link: a path as written, or a Markdown link's href. */
  text: string;
  path: string;
  line?: number;
  kind: LinkKind;
}

const IMAGE: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".heic": "image/heic",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
};
const HTML = new Set([".html", ".htm"]);
const KINDS: Record<string, LinkKind> = {
  ".md": "markdown",
  ".markdown": "markdown",
  ".csv": "csv",
  ".tsv": "csv",
  ".pdf": "pdf",
};
const MAX_LINKS = 60,
  MAX_TEXT_FILE = 2 * 1024 * 1024,
  MAX_DATA_FILE = 5 * 1024 * 1024,
  MAX_IMAGE_FILE = 20 * 1024 * 1024,
  STAT_TTL = 15_000,
  LINKED_TTL = 24 * 3600_000;

// Places a link can point to: the home folder and the temp folders, where agents
// put screenshots.
const roots = () => {
  const home = real(homedir()) ?? homedir();
  return [home, "/private/tmp", "/private/var/folders"].map((r) => r + sep);
};
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
};

// Secrets and keys are never links and are never read, wherever they are.
const DENY_DIRS = [
  ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".config/gcloud", ".config/gh",
  ".password-store", ".context-find", "Library", ".terraform.d",
];
const DENY_NAMES = [
  /^\.env(\..*)?$/i, /\.(pem|key|p12|pfx|keychain|keychain-db|kdbx|ovpn|gpg|asc|jks|keystore)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/, /^credentials(\.json)?$/i, /^\.?(netrc|npmrc|pypirc|htpasswd|git-credentials)$/i,
  /^\.claude\.json$/, /^\.credentials\.json$/, /^auth\.json$/, /^devices\.json$/, /^service\.json$/,
];
const GEMINI_SECRETS = [/^oauth/i, /credentials/i, /token/i, /^hub_.*\.json$/i, /^accounts.*\.json$/i, /^installation_id$/];
export function denied(path: string) {
  const home = (real(homedir()) ?? homedir()) + sep,
    parts = path.split(sep);
  if (parts.includes(".git")) return true;
  if (DENY_NAMES.some((r) => r.test(basename(path)))) return true;
  if (!path.startsWith(home)) return false;
  const rel = path.slice(home.length);
  // Images the user sent: the chat shows them already.
  if (/^\.context-find\/dashboard\/uploads\/[0-9a-f]{32}\.(png|jpg|gif|webp)$/.test(rel)) return false;
  if (/^\.claude[^/]*\/sessions(\/|$)/.test(rel)) return true;
  // Antigravity keeps its sign-in tokens, hub accounts and daemon state under ~/.gemini.
  if (rel.startsWith(".gemini/") && (GEMINI_SECRETS.some((r) => r.test(basename(path))) || /(^|\/)daemon(\/|$)/.test(rel))) return true;
  return DENY_DIRS.some((d) => rel === d || rel.startsWith(d + "/"));
}
const allowed = (p: string) => roots().some((r) => p.startsWith(r)) && !denied(p);

const kindOf = (path: string, dir: boolean): LinkKind => {
  if (dir) return "dir";
  const ext = extname(path).toLowerCase();
  return IMAGE[ext] ? "image" : HTML.has(ext) ? "html" : (KINDS[ext] ?? "file");
};

// Paths the daemon showed as links: only these can be read back.
const linked = new Map<string, number>();
const seen = new Map<string, { at: number; found?: { real: string; kind: LinkKind } }>();

/** The file or folder a path names, if it exists in an allowed place. */
function look(path: string) {
  const hit = seen.get(path);
  if (hit && Date.now() - hit.at < STAT_TTL) return hit.found;
  let found: { real: string; kind: LinkKind } | undefined;
  const r = real(path);
  if (r && allowed(r) && !denied(path))
    try {
      const st = statSync(r);
      if (st.isFile() || st.isDirectory()) found = { real: r, kind: kindOf(r, st.isDirectory()) };
    } catch {}
  if (seen.size > 5000) seen.clear();
  seen.set(path, { at: Date.now(), found });
  return found;
}

const LINE = /(?::(\d+)(?:[:-]\d+)?|#L(\d+)(?:-L?\d+)?)$/;
const SCHEME = /^[a-z][\w+.-]*:\/\/|^(mailto|data|javascript):|^\/\/|^www\./i;

/** Text outside fenced code blocks: code there stays code. */
function prose(text: string) {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) fence = undefined;
      continue;
    }
    if (m) fence = m[1];
    else out.push(line);
  }
  return out.join("\n");
}

const candidateCache = new Map<string, string[]>();
/** Words that may be paths: code spans, Markdown link targets and bare words. */
function candidates(text: string) {
  const hit = candidateCache.get(text);
  if (hit) return hit;
  const body = prose(text),
    found = new Set<string>();
  const add = (raw: string) => {
    const t = raw.trim();
    if (t && t.length < 1024 && !SCHEME.test(t) && !/[\s<>"|*?]/.test(t.replace(/ /g, ""))) found.add(t);
  };
  for (const m of body.matchAll(/`([^`\n]+)`/g)) add(m[1]!);
  for (const m of body.matchAll(/\]\(([^)\s]+)\)/g)) add(m[1]!);
  const bare = body.replace(/`[^`\n]*`/g, " ").replace(/\]\([^)\s]*\)/g, "] ");
  for (const m of bare.matchAll(/(?<![\w/~.])(~?\.{0,2}\/?[\w@%+~-][\w.@%+~-]*(?:\/[\w.@%+~-]+)*\/?(?::\d+(?:[:-]\d+)?|#L\d+(?:-L?\d+)?)?)/g)) {
    const t = m[1]!.replace(/[.,;:!?]+$/, "");
    // A bare word is a path when it has a slash or a file extension.
    if (t.includes("/") || /\.[a-z][a-z0-9]{0,7}$/i.test(t.replace(LINE, ""))) add(t);
  }
  const list = [...found].slice(0, MAX_LINKS * 2);
  if (candidateCache.size > 2000) candidateCache.clear();
  candidateCache.set(text, list);
  return list;
}

/** The links in a message: words that name an existing file or folder. */
export function findLinks(text: string, cwd?: string): PathLink[] {
  if (!text || (!text.includes("/") && !text.includes("."))) return [];
  const links: PathLink[] = [];
  for (const raw of candidates(text)) {
    const m = LINE.exec(raw),
      line = m ? Number(m[1] ?? m[2]) : undefined;
    let p = m ? raw.slice(0, m.index) : raw;
    if (p === "~" || p.startsWith("~/")) p = join(homedir(), p.slice(2));
    else if (!isAbsolute(p)) {
      if (!cwd) continue;
      p = resolve(cwd, p);
    } else p = resolve(p);
    const found = look(p);
    if (!found) continue;
    linked.set(found.real, Date.now() + LINKED_TTL);
    links.push({ text: raw, path: p, ...(line ? { line } : {}), kind: found.kind });
    if (links.length >= MAX_LINKS) break;
  }
  if (linked.size > 20000) for (const [k, until] of linked) if (until < Date.now()) linked.delete(k);
  return links;
}

// Tools that write a file: their row names the file they made, so a preview can follow it.
const WRITES = /^(Write|Edit|MultiEdit|NotebookEdit|Edit files|apply_patch|write_to_file|replace_file_content|multi_replace_file_content|write_file|edit_file)$/;

/** The links of a chat message: from user and agent text, and from tools that write files. */
export function messageLinks(m: { role: string; text: string; tool?: { name: string; input?: string } }, cwd?: string) {
  if (m.role === "assistant" || m.role === "user") return findLinks(m.text, cwd);
  if (m.role !== "tool" || !WRITES.test(m.tool?.name ?? "")) return [];
  // A patch names its files in its own lines, not in the row's text.
  const patched = [...(m.tool?.input ?? "").matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)].map((x) => x[1]);
  return findLinks(patched.length ? patched.join("\n") : m.text, cwd);
}

/** Sets `links` on chat messages, from their text and the chat's folder. */
export function withLinks<T extends { role: string; text: string; tool?: { name: string; input?: string }; links?: PathLink[] }>(m: T, cwd?: string): T {
  const links = messageLinks(m, cwd);
  return links.length ? { ...m, links } : m;
}

type Refusal = { status: number; error: string };
const refuse = (status: number, error: string): Refusal => ({ status, error });

/** A linked file and how to send it, or why not. */
function linkedFile(path: string): { real: string; size: number; mtime: number } | Refusal {
  if (!path || !isAbsolute(path)) return refuse(400, "Give the full path");
  const r = real(path);
  if (!r) return refuse(404, "The file is not there");
  if (!allowed(r) || denied(resolve(path)) || (linked.get(r) ?? 0) < Date.now())
    return refuse(403, "Only files a chat named can be opened");
  const st = statSync(r);
  if (st.isDirectory()) return refuse(415, "This is a folder");
  if (!st.isFile()) return refuse(415, "This is not a file");
  return { real: r, size: st.size, mtime: st.mtimeMs };
}

/** When a linked file last changed, so a preview can reload. */
export function fileStat(path: string): { mtime: number; size: number } | Refusal {
  const f = linkedFile(path);
  return "status" in f ? f : { mtime: f.mtime, size: f.size };
}

/** What `/api/file` sends: an image, a PDF, or a text file. Never HTML as HTML. */
export function fileToSend(path: string): { real: string; type: string } | Refusal {
  const f = linkedFile(path);
  if ("status" in f) return f;
  const ext = extname(f.real).toLowerCase(),
    image = IMAGE[ext] ?? (ext === ".pdf" ? "application/pdf" : undefined);
  if (f.size > (image ? MAX_IMAGE_FILE : KINDS[ext] ? MAX_DATA_FILE : MAX_TEXT_FILE))
    return refuse(413, "The file is too large to show");
  if (image) return { real: f.real, type: image };
  const head = Buffer.alloc(Math.min(8192, f.size)),
    fd = openSync(f.real, "r");
  try {
    readSync(fd, head, 0, head.length, 0);
  } finally {
    closeSync(fd);
  }
  if (head.includes(0)) return refuse(415, "This file is not text");
  return { real: f.real, type: "text/plain; charset=utf-8" };
}

// An HTML preview: a short-lived key to one folder, so the page's own CSS,
// scripts and images load. The key is in the URL, never the dashboard token.
const tickets = new Map<string, { dir: string; only?: string; made: number; used: number }>();
const TICKET_IDLE = 10 * 60_000,
  TICKET_MAX = 2 * 3600_000;
const TYPES: Record<string, string> = {
  ...IMAGE,
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
};

export function previewTicket(path: string): { url: string } | Refusal {
  const f = linkedFile(path);
  if ("status" in f) return f;
  const ext = extname(f.real).toLowerCase();
  if (!HTML.has(ext) && ext !== ".pdf") return refuse(415, "Only HTML and PDF files have a page preview");
  const id = randomBytes(16).toString("hex"),
    now = Date.now();
  // A page loads its own CSS, scripts and images from its folder; a PDF needs only itself.
  tickets.set(id, { dir: dirname(f.real), only: ext === ".pdf" ? f.real : undefined, made: now, used: now });
  if (tickets.size > 50) tickets.delete(tickets.keys().next().value!);
  return { url: `/preview/${id}/${encodeURIComponent(basename(f.real))}` };
}

/** A file of a preview's folder, for `/preview/<key>/<path>`. */
export function previewFile(id: string, rel: string): { real: string; type: string } | undefined {
  const t = tickets.get(id),
    now = Date.now();
  if (!t) return undefined;
  if (now - t.used > TICKET_IDLE || now - t.made > TICKET_MAX) {
    tickets.delete(id);
    return undefined;
  }
  if (!rel || rel.includes("\0")) return undefined;
  const r = real(resolve(t.dir, rel));
  if (!r || !r.startsWith(t.dir + sep) || denied(r) || (t.only && r !== t.only)) return undefined;
  try {
    const st = statSync(r);
    if (!st.isFile() || st.size > MAX_IMAGE_FILE) return undefined;
  } catch {
    return undefined;
  }
  t.used = now;
  return { real: r, type: TYPES[extname(r).toLowerCase()] ?? "text/plain; charset=utf-8" };
}

/** For tests: forget links and preview keys. */
export function resetLinks() {
  linked.clear();
  seen.clear();
  candidateCache.clear();
  tickets.clear();
}

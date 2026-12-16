import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebServer } from "../src/web.ts";
import { Devices } from "../src/devices.ts";

async function serve() {
  const home = mkdtempSync(join(tmpdir(), "cfind-devices-")),
    prior = {
      HOME: process.env.HOME,
      CFIND_DATA_DIR: process.env.CFIND_DATA_DIR,
      CODEX_HOME: process.env.CODEX_HOME,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    };
  process.env.HOME = home;
  process.env.CFIND_DATA_DIR = join(home, "metrics");
  process.env.CODEX_HOME = join(home, "codex");
  delete process.env.CLAUDE_CONFIG_DIR;
  const web = createWebServer([]);
  await new Promise<void>((resolve, reject) => {
    web.server.once("error", reject);
    web.server.listen(0, "127.0.0.1", resolve);
  });
  const port = (web.server.address() as any).port,
    base = `http://127.0.0.1:${port}`;
  return {
    ...web,
    home,
    port,
    base,
    post: (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(base + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    close() {
      web.server.closeAllConnections();
      web.server.close();
      for (const [k, v] of Object.entries(prior))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** fetch cannot set Host, so this uses http directly. */
const withHost = (port: number, host: string, path: string, auth: string) =>
  new Promise<number>((resolve, reject) => {
    request(
      { host: "127.0.0.1", port, path, headers: { host, authorization: auth } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    )
      .on("error", reject)
      .end();
  });

test("a paired device uses its own token; codes are single use and limited", async () => {
  const s = await serve();
  try {
    const start = await s.post(`/api/devices?t=${s.token}`, {
      action: "pair-start",
    });
    assert.equal(start.status, 200);
    const { code, expires } = await start.json();
    assert.match(code, /^\d{6}$/);
    assert.ok(expires > Date.now());

    const paired = await s.post("/api/pair", { code, name: "iPhone" });
    assert.equal(paired.status, 200);
    const { token, id } = await paired.json();
    assert.match(token, /^[0-9a-f]{64}$/);
    const file = readFileSync(join(s.home, "metrics", "devices.json"), "utf8");
    assert.ok(!file.includes(token), "only a hash is stored");
    assert.ok(file.includes(id));

    // K2: the same code a second time.
    assert.equal((await s.post("/api/pair", { code, name: "x" })).status, 403);

    // K4: the device token works without the per-run token.
    const auth = { authorization: `Bearer ${token}` };
    assert.equal((await fetch(s.base + "/api/workspace", { headers: auth })).status, 200);
    // K6: but not on the Mac-only routes.
    assert.equal((await s.post("/api/devices", { action: "pair-start" }, auth)).status, 403);
    assert.equal((await s.post("/api/login", { profile: "claude" }, auth)).status, 403);
    // K5: a random token.
    assert.equal(
      (await fetch(s.base + "/api/workspace", {
        headers: { authorization: "Bearer " + "0".repeat(64) },
      })).status,
      403,
    );

    // The Mac lists the device without its token.
    const list = await (await fetch(`${s.base}/api/devices?t=${s.token}`)).json();
    assert.deepEqual(list.devices.map((d: any) => [d.id, d.name]), [[id, "iPhone"]]);
    assert.equal(list.devices[0].hash, undefined);

    // K5: revoke.
    assert.equal(
      (await s.post(`/api/devices?t=${s.token}`, { action: "revoke", id })).status,
      200,
    );
    assert.equal((await fetch(s.base + "/api/workspace", { headers: auth })).status, 403);
  } finally {
    s.close();
  }
});

test("wrong codes end a pairing and too many attempts are refused", async () => {
  const s = await serve();
  try {
    const { code } = await (
      await s.post(`/api/devices?t=${s.token}`, { action: "pair-start" })
    ).json();
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++)
      assert.equal((await s.post("/api/pair", { code: wrong })).status, 403);
    // K2: after 5 wrong tries the right code no longer works.
    assert.equal((await s.post("/api/pair", { code })).status, 403);
    // K3: more than 10 attempts in a minute.
    for (let i = 0; i < 4; i++) await s.post("/api/pair", { code: wrong });
    assert.equal((await s.post("/api/pair", { code: wrong })).status, 429);
  } finally {
    s.close();
  }
});

test("pairing codes expire", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfind-devices-")),
    devices = new Devices(join(dir, "devices.json"));
  try {
    let now = 1_000_000;
    devices.now = () => now;
    const { code } = devices.startPairing();
    now += 5 * 60 * 1000 + 1;
    assert.throws(() => devices.pair(code, "late"), /expired|not valid/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the paired tailnet host is allowed and other hosts are not", async () => {
  const s = await serve();
  try {
    const devices = new Devices(join(s.home, "metrics", "devices.json"));
    devices.setHost("mac.tail1234.ts.net");
    const { code } = devices.startPairing();
    const { token } = devices.pair(code, "iPhone");
    const auth = `Bearer ${token}`;
    assert.equal(await withHost(s.port, "mac.tail1234.ts.net", "/api/workspace", auth), 200);
    assert.equal(await withHost(s.port, "evil.example", "/api/workspace", auth), 403);
    assert.equal(await withHost(s.port, `127.0.0.1:${s.port}`, "/api/workspace", auth), 200);
  } finally {
    s.close();
  }
});

test("a repeated client id returns the first result and sends once", async () => {
  const s = await serve();
  try {
    let calls = 0;
    s.workspace.dismiss = () => {
      calls++;
    };
    const body = { action: "dismiss", id: "a", clientId: "c-1" };
    assert.equal((await s.post(`/api/agent?t=${s.token}`, body)).status, 200);
    assert.equal((await s.post(`/api/agent?t=${s.token}`, body)).status, 200);
    assert.equal(calls, 1);
  } finally {
    s.close();
  }
});

/** Status, body and headers of a GET with any headers, Host included. */
const get = (port: number, path: string, headers: Record<string, string>) =>
  new Promise<{ status: number; body: string; headers: any }>((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    })
      .on("error", reject)
      .end();
  });

/** Reads an event stream in the background; `until` waits for new text. */
function sseReader(res: Response) {
  const reader = res.body!.getReader(), decoder = new TextDecoder();
  let text = "", from = 0, closed = false;
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value);
      }
    } catch {}
    closed = true;
  })();
  return {
    get closed() {
      return closed;
    },
    stop: () => reader.cancel().catch(() => {}),
    /** The text since the last call, once `done` holds for it, it closes, or time is up. */
    async until(done: (t: string) => boolean, ms = 3000) {
      const end = Date.now() + ms;
      while (!done(text.slice(from)) && !closed && Date.now() < end)
        await new Promise((r) => setTimeout(r, 10));
      const out = text.slice(from);
      from = text.length;
      return out;
    },
  };
}

test("A1: the page with the Mac token loads only for a request from the Mac", async () => {
  const s = await serve();
  try {
    const devices = new Devices(join(s.home, "metrics", "devices.json"));
    devices.setHost("mac.tail1234.ts.net");
    const { code } = devices.startPairing();
    const phone = `Bearer ${devices.pair(code, "iPhone").token}`;
    const local = `127.0.0.1:${s.port}`;

    const page = await get(s.port, "/", { host: local });
    assert.equal(page.status, 200);
    assert.ok(page.body.includes(s.token));
    assert.equal(page.headers["x-frame-options"], "DENY");
    const csp = page.headers["content-security-policy"];
    assert.match(csp, /frame-ancestors 'none'/);
    // The inline token script runs only with this response's nonce.
    const nonce = /'nonce-([^']+)'/.exec(csp)![1];
    assert.ok(page.body.includes(`<script nonce="${nonce}">`));
    assert.match(csp, /script-src 'self' 'nonce-/);
    assert.equal((await get(s.port, "/dashboard.js", { host: local })).headers["content-security-policy"], "frame-ancestors 'none'");

    // Through the tailnet proxy: its own Host, or a local Host with forwarding headers.
    for (const headers of [
      { host: "mac.tail1234.ts.net" },
      { host: local, "x-forwarded-for": "100.64.0.2" },
      { host: local, "x-forwarded-host": "mac.tail1234.ts.net" },
      { host: local, forwarded: "for=100.64.0.2" },
    ]) {
      const r = await get(s.port, "/", headers);
      assert.equal(r.status, 403, JSON.stringify(headers));
      assert.ok(!r.body.includes(s.token));
      // The Mac token does not work there either, not even on the Mac-only routes.
      assert.equal((await get(s.port, `/api/devices?t=${s.token}`, headers)).status, 403);
      assert.equal((await get(s.port, `/api/workspace?t=${s.token}`, headers)).status, 403);
    }
    // The phone still works through the proxy.
    assert.equal(
      (await get(s.port, "/api/workspace", { host: "mac.tail1234.ts.net", authorization: phone, "x-forwarded-for": "100.64.0.2" })).status,
      200,
    );
    assert.equal((await get(s.port, `/api/devices?t=${s.token}`, { host: local })).status, 200);
  } finally {
    s.close();
  }
});

test("A2: a request target that is not a URL gets 400 and the daemon keeps running", async () => {
  const s = await serve();
  try {
    const { connect } = await import("node:net");
    const reply = await new Promise<string>((resolve, reject) => {
      const sock = connect(s.port, "127.0.0.1", () =>
        sock.write(`GET http://a:b/ HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nConnection: close\r\n\r\n`),
      );
      let text = "";
      sock.on("data", (d) => (text += d));
      sock.on("end", () => resolve(text));
      sock.on("error", reject);
    });
    assert.match(reply, /^HTTP\/1\.1 400/);
    assert.equal((await fetch(`${s.base}/api/workspace?t=${s.token}`)).status, 200);
  } finally {
    s.close();
  }
});

test("A3: removing a phone ends its open streams; A4: phones never get sign-in output", async () => {
  const s = await serve();
  try {
    const devices = new Devices(join(s.home, "metrics", "devices.json"));
    const pair = () => {
      const { code } = devices.startPairing();
      return devices.pair(code, "iPhone");
    };
    const a = pair(), b = pair();
    const open = (token?: string) =>
      fetch(`${s.base}/api/events?delta=1${token ? "" : `&t=${s.token}`}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    const mac = sseReader(await open()),
      phone = sseReader(await open(a.token)),
      other = sseReader(await open(b.token));
    const first = (t: string) => t.includes("event: workspace\n");
    // The Mac page gets the dashboard build; the phone app has no use for it.
    const macStart = await mac.until((t) => t.includes("event: version\n"));
    assert.match(macStart, /"logins":\[\]/);
    assert.match(macStart, /event: version\ndata: "\d/);
    const phoneStart = await phone.until(first);
    assert.ok(!phoneStart.includes('"logins"'));
    await other.until(first);
    const viaApi = await fetch(s.base + "/api/workspace", {
      headers: { authorization: `Bearer ${a.token}` },
    }).then((r) => r.json());
    assert.equal(viaApi.logins, undefined);

    // A sign-in writes output: the Mac stream gets it, the phone stream does not.
    const ws = s.workspace as any;
    ws.logins.set("claude", { child: { kill() {} }, output: "SIGNIN-MARKER", state: "running" });
    ws.emit();
    assert.ok((await mac.until((t) => t.includes("SIGNIN-MARKER"))).includes("SIGNIN-MARKER"));
    // One more change, so the phone gets a frame after the sign-in change.
    ws.agents.push({ id: "probe", profile: "claude", cwd: "/", state: "complete", messages: [] });
    ws.emit();
    const seen = await phone.until((t) => t.includes("probe"));
    assert.ok(seen.includes("probe"));
    assert.ok(!seen.includes("SIGNIN-MARKER"));
    assert.ok(!(phoneStart + seen).includes("event: version"), "phones get no version");
    ws.logins.clear();

    // Removing phone a ends its stream at once; phone b keeps its stream.
    assert.equal(
      (await s.post(`/api/devices?t=${s.token}`, { action: "revoke", id: a.id })).status,
      200,
    );
    await phone.until(() => false, 2000);
    assert.ok(phone.closed, "the removed phone's stream closed");
    assert.ok(!other.closed);
    await Promise.all([mac.stop(), other.stop()]);
  } finally {
    s.close();
  }
});

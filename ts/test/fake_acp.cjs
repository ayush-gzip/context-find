// A made-up `agy acp`: newline-delimited JSON-RPC on stdio. Prompt text picks the behavior.
// FAKE_LOG: every message the client sends, one JSON per line. FAKE_AUTH=out: signed out.
const fs = require("fs"), readline = require("readline");
const log = (x) => process.env.FAKE_LOG && fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(x) + "\n");
if (process.argv[2] === "models") {
  console.log("Fetching available models...\nModel One\nModel Two");
  process.exit(0);
}
log({ argv: process.argv.slice(2), env: Object.keys(process.env).filter((k) => /^(CLAUDE|ANTHROPIC|ANTIGRAVITY|CFIND_ACP)/.test(k)) });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
let nextId = 5000, n = 0;
const waiting = new Map(), cancels = new Map();
const ask = (method, params) => new Promise((resolve) => { const id = ++nextId; waiting.set(id, resolve); send({ id, method, params }); });
const out = (sid, text) => update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
async function prompt(m) {
  const sid = m.params.sessionId, text = m.params.prompt.map((b) => b.text || `[${b.type}]`).join("\n");
  if (text.includes("crash")) process.exit(3);
  if (text.includes("slow")) {
    out(sid, "working");
    await new Promise((r) => cancels.set(sid, r));
    return send({ id: m.id, result: { stopReason: "cancelled" } });
  }
  if (text.includes("approve")) {
    update(sid, { sessionUpdate: "tool_call", toolCallId: "t-ap", title: "Run rm -rf build", kind: "execute", status: "pending", rawInput: { command: "rm -rf build" } });
    const r = await ask("session/request_permission", {
      sessionId: sid,
      toolCall: { toolCallId: "t-ap", title: "Run rm -rf build", kind: "execute", rawInput: { command: "rm -rf build" } },
      options: [
        { optionId: "o-once", name: "Allow once", kind: "allow_once" },
        { optionId: "o-always", name: "Always allow", kind: "allow_always" },
        { optionId: "o-no", name: "Reject", kind: "reject_once" },
      ],
    });
    out(sid, "outcome:" + (r.outcome.optionId || r.outcome.outcome));
    update(sid, { sessionUpdate: "tool_call_update", toolCallId: "t-ap", status: r.outcome.optionId === "o-no" ? "failed" : "completed", content: [{ type: "content", content: { type: "text", text: "removed" } }] });
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
  if (text.includes("question")) {
    const r = await ask("elicitation/create", {
      sessionId: sid, mode: "form", message: "Pick",
      requestedSchema: { type: "object", properties: { color: { type: "string", title: "Which color?", enum: ["red", "blue"] }, notes: { type: "string", title: "Any notes?" } } },
    });
    out(sid, "answer:" + JSON.stringify(r));
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
  update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "secret thinking" } });
  out(sid, "Hello"); out(sid, " world");
  update(sid, { sessionUpdate: "plan", entries: [{ content: "Step one", status: "completed", priority: "high" }, { content: "Step two", status: "pending", priority: "low" }] });
  update(sid, { sessionUpdate: "tool_call", toolCallId: "t1", title: "cat notes.txt", kind: "execute", status: "in_progress", rawInput: { CommandLine: "cat notes.txt" } });
  update(sid, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "file body" } }, { type: "content", content: { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" } }] });
  update(sid, { sessionUpdate: "tool_call", toolCallId: "t2", title: "Edit a.ts", kind: "edit", status: "completed", locations: [{ path: "/w/a.ts" }], content: [{ type: "diff", path: "/w/a.ts", newText: "new" }] });
  if (text.includes("ask me")) update(sid, { sessionUpdate: "tool_call", toolCallId: "t3", title: "cfind ask", kind: "execute", status: "completed", rawInput: { CommandLine: 'cfind ask "Which branch?"' } });
  update(sid, { sessionUpdate: "future_thing", x: 1 });
  update(sid, { sessionUpdate: "future_thing", x: 2 });
  update(sid, { sessionUpdate: "usage_update", used: 1200, size: 1000000 });
  update(sid, { sessionUpdate: "session_info_update", title: "Notes chat" });
  out(sid, " done");
  send({ id: m.id, result: { stopReason: "end_turn" } });
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  log({ in: m });
  if (m.method == null && m.id != null) { const r = waiting.get(m.id); if (r) { waiting.delete(m.id); r(m.result); } return; }
  if (m.method === "session/cancel") { cancels.get(m.params.sessionId)?.(); return; }
  const reply = (result) => send({ id: m.id, result });
  const fail = (code, message) => send({ id: m.id, error: { code, message } });
  if (m.method === "initialize") return reply({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" }, agentCapabilities: { loadSession: true }, authMethods: [{ id: "oauth-personal", name: "Log in with Google" }] });
  if (process.env.FAKE_AUTH === "out") return fail(-32000, "Authentication required");
  if (m.method === "session/list") return reply({ sessions: [] });
  if (m.method === "session/new") {
    const sid = "s-" + ++n;
    reply({ sessionId: sid, modes: { currentModeId: "default", availableModes: [] }, models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "Model One" }, { modelId: "m2", name: "Model Two" }] } });
    update(sid, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "plan", description: "Plan first", input: { hint: "task" } }, { name: "compact", description: "Compact" }] });
    return;
  }
  if (m.method === "session/resume") {
    if (process.env.FAKE_NO_RESUME) return fail(-32601, "Method not found");
    if (m.params.sessionId.startsWith("foreign")) return fail(-32002, "session not found");
    return reply({ modes: { currentModeId: "plan" }, models: { currentModelId: "m2", availableModels: [{ modelId: "m1", name: "Model One" }, { modelId: "m2", name: "Model Two" }] } });
  }
  if (m.method === "session/load") {
    update(m.params.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old question" } });
    out(m.params.sessionId, "old answer");
    return reply({ models: { currentModelId: "m2", availableModels: [{ modelId: "m1", name: "Model One" }, { modelId: "m2", name: "Model Two" }] } });
  }
  if (m.method === "session/set_mode") { reply({}); return update(m.params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: m.params.modeId }); }
  if (m.method === "session/set_model" || m.method === "session/close") return reply({});
  if (m.method === "session/prompt") return void prompt(m);
  fail(-32601, "Method not found: " + m.method);
});
rl.on("close", () => process.exit(0));

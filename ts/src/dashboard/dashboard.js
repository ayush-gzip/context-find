"use strict";
const $ = (s, r = document) => r.querySelector(s),
  $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const T = window.CFIND_TOKEN;
history.replaceState(null, "", location.pathname + location.hash);
// What a reload for new code kept: the open chat and the drafts.
const kept = JSON.parse(sessionStorage.getItem("cfind-reload") || "null");
sessionStorage.removeItem("cfind-reload");
const S = {
  page: location.hash.slice(1) || "overview",
  metrics: null,
  workspace: { agents: [], logins: [] },
  accounts: [],
  days: 14,
  profile: "all",
  search: "",
  project: "all",
  sessions: [],
  remoteErrors: [],
  view: null,
  chat: null,
  /** Pushes the open local chat's new messages (watchChat). */
  chatStream: null,
  drafts: kept?.drafts || {},
  // One preview per chat, its latest render: { path, kind, line }. `previewFrom`
  // is the message link it came from; `previewOpen` and `previewHid` say whether
  // the panel shows and whether the user hid it; `previewNew` marks the button.
  previews: kept?.previews?.items || {},
  previewFrom: kept?.previews?.from || {},
  previewOpen: kept?.previews?.open || {},
  previewHid: kept?.previews?.hid || {},
  previewNew: {},
  images: {},
  /** Sent messages the chat does not show yet, by chat key. */
  outbox: {},
  // Messages the daemon holds for busy terminal chats (the outbox event), and the one being edited.
  held: [],
  heldEdit: null,
  // Chats cfind closed to free memory (the sleep event) and the setting.
  sleep: { on: false, lost: 0, chats: [] },
  // The / menu per profile and folder: a list, null while it loads, or an error.
  commands: {},
  slashAt: 0,
  chatFull: localStorage.getItem("cfind-chat-size") !== "panel",
  // Agents whose subagents the user unfolded.
  openKids: new Set(),
  phones: { devices: [] },
  // Goals and questions per project (the todos event), and the page's own state.
  todos: { projects: [] },
  todoNotes: {},
  todoDone: new Set(),
  todoRemove: null,
  uploads: null,
  pairing: null,
  login: null,
  limit: 100,
};
const colors = { claude: "#d77b56", personal: "#a17bd0", codex: "#577be5", agy: "#3f9c8e", "agy-app": "#5aa0c8" },
  labels = {
    overview: "Overview",
    workspace: "Agents",
    sessions: "Sessions",
    todos: "To do",
    machines: "Machines",
    settings: "Connections",
  };
const formatter = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});
const num = (n) => formatter.format(n || 0),
  full = (n) => Number(n || 0).toLocaleString();
const total = (t, p) =>
  (t?.input || 0) +
  (t?.output || 0) +
  (p === "codex" ? 0 : (t?.created || 0) + (t?.cached || 0));
const age = (t) => {
  if (!t) return "Unknown";
  const d = Math.max(0, (Date.now() - t) / 1000);
  return d < 60
    ? `${Math.floor(d)}s ago`
    : d < 3600
      ? `${Math.floor(d / 60)}m ago`
      : d < 86400
        ? `${Math.floor(d / 3600)}h ago`
        : `${Math.floor(d / 86400)}d ago`;
};
const elapsed = (t) => {
  const d = Math.max(0, Date.now() - t) / 1000;
  return d < 60
    ? `${Math.floor(d)}s`
    : d < 3600
      ? `${Math.floor(d / 60)}m ${Math.floor(d % 60)}s`
      : `${Math.floor(d / 3600)}h ${Math.floor((d % 3600) / 60)}m`;
};
const folder = (p) =>
  /^\/(Users|home)\/[^/]+\/?$/.test(p || "")
    ? "~"
    : String(p || "Unknown project")
        .split(/[\\/]/)
        .filter(Boolean)
        .slice(-2)
        .join("/");
const state = (s) =>
  ({
    idle: "Idle",
    unknown: "Unknown",
    running: "Running",
    queued: "Queued",
    waiting: "Needs input",
    asking: "Needs your answer",
    failed: "Failed",
    complete: "Complete",
    completed: "Complete",
    stopped: "Stopped",
    stale: "Stale",
    errored: "Failed",
    shutdown: "Stopped",
    finished: "Complete",
    pending_init: "Starting",
    asleep: "Asleep",
    waking: "Starting",
    sleeping: "Closing",
  })[s] || s;
const profileLabel = (id) =>
  S.metrics?.profiles.find((p) => p.id === id)?.label || id;
function toast(text) {
  $("#toast").textContent = text;
  $("#toast").hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => ($("#toast").hidden = true), 6000);
}
let searchRun;
async function api(path, body) {
  const r = await fetch(
    "/api/" +
      path +
      (path.includes("?") ? "&" : "?") +
      "t=" +
      encodeURIComponent(T),
    body
      ? {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      : {},
  );
  const data = await r.json();
  if (!r.ok || data.error)
    throw new Error(data.error || `Request failed (${r.status})`);
  return data;
}
let workspaceFrame = 0;
function drawWorkspace() {
  workspaceFrame = 0;
  updateStatus();
  renderAgents();
  // Only the viewed agent's chat reads workspace data, and a change to another
  // agent keeps this one's object.
  if (S.view?.kind === "agent") {
    const a = viewAgent();
    if (!a || a !== S.chatAgent) renderChat();
  }
  updateLogin();
}
/** A workspace change touches only the agent cards, so the rest of the page stays. */
function renderAgents() {
  if (!S.metrics) return;
  if (S.page === "workspace") {
    if (!patchBoard()) render();
  } else if (S.page === "overview") {
    if (reportedCost() !== S.shownCost || !patchActive()) render();
  }
}
function connect() {
  // The first metrics and workspace events are whole; the -delta ones after them
  // carry only what changed (src/delta.ts).
  const stream = new EventSource(
    "/api/events?delta=1&t=" + encodeURIComponent(T),
  );
  stream.onopen = () => {
    $("#live-badge").className = "live-badge";
    $("#live-badge").innerHTML = "<i></i> Live";
    $("#collector-dot").style.background = "";
  };
  stream.onerror = () => {
    $("#live-badge").className = "live-badge offline";
    $("#live-badge").innerHTML = "<i></i> Reconnecting";
    $("#collector-dot").style.background = "#dba379";
    $("#collector-state").innerHTML =
      "Connection lost<small>Reconnecting automatically</small>";
  };
  const onMetrics = () => {
    updateStatus();
    render();
    followSession();
  };
  const onWorkspace = () => {
    // The server can send a change every 16 ms; draw at most once per frame.
    if (!workspaceFrame) workspaceFrame = requestAnimationFrame(drawWorkspace);
  };
  stream.addEventListener("metrics", (e) => {
    S.metrics = JSON.parse(e.data);
    onMetrics();
  });
  stream.addEventListener("metrics-delta", (e) => {
    if (!S.metrics) return;
    S.metrics = cfindDelta.applyDelta(S.metrics, JSON.parse(e.data));
    onMetrics();
  });
  stream.addEventListener("workspace", (e) => {
    S.workspace = JSON.parse(e.data);
    onWorkspace();
    if (kept?.chat) {
      reopenChat(kept.chat);
      kept.chat = null;
    }
  });
  stream.addEventListener("version", (e) => {
    if (JSON.parse(e.data) !== window.CFIND_VERSION) S.stale = true;
  });
  // An event that changes nothing draws nothing (the empty lists at connect).
  let todosRaw = '{"projects":[]}',
    heldRaw = '{"chats":[]}',
    sleepRaw = "";
  stream.addEventListener("todos", (e) => {
    if (e.data === todosRaw) return;
    todosRaw = e.data;
    S.todos = JSON.parse(e.data);
    onTodos();
  });
  stream.addEventListener("outbox", (e) => {
    if (e.data === heldRaw) return;
    heldRaw = e.data;
    S.held = JSON.parse(e.data).chats || [];
    onHeld();
  });
  stream.addEventListener("sleep", (e) => {
    if (e.data === sleepRaw) return;
    sleepRaw = e.data;
    const d = JSON.parse(e.data);
    S.sleep = { on: !!d.on, lost: d.lost || 0, chats: d.chats || [] };
    onHeld();
  });
  stream.addEventListener("workspace-delta", (e) => {
    S.workspace = cfindDelta.applyDelta(S.workspace, JSON.parse(e.data));
    onWorkspace();
  });
}
function updateStatus() {
  const m = S.metrics;
  if (!m) return;
  $("#footer-sources").textContent =
    `${m.profiles.length} SOURCES · ${m.sessions.length} SESSIONS`;
  $("#footer-update").textContent = `Updated ${age(m.updatedAt)}`;
  $("#collector-state").innerHTML =
    `Collector connected<small>${m.collecting ? "Reading local records" : "Local records are current"}</small>`;
  $("#agent-count").textContent = allAgents().filter((a) =>
    ["running", "waiting", "queued"].includes(a.state),
  ).length;
}
function sourceOptions() {
  return (
    '<option value="all">All profiles</option>' +
    (S.metrics?.profiles || [])
      .map(
        (p) =>
          `<option value="${esc(p.id)}" ${p.id === S.profile ? "selected" : ""}>${esc(p.label)}</option>`,
      )
      .join("")
  );
}
function toolbar() {
  return `<div class="toolbar"><select data-profile aria-label="Profile">${sourceOptions()}</select><select data-days aria-label="Date range">${[7, 14, 30, 90, 0].map((d) => `<option value="${d}" ${d === S.days ? "selected" : ""}>${d ? `Last ${d} days` : "All time"}</option>`).join("")}</select></div>`;
}
function heading(eyebrow, title, subtitle, controls = toolbar()) {
  return `<div class="page-heading"><div><h1>${title}</h1><p>${subtitle}</p></div>${controls}</div>`;
}
function inScope(p) {
  return S.profile === "all" || p === S.profile;
}
function cutoff() {
  if (!S.days) return "";
  const d = new Date();
  d.setDate(d.getDate() - S.days + 1);
  return d.toLocaleDateString("en-CA");
}
function scopedDays() {
  const start = cutoff();
  return (S.metrics?.days || []).filter(
    (d) => inScope(d.profile) && (!start || d.day >= start),
  );
}
function scopedSessions() {
  const start = cutoff();
  return (S.metrics?.sessions || []).filter(
    (s) =>
      inScope(s.profile) &&
      (S.project === "all" || s.cwd === S.project) &&
      (!start || new Date(s.updatedAt).toLocaleDateString("en-CA") >= start),
  );
}
function sums() {
  return scopedDays().reduce(
    (t, d) => ({
      input: t.input + d.tokens.input,
      output: t.output + d.tokens.output,
      cached: t.cached + d.tokens.cached,
      created: t.created + d.tokens.created,
      total: t.total + total(d.tokens, d.profile),
    }),
    { input: 0, output: 0, cached: 0, created: 0, total: 0 },
  );
}
function empty(title, description, button = false) {
  return `<div class="empty"><span class="empty-symbol">⌘</span><h3>${title}</h3><p>${description}</p>${button ? '<button class="button light" data-new>＋ Start an agent</button>' : ""}</div>`;
}
function resetTime(q) {
  if (!q) return "Open a session to collect usage";
  const d = q.resetsAt * 1000 - Date.now();
  if (d <= 0) return "Awaiting refresh";
  return d < 3600000
    ? `${Math.ceil(d / 60000)}m to reset`
    : d < 86400000
      ? `${Math.floor(d / 3600000)}h ${Math.floor((d % 3600000) / 60000)}m to reset`
      : `${Math.floor(d / 86400000)}d ${Math.floor((d % 86400000) / 3600000)}h to reset`;
}
function quotaLine(label, q) {
  const valid = q && q.resetsAt * 1000 > Date.now(),
    left = valid ? Math.round(100 - q.used) : null;
  return `<div class="quota-line"><div class="labels"><span>${label}<small data-reset="${esc(JSON.stringify(q || null))}">${resetTime(q)}</small></span><strong>${left === null ? "—" : left + "%"}<span class="sr-only"> remaining</span></strong></div><div class="meter" role="meter" aria-label="${label} quota remaining" ${left !== null ? `aria-valuenow="${left}" aria-valuemin="0" aria-valuemax="100"` : ""}><span style="width:${left || 0}%"></span></div></div>`;
}
function quotaCards() {
  return `<div class="quota-grid">${[...(S.metrics?.profiles || [])]
    .sort(
      (a, b) =>
        ["claude", "personal", "codex", "agy", "agy-app"].indexOf(a.id) -
        ["claude", "personal", "codex", "agy", "agy-app"].indexOf(b.id),
    )
    .map((p) => {
      const a = S.accounts.find((a) => a.profile === p.id),
        l = p.limits,
        weekValid = l?.week && l.week.resetsAt * 1000 > Date.now(),
        // Some accounts report only a weekly limit (the status line has no five_hour).
        weekOnly = !!l && !l.session && weekValid,
        q = weekOnly ? l.week : l?.session,
        valid = q && q.resetsAt * 1000 > Date.now(),
        left = valid ? Math.round(100 - q.used) : null;
      return `<article class="panel quota-card ${p.id === "codex" ? "codex" : p.id === "personal" ? "personal" : "claude"}"><div class="card-top"><div class="source-title"><span class="source-logo">${sourceIcon(p.source)}</span><div>${p.source === "codex" ? "Codex" : p.source === "agy" ? "Antigravity" : "Claude"}<small>${p.id === "personal" ? "Personal" : p.source === "claude" ? "Default profile" : p.source === "agy" ? (p.id === "agy" ? "CLI" : "App") : "ChatGPT"}</small></div></div><span class="plan-pill">${esc(l?.plan || a?.plan || "Local")}</span></div><div class="quota-summary"><div class="quota-number ${left === null ? "unavailable" : ""}">${left === null ? "Not available" : left + "<span>%</span>"}</div><div class="quota-caption">${weekOnly ? "Weekly remaining" : left === null ? "Waiting for session telemetry" : "Session remaining"}</div></div><div class="meter"><span style="width:${left || 0}%"></span></div><div class="quota-reset" data-reset="${esc(JSON.stringify(q || null))}">${resetTime(q)}</div>${weekOnly ? "" : `<div class="weekly-usage"><span>Weekly remaining</span><strong>${weekValid ? Math.round(100 - l.week.used) + "%" : "—"}</strong></div><div class="meter weekly-meter"><span style="width:${weekValid ? 100 - l.week.used : 0}%"></span></div>`}<div class="quota-foot"><span>${l ? "Updated " + age(l.observedAt) : "Updates from local agent events"}</span><span title="All recorded token usage">${num(total(p.tokens, p.id))} tokens</span></div></article>`;
    })
    .join("")}</div>`;
}
function chart() {
  const byDay = new Map();
  for (const d of scopedDays()) {
    if (!byDay.has(d.day)) byDay.set(d.day, {});
    byDay.get(d.day)[d.profile] =
      (byDay.get(d.day)[d.profile] || 0) + total(d.tokens, d.profile);
  }
  const days = [],
    count = S.days || 0;
  if (!S.days) days.push(...[...byDay.keys()].sort());
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    days.push(d.toLocaleDateString("en-CA"));
  }
  const max = Math.max(
      1,
      ...days.map((d) =>
        Object.values(byDay.get(d) || {}).reduce((s, v) => s + v, 0),
      ),
    ),
    t = sums();
  return `<div class="panel"><div class="panel-head"><h2 class="panel-title">Usage over time <span class="faint">↗</span></h2><div class="legend">${(
    S.metrics?.profiles || []
  )
    .filter((p) => inScope(p.id))
    .map(
      (p) =>
        `<span><i style="background:${colors[p.id] || colors.claude}"></i>${esc(p.id === "personal" ? "Personal" : p.id === "claude" ? "Default" : p.label)}</span>`,
    )
    .join(
      "",
    )}</div></div><div class="stat-row"><div><div class="stat-label">Total tokens</div><div class="stat-value">${num(t.total)}</div><div class="stat-note">In selected period</div></div><div><div class="stat-label">Input</div><div class="stat-value">${num(t.input)}</div><div class="stat-note">Prompts and context</div></div><div><div class="stat-label">Output</div><div class="stat-value">${num(t.output)}</div><div class="stat-note">Written by agents</div></div><div><div class="stat-label">Cache</div><div class="stat-value">${num(t.cached + t.created)}</div><div class="stat-note">${num(t.cached)} read · ${num(t.created)} written</div></div><div><div class="stat-label">Sessions</div><div class="stat-value">${full(scopedSessions().length)}</div><div class="stat-note">In the selected period</div></div></div><div class="chart-wrap"><div class="chart" role="img" aria-label="Daily token usage by profile">${days
    .map((d) => {
      const values = byDay.get(d) || {},
        sum = Object.values(values).reduce((s, v) => s + v, 0);
      return `<div class="chart-col" tabindex="0" aria-label="${d}: ${full(sum)} tokens"><div class="chart-tooltip">${esc(d)} · ${num(sum)} tokens</div>${Object.entries(
        values,
      )
        .map(
          ([p, v]) =>
            `<span style="height:${Math.max(0.4, (v / max) * 100)}%;background:${colors[p] || colors.claude}"></span>`,
        )
        .join("")}</div>`;
    })
    .join(
      "",
    )}</div><div class="chart-labels"><span>${days[0]?.slice(5)}</span><span>${days[Math.floor(days.length / 2)]?.slice(5)}</span><span>Today</span></div></div><div class="chart-caption">Local calendar days · Counts come from recorded usage, not billing.</div></div>`;
}
const recentFirst = (a, b) =>
  (b.updatedAt || b.startedAt || 0) - (a.updatedAt || a.startedAt || 0) ||
  `${a.profile || ""}|${a.id}`.localeCompare(`${b.profile || ""}|${b.id}`);
/** The board's order: when you or the agent last wrote. Tool runs and other
 *  file writes move `updatedAt` but not this. */
const lastTalk = (a) => a.lastActive || a.updatedAt || a.startedAt || 0;
const talkFirst = (a, b) => lastTalk(b) - lastTalk(a) || recentFirst(a, b);
/** A turn that ended on a question (`cfind ask`, or the reply asks) shows as its own state. */
const shownState = (x) =>
  napOf(x.profile, x.sid || x.id)?.state || (x.ask && x.state === "idle" ? "asking" : x.state);
/** The row of a chat cfind closed (asleep), is starting (waking) or is closing (sleeping). */
const napOf = (profile, sid) =>
  sid ? S.sleep.chats.find((c) => c.sid === sid && c.profile === profile) : undefined;
function allAgents() {
  const owned = S.workspace.agents.map((a) => ({
      ...a,
      state: shownState(a),
      lastActive: Math.max(
        0,
        ...a.messages
          .filter((m) => m.role === "user" || m.role === "assistant")
          .map((m) => m.time || 0),
      ),
      owned: true,
      children: [...a.children].sort(recentFirst),
    })),
    ids = new Set(owned.map((a) => a.profile + "|" + a.sid));
  const observed = (S.metrics?.sessions || [])
    .filter(
      (s) =>
        !s.parent &&
        !ids.has(s.profile + "|" + s.id) &&
        (s.open ||
          napOf(s.profile, s.id) ||
          ["running", "waiting", "stale"].includes(s.state) ||
          // A closed session that asked today still waits for an answer.
          (s.ask && Date.now() - s.updatedAt < 24 * 3600 * 1000)),
    )
    .map((s) => ({
      ...s,
      state: shownState(s),
      sid: s.id,
      owned: false,
      // An idle session's old subagents are done unless they still report.
      children: (S.metrics?.sessions || [])
        .filter(
          (c) =>
            c.profile === s.profile &&
            c.parent === s.id &&
            (s.state !== "idle" || ["running", "waiting"].includes(c.state)),
        )
        .map((c) => ({
          id: c.id,
          task: c.title,
          state: c.state,
          model: c.model,
          updatedAt: c.updatedAt,
        }))
        .sort(recentFirst),
    }));
  return [...owned, ...observed]
    .filter((a) => inScope(a.profile))
    .sort(talkFirst);
}
function kids(children) {
  const live = children.filter((c) =>
    ["running", "waiting"].includes(c.state),
  ).length;
  return `${children.length} subagent${children.length === 1 ? "" : "s"}${live ? ` · ${live} running` : ""}`;
}
function agentCard(a) {
  return `<div data-key="${esc(a.id)}"><button class="agent-card${napOf(a.profile, a.sid) ? " asleep" : ""}" data-agent="${esc(a.id)}" data-owned="${a.owned ? "1" : "0"}" data-profile-id="${esc(a.profile)}" style="width:100%"><div class="agent-top"><span><i class="state-dot ${esc(a.state)}"></i>${esc(state(a.state))}${a.shell && a.state === "idle" ? " · background command running" : ""}</span><span>${a.owned ? "In workspace" : "External session"}</span></div><h3>${esc(a.title || "Agent session")}</h3><div class="agent-meta">${esc(folder(a.cwd))}${stepChip(a.sid)}${heldChip(a.sid)}${a.asleep ? ' <span class="step-chip">Asleep</span>' : ""}</div><div class="agent-bottom"><span style="color:${colors[a.profile] || colors.claude}">${esc(profileLabel(a.profile))}</span><span>${esc(a.model || "Default model")} · ${elapsed(a.startedAt)}</span></div>${a.queue?.length ? `<div class="agent-meta" style="margin-top:12px">${a.queue.length} prompt${a.queue.length === 1 ? "" : "s"} queued</div>` : ""}</button>${a.children?.length ? `<details class="subagents" data-parent="${esc(a.id)}"${S.openKids.has(a.id) ? " open" : ""}><summary>${kids(a.children)}</summary><div class="agent-children">${a.children.map((c) => `<div class="child-card" role="button" tabindex="0" data-child="${esc(c.id)}" data-profile-id="${esc(a.profile)}"><span class="child-task"><span class="state-dot ${esc(c.state)}"></span> ${esc(c.task)}</span><small><span>↳ ${esc(state(c.state))}</span><span>${esc(c.model || "Subagent")}</span></small></div>`).join("")}</div></details>` : ""}</div>`;
}
const ACTIVE = ["running", "waiting", "asking", "queued", "stale"];
function activeCanvas() {
  const agents = allAgents().filter((a) => ACTIVE.includes(a.state));
  return `<div class="section-heading"><h2>Active agents <span class="count">${agents.length}</span></h2><span class="section-sub">Including subagents</span></div><div class="canvas">${agents.length ? `<div class="agent-grid">${agents.map(agentCard).join("")}</div>` : empty("No agents running", "Start a new agent to see its progress here.", true)}</div>`;
}
function activity() {
  const signals = (S.metrics?.activity || []).filter((a) => inScope(a.profile)),
    events = [
      ...signals.map((a) => ({
        title: a.agentType ? `${a.agentType} · ${a.event}` : a.event,
        detail: profileLabel(a.profile) + " · " + folder(a.cwd),
        time: a.updatedAt,
        profile: a.profile,
      })),
      ...(S.metrics?.sessions || [])
        .filter((s) => inScope(s.profile) && !s.parent)
        .slice(0, 5)
        .map((a) => ({
          title: a.title,
          detail: profileLabel(a.profile) + " · " + folder(a.cwd),
          time: a.updatedAt,
          profile: a.profile,
        })),
    ]
      .sort((a, b) => b.time - a.time)
      .slice(0, 5);
  return `<div class="panel activity-panel"><div class="panel-head"><h2 class="panel-title">Recent activity</h2><span class="online-dot"></span></div><div class="activity-list">${events.length ? events.map((e) => `<div class="activity-row"><span class="activity-icon" style="--accent:${colors[e.profile] || colors.claude}">${sourceIcon(profileSource(e.profile))}</span><div class="activity-details"><b>${esc(e.title)}</b><small>${esc(e.detail)}</small></div><time>${age(e.time)}</time></div>`).join("") : empty("Listening for activity", "New agent events will appear here.")}</div><div class="chart-caption">Live events from local sessions</div></div>`;
}
function sessionsTable(rows, limited = true) {
  const shown = rows.slice(0, limited ? S.limit : 8);
  return `<div class="panel"><div class="table-wrap"><table><thead><tr><th>Conversation</th><th>Account</th><th>Model</th><th>Tokens</th><th>Last active</th><th></th></tr></thead><tbody>${shown.map((s) => `<tr data-session="${esc(s.id || s.sid)}" data-profile-id="${esc(s.profile || s.source)}" data-path="${esc(s.path)}" data-host="${esc(s.host || "")}" tabindex="0"><td><div class="session-name">${esc(s.title || s.summary)}${stepChip(s.id || s.sid)}${heldChip(s.id || s.sid)}${napChip(s)}<small>${esc(folder(s.cwd))}${s.parent ? " · subagent" : ""}</small></div></td><td><span class="source-chip" style="--accent:${colors[s.profile || s.source] || colors.claude}">${esc(profileLabel(s.profile || s.source))}</span></td><td class="numeric">${esc(s.model || "—")}</td><td class="numeric">${s.usageAvailable ? num(total(s.tokens, s.profile)) : "—"}</td><td class="numeric">${age(s.updatedAt || s.mtime * 1000)}</td><td>↗</td></tr>`).join("")}</tbody></table>${!rows.length ? empty("No sessions found", "Change the filters or search for another phrase.") : ""}</div><div class="table-note"><span>${shown.length} of ${rows.length} sessions · Select a row to read</span>${limited && rows.length > shown.length ? '<button class="button" data-more>Show more</button>' : ""}</div></div>`;
}
function overview() {
  return (
    heading(
      "",
      "Overview",
      new Date().toLocaleDateString(undefined, {
        weekday: "long",
        month: "long",
        day: "numeric",
      }),
    ) +
    quotaCards() +
    todoCard() +
    `<div class="dashboard-grid">${chart()}${activity()}</div>` +
    `<div class="dashboard-grid">${projectsPanel()}${modelsPanel()}</div>` +
    activeCanvas() +
    `<div class="section-heading"><h2>Recent sessions</h2><button class="button" data-page="sessions">View all sessions ↗</button></div>` +
    sessionsTable(scopedSessions(), false)
  );
}
// ---- To do: goals and open questions per project (src/todo.ts) ----
const stepKind = (i) => i.kind === "step";
const todoKey = (root, id) => root + "#" + id;
const openQuestions = () =>
  S.todos.projects.flatMap((p) =>
    p.items
      .filter((i) => i.kind === "question" && i.status === "open")
      .map((item) => ({ p, item })),
  );
function updateTodoBadge() {
  const n = openQuestions().length,
    el = $("#todo-count");
  el.textContent = n;
  el.hidden = !n;
}
function onTodos() {
  updateTodoBadge();
  // The same one-draw-per-frame rule as the workspace.
  if (todoFrame) return;
  todoFrame = requestAnimationFrame(() => {
    todoFrame = 0;
    if (S.page === "todos") {
      if (!patchTodos()) render();
    } else if (S.page === "workspace") renderAgents();
    else render();
    updateChatTodo();
  });
}
let todoFrame = 0;
function todoCard() {
  const q = openQuestions();
  if (!q.length) return "";
  return `<div class="panel todo-card"><div class="panel-head"><h2 class="panel-title">Open questions</h2><small>${q.length} open</small></div><div class="todo-card-list">${q
    .slice(0, 5)
    .map(
      ({ p, item }) =>
        `<button class="todo-card-row" data-page="todos"><small>${esc(p.name)}</small><span class="todo-id">#${item.id}</span><span class="todo-card-text">${esc(item.text)}</span></button>`,
    )
    .join("")}</div></div>`;
}
const todoSession = (c) =>
  c &&
  (S.metrics?.sessions || []).find(
    (s) => (s.id || s.sid) === c.sid && (!c.source || s.source === c.source),
  );
function todoItem(p, i, inChat) {
  const k = todoKey(p.root, i.id),
    ids = `data-root="${esc(p.root)}" data-id="${i.id}"`,
    s = i.kind === "question" && !inChat ? todoSession(i.chat) : null,
    note = S.todoNotes[k],
    armed = S.todoRemove?.key === k;
  return `<li class="todo-item${i.status === "done" ? " done" : ""}" data-key="${esc(k)}"><input type="checkbox" class="todo-check" data-todo="toggle" ${ids} data-fk="c${esc(k)}" aria-label="Mark #${i.id} done" ${i.status === "done" ? "checked" : ""} /><div class="todo-body"><div class="todo-text"><span class="todo-id">#${i.id}</span> ${esc(i.text)}</div><div class="todo-meta">${age(i.created)}${s ? ` · <button class="todo-link" data-todo="chat" data-sid="${esc(i.chat.sid)}" data-source="${esc(i.chat.source)}">${esc(s.title || s.summary || "Chat")}</button>` : ""}</div>${i.status === "answered" && i.answer ? `<div class="todo-answer-text">${esc(i.answer)}</div>` : ""}${note ? `<div class="todo-note">${esc(note)}</div>` : ""}${i.kind === "question" && i.status === "open" ? `<form class="todo-form" data-todo-form="answer" ${ids}><input name="text" maxlength="1000" placeholder="Answer" aria-label="Answer to #${i.id}" autocomplete="off" data-fk="a${esc(k)}" /><button class="button" type="submit">Send</button></form>` : ""}</div><button class="todo-remove${armed ? " armed" : ""}" data-todo="remove" ${ids} data-fk="r${esc(k)}">${armed ? "Remove?" : "Remove"}</button></li>`;
}
function todoProject(p) {
  const live = p.items.filter((i) => i.status !== "done"),
    done = p.items.filter((i) => i.status === "done"),
    group = (title, kind) => {
      const list = live.filter((i) => i.kind === kind);
      return list.length
        ? `<h3 class="todo-group">${title}</h3><ul class="todo-items">${list.map((i) => todoItem(p, i)).join("")}</ul>`
        : "";
    };
  return `<section class="panel todo-project" data-key="${esc(p.root)}"><div class="todo-head"><h2>${esc(p.name)}</h2><small>${esc(p.root)}</small></div>${group("Questions", "question")}${group("Goals", "goal")}${live.length ? "" : '<p class="todo-none">Nothing open.</p>'}${done.length ? `<details class="todo-done" data-root="${esc(p.root)}" ${S.todoDone.has(p.root) ? "open" : ""}><summary>Done <span>${done.length}</span></summary><ul class="todo-items">${done.map((i) => todoItem(p, i)).join("")}</ul></details>` : ""}<form class="todo-form todo-add" data-todo-form="add" data-root="${esc(p.root)}"><input name="text" maxlength="1000" placeholder="Add goal" aria-label="Add goal to ${esc(p.name)}" autocomplete="off" data-fk="g${esc(p.root)}" /><button class="button" type="submit">Add</button></form></section>`;
}
const todoProjects = () =>
  S.todos.projects
    .map((p) => ({ ...p, items: p.items.filter((i) => !stepKind(i)) }))
    .filter((p) => p.items.length)
    .sort((a, b) => {
    const q = (p) => p.items.some((i) => i.kind === "question" && i.status === "open") ? 1 : 0,
      t = (p) => Math.max(0, ...p.items.map((i) => i.updated));
    return q(b) - q(a) || t(b) - t(a);
  });
function todos() {
  const list = todoProjects();
  return (
    heading("", "To do", "Goals and questions your agents keep for each project.", "") +
    `<div class="todo-projects">${list.map(todoProject).join("")}</div>` +
    (list.length ? "" : empty("Nothing to do", "Agents add goals and questions here with cfind todo."))
  );
}
/** Draws only the projects that changed. False when the page needs a full draw. */
function patchTodos() {
  const box = $(".todo-projects");
  if (!box) return false;
  const list = todoProjects();
  if (!list.length) return false;
  const focus = document.activeElement,
    fk = focus && box.contains(focus) ? focus.dataset.fk : null;
  const items = list.map((p) => {
    const old = [...box.children].find((el) => el.dataset.key === p.root);
    // A section with the cursor in it keeps its typed text until it loses focus.
    if (old && focus && old.contains(focus) && focus.type === "text" && focus.value && old._html)
      return { key: p.root, html: old._html };
    return { key: p.root, html: todoProject(p) };
  });
  patch(box, items);
  if (fk) {
    const el = $(`[data-fk="${CSS.escape(fk)}"]`, box);
    if (el && el !== document.activeElement) el.focus({ preventScroll: true });
  }
  return true;
}
function todoApply(root, item, drop) {
  const p = S.todos.projects.find((p) => p.root === root);
  if (!p) return;
  p.items = drop
    ? p.items.filter((i) => i.id !== item.id)
    : p.items.some((i) => i.id === item.id)
      ? p.items.map((i) => (i.id === item.id ? item : i))
      : [...p.items, item];
  updateTodoBadge();
  redrawTodos();
}
async function todoAct(action, root, id, text, extra) {
  try {
    const d = await api("todos", { action, root, id, text, ...extra });
    todoApply(root, d.item, action === "drop");
    return d.item;
  } catch (e) {
    toast(e.message);
    redrawTodos();
  }
}
/** Sends a message to a chat the way the composer does (agent, live terminal, or resume). */
async function sendToChat(s, prompt) {
  const a = S.workspace.agents.find(
    (a) => a.profile === s.profile && (a.history === s.path || a.sid === s.id),
  );
  if (a) {
    await api("agent", { action: "send", id: a.id, prompt, images: [] });
    return true;
  }
  // An answer goes only to a chat that is open now; it never starts a closed one.
  if (!s.open) return false;
  const c = composerState(null, s);
  if (!c.enabled) return false;
  if (c.live)
    await api("agent", {
      action: "live-send",
      profile: s.profile,
      sid: s.id,
      prompt,
      images: [],
    });
  else
    await api("agent", {
      action: "create",
      profile: s.profile,
      cwd: s.cwd,
      sid: s.id,
      prompt,
      images: [],
    });
  return true;
}
async function answerTodo(form) {
  const root = form.dataset.root,
    id = +form.dataset.id,
    input = form.elements.text,
    text = input.value.trim();
  if (!text) return;
  const item = S.todos.projects.find((p) => p.root === root)?.items.find((i) => i.id === id);
  if (!item) return;
  form.querySelector("button").disabled = true;
  const saved = await todoAct("answer", root, id, text);
  if (!saved) return void (form.querySelector("button").disabled = false);
  input.value = "";
  const s = todoSession(item.chat),
    prompt = `Answer to cfind todo #${id} (${item.text.length > 120 ? item.text.slice(0, 120) : item.text}): ${text}`;
  let sent = false;
  try {
    sent = !!s && (await sendToChat(s, prompt));
  } catch {}
  S.todoNotes[todoKey(root, id)] = sent
    ? "Sent to the chat."
    : "Saved. The agent sees it next time it runs cfind todo.";
  redrawTodos();
}
/** Redraws every place that shows items: the page, the chat panel, the chips. */
function redrawTodos() {
  if (S.page === "todos") patchTodos();
  updateChatTodo();
}
/** Done and total steps per chat id. */
function stepCounts() {
  const m = new Map();
  for (const p of S.todos.projects)
    for (const i of p.items)
      if (stepKind(i) && i.chat) {
        const c = m.get(i.chat.sid) || { done: 0, total: 0 };
        c.total++;
        if (i.status === "done") c.done++;
        m.set(i.chat.sid, c);
      }
  return m;
}
const stepChip = (sid) => {
  const c = sid && S.todos.projects.length ? stepCounts().get(sid) : null;
  return c
    ? ` <span class="step-chip" title="${c.done} of ${c.total} steps done">${c.done}/${c.total}</span>`
    : "";
};
/** The open chat's id, source and folder. */
function chatIdent() {
  const a = viewAgent(),
    v = S.view?.kind === "session" ? S.view.s : null,
    sid = a ? a.sid : v?.id;
  if (!sid) return null;
  const ms = (S.metrics?.sessions || []).find((x) => (x.id || x.sid) === sid) || v,
    source = ms?.source || (a && agentName(a.profile) === "Codex" ? "codex" : "claude");
  return { sid, source: source === "codex" || source === "agy" ? source : "claude", cwd: a ? a.cwd : v.cwd };
}
function updateChatTodo() {
  const box = $("#chat-todo"),
    id = box && S.view ? chatIdent() : null;
  if (!id) return;
  const mine = S.todos.projects.flatMap((p) =>
      p.items.filter((i) => i.chat?.sid === id.sid).map((i) => ({ p, i })),
    ),
    open = mine.filter(({ i }) => i.status === "open" && i.kind !== "goal").length,
    badge = $("#chat-todo-count");
  if (badge) {
    badge.textContent = open;
    badge.hidden = !open;
  }
  if (!S.todoPanel) return;
  // The project of this chat's items, else the deepest project that holds its folder.
  const own = mine[0]?.p.root,
    root =
      own ||
      S.todos.projects
        .map((p) => p.root)
        .filter((r) => id.cwd && (id.cwd === r || id.cwd.startsWith(r.replace(/\/$/, "") + "/")))
        .sort((a, b) => b.length - a.length)[0],
    group = (title, kind, all) => {
      const list = mine.filter(({ i }) => i.kind === kind && (all || i.status !== "done"));
      return list.length
        ? `<h3 class="todo-group">${title}</h3><ul class="todo-items">${list.map(({ p, i }) => todoItem(p, i, true)).join("")}</ul>`
        : "";
    },
    steps = mine.filter(({ i }) => stepKind(i)),
    done = steps.filter(({ i }) => i.status === "done").length,
    html =
      `<div class="todo-head"><h2>To do</h2>${steps.length ? `<small>${done} of ${steps.length} done</small>` : ""}</div>` +
      group("Questions", "question") +
      group("Steps", "step", true) +
      group("Goals", "goal", true) +
      (mine.length ? "" : '<p class="todo-none">No steps yet. Agents add them with cfind todo step.</p>') +
      (root
        ? `<form class="todo-form todo-add" data-todo-form="step" data-root="${esc(root)}" data-sid="${esc(id.sid)}" data-source="${esc(id.source)}"><input name="text" maxlength="1000" placeholder="Add step" aria-label="Add step" autocomplete="off" data-fk="step" /><button class="button" type="submit">Add</button></form>`
        : "");
  const focus = document.activeElement,
    fk = focus && box.contains(focus) ? focus.dataset.fk : null;
  if (fk && focus.type === "text" && focus.value) return;
  if (box._html === html) return;
  box._html = html;
  box.innerHTML = html;
  if (fk) $(`[data-fk="${CSS.escape(fk)}"]`, box)?.focus({ preventScroll: true });
}
document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-todo-panel]");
  if (t) {
    S.todoPanel = !S.todoPanel;
    t.setAttribute("aria-pressed", S.todoPanel);
    $("#chat-todo").hidden = !S.todoPanel;
    updateChatTodo();
    return;
  }
  const b = e.target.closest("[data-todo]");
  if (!b) return;
  if (b.dataset.todo === "chat") {
    const s = todoSession({ sid: b.dataset.sid, source: b.dataset.source });
    if (s) openSession(s);
  } else if (b.dataset.todo === "remove") {
    const root = b.dataset.root,
      id = +b.dataset.id,
      k = todoKey(root, id);
    if (S.todoRemove?.key === k) {
      clearTimeout(S.todoRemove.timer);
      S.todoRemove = null;
      void todoAct("drop", root, id);
    } else {
      clearTimeout(S.todoRemove?.timer);
      S.todoRemove = {
        key: k,
        timer: setTimeout(() => {
          S.todoRemove = null;
          redrawTodos();
        }, 3000),
      };
      redrawTodos();
    }
  }
});
document.addEventListener("change", (e) => {
  const c = e.target;
  if (c.dataset?.todo !== "toggle") return;
  void todoAct(c.checked ? "done" : "reopen", c.dataset.root, +c.dataset.id);
});
document.addEventListener("submit", (e) => {
  const f = e.target.closest?.("[data-todo-form]");
  if (!f) return;
  e.preventDefault();
  if (f.dataset.todoForm === "answer") void answerTodo(f);
  else if (f.dataset.todoForm === "step") {
    const text = f.elements.text.value.trim();
    if (!text) return;
    f.elements.text.value = "";
    void todoAct("add", f.dataset.root, 0, text, {
      kind: "step",
      chat: { source: f.dataset.source, sid: f.dataset.sid },
    });
  } else {
    const text = f.elements.text.value.trim();
    if (!text) return;
    f.elements.text.value = "";
    void todoAct("add", f.dataset.root, 0, text);
  }
});
document.addEventListener(
  "toggle",
  (e) => {
    const d = e.target;
    if (!d.matches?.("details.todo-done")) return;
    d.open ? S.todoDone.add(d.dataset.root) : S.todoDone.delete(d.dataset.root);
  },
  true,
);
function lanesOf(agents) {
  return [
    ["queued", "Queued"],
    ["running", "Running"],
    ["waiting", "Needs input"],
    ["done", "Idle"],
  ].map(([id, label]) => [
    label,
    agents.filter((a) =>
      id === "done"
        ? !["queued", "running", "waiting", "asking", "stale"].includes(a.state)
        : id === "running"
          ? ["running", "stale"].includes(a.state)
          : id === "waiting"
            ? ["waiting", "asking"].includes(a.state)
            : a.state === id,
    ),
  ]);
}
/** Chats a Mac or tmux restart closed (the lost count of the sleep event). */
function reopenBanner() {
  const n = S.sleep.lost;
  if (!n) return "";
  const label = S.sleep.on && n > 5 ? "Reopen 5 most recent" : "Reopen";
  return `<div class="reopen-banner"><span>${n} chat${n === 1 ? "" : "s"} closed when your Mac or tmux restarted.</span><button class="button light" data-reopen>${label}</button><button class="button" data-reopen-dismiss>Not now</button></div>`;
}
const LANE_EMPTY = '<div class="lane-empty" data-key="empty">No agents here</div>',
  laneEmpty = [{ key: "empty", html: LANE_EMPTY }];
const cardItems = (list) => list.map((a) => ({ key: a.id, html: agentCard(a) }));
/** Updates the cards that changed. False when the board is not on screen. */
function patchBoard() {
  const board = $(".board");
  if (!board) return false;
  const lanes = lanesOf(allAgents());
  if (board.children.length !== lanes.length) return false;
  if (($(".reopen-banner")?.outerHTML || "") !== reopenBanner()) return false;
  lanes.forEach(([, group], i) => {
    const lane = board.children[i],
      count = lane.firstElementChild.lastElementChild;
    if (count.textContent !== String(group.length))
      count.textContent = group.length;
    patch(lane, group.length ? cardItems(group) : laneEmpty, lane.firstElementChild);
  });
  return true;
}
/** The Active agents grid of the overview. False when it needs a full draw. */
function patchActive() {
  const grid = $(".agent-grid"),
    agents = allAgents().filter((a) => ACTIVE.includes(a.state));
  if (!grid || !agents.length) return false;
  const count = $(".count", grid.closest(".canvas").previousElementSibling);
  if (count.textContent !== String(agents.length))
    count.textContent = agents.length;
  patch(grid, cardItems(agents));
  return true;
}
function workspace() {
  const agents = allAgents(),
    lanes = lanesOf(agents);
  return (
    heading(
      "",
      "Agents",
      "Your active sessions and the work happening inside them.",
      `<div class="toolbar"><select data-profile aria-label="Profile">${sourceOptions()}</select><button class="button light" data-new>＋ New agent</button></div>`,
    ) +
    reopenBanner() +
    `<div class="canvas"><div class="board">${lanes
      .map(([label, group]) => {
        return `<section class="lane"><div class="lane-title"><span>${label}</span><span>${group.length}</span></div>${group.length ? group.map(agentCard).join("") : LANE_EMPTY}</section>`;
      })
      .join(
        "",
      )}</div></div><p class="usage-disclosure">Workspace agents support chat and stop controls. Observed sessions are read-only while active. A stale status means no recent event confirms the current state.</p>`
  );
}
function sessions() {
  const q = S.search.toLowerCase(),
    source = S.deepSearch ? S.sessions : scopedSessions(),
    rows = source.filter(
      (s) =>
        inScope(s.profile || s.source) &&
        (S.project === "all" || s.cwd === S.project) &&
        (!q ||
          S.deepSearch ||
          `${s.title || s.summary} ${s.cwd} ${s.model || ""}`
            .toLowerCase()
            .includes(q)),
    );
  return (
    heading("", "Sessions", "Every conversation, ready when you need it.") +
    `<form id="session-search" class="filters"><div class="searchbox"><span>⌕</span><input id="session-q" placeholder="Search conversations…" value="${esc(S.search)}" aria-label="Search conversations" autocomplete="off"></div><select data-profile aria-label="Profile">${sourceOptions()}</select><select data-project aria-label="Project"><option value="all">All projects</option>${[
      ...new Set((S.metrics?.sessions || []).map((s) => s.cwd).filter(Boolean)),
    ]
      .sort()
      .map(
        (p) =>
          `<option value="${esc(p)}" ${S.project === p ? "selected" : ""}>${esc(folder(p))}</option>`,
      )
      .join(
        "",
      )}</select><button class="button" type="submit">Search full text ↵</button>${S.deepSearch ? '<button class="button" type="button" data-clear-search>Clear</button>' : ""}<span class="muted small">${rows.length} sessions</span></form>${S.remoteErrors.length ? `<div class="warning-banner">${S.remoteErrors.map((e) => esc(e.host + ": " + e.message)).join("<br>")}</div>` : ""}${sessionsTable(rows)}`
  );
}
function modelsPanel() {
  const map = new Map(),
    cost = reportedCost();
  for (const u of scopedUsage()) {
    const key = u.model + "|" + u.profile,
      v = map.get(key) || { model: u.model, profile: u.profile, total: 0 };
    v.total += total(u.tokens, u.profile);
    map.set(key, v);
  }
  const models = [...map.values()]
      .sort((a, b) => b.total - a.total)
      .slice(0, 7),
    max = Math.max(1, ...models.map((m) => m.total));
  return `<div class="panel"><div class="panel-head"><h2 class="panel-title">Models</h2><small>Selected period</small></div><div class="model-list">${models.length ? models.map((m) => `<div class="model-row"><div class="labels"><span>${esc(m.model)} <span class="faint">· ${esc(profileLabel(m.profile))}</span></span><span>${num(m.total)}</span></div><div class="meter" style="--accent:${colors[m.profile] || colors.claude}"><span style="width:${(m.total / max) * 100}%"></span></div></div>`).join("") : empty("No usage records", "Model usage will appear after an agent response.")}</div>${cost === null ? "" : `<div class="chart-caption">Reported API value $${cost.toFixed(2)} · a list-price estimate, not your bill</div>`}</div>`;
}
function reportedCost() {
  const byId = new Map();
  for (const c of S.metrics?.costs || [])
    if (inScope(c.profile)) byId.set(c.profile + "|" + c.sessionId, c.value);
  for (const a of S.workspace.agents)
    if (inScope(a.profile) && typeof a.estimatedCostUsd === "number")
      byId.set(a.profile + "|" + a.sid, a.estimatedCostUsd);
  return byId.size ? [...byId.values()].reduce((a, b) => a + b, 0) : null;
}
function scopedUsage() {
  const start = cutoff();
  return (S.metrics?.usage || []).filter(
    (u) => inScope(u.profile) && (!start || u.day >= start),
  );
}
function projectsPanel() {
  const sessions = scopedSessions(),
    projects = new Map();
  for (const u of scopedUsage()) {
    const p = projects.get(u.cwd) || {
      tokens: 0,
      sessions: sessions.filter((s) => s.cwd === u.cwd).length,
    };
    p.tokens += total(u.tokens, u.profile);
    projects.set(u.cwd, p);
  }
  const rows = [...projects].sort((a, b) => b[1].tokens - a[1].tokens),
    shown = S.allProjects ? rows : rows.slice(0, 6);
  return `<div class="panel"><div class="panel-head"><h2 class="panel-title">Projects</h2><small>Selected period</small></div>${rows.length ? `<div class="table-wrap"><table><thead><tr><th>Project</th><th>Sessions</th><th>Tokens</th></tr></thead><tbody>${shown.map(([cwd, p]) => `<tr><td title="${esc(cwd || "")}">${esc(folder(cwd))}</td><td class="numeric">${full(p.sessions)}</td><td class="numeric">${num(p.tokens)}</td></tr>`).join("")}</tbody></table></div>${rows.length > 6 ? `<div class="table-note"><span>${shown.length} of ${rows.length} projects</span><button class="button" data-all-projects>${S.allProjects ? "Show fewer" : "Show all"}</button></div>` : ""}` : empty("No usage records", "Projects appear after an agent response.")}</div>`;
}
async function machines() {
  const main = $("#main");
  main.innerHTML =
    heading(
      "",
      "Machines",
      "Search configured machines through the existing SSH connection.",
      "",
    ) +
    '<div class="panel">' +
    empty("Checking machines", "Waiting for configured hosts to answer…") +
    "</div>";
  try {
    const d = await api("machines");
    if (S.page !== "machines") return;
    main.innerHTML =
      heading(
        "",
        "Machines",
        "Local analytics are collected here. Remote session search uses SSH.",
        "",
      ) +
      `<div class="panel"><div class="table-wrap"><table><thead><tr><th>Machine</th><th>Claude</th><th>Codex</th><th>Agy</th><th>Last used</th><th>Status</th></tr></thead><tbody>${d.machines.map((m) => `<tr><td>${esc(m.name)}</td><td>${m.claude ?? "—"}</td><td>${m.codex ?? "—"}</td><td>${m.agy ?? "—"}</td><td>${esc(m.last || "—")}</td><td>${esc(m.status)}${m.error ? "<br>" + esc(m.error) : ""}</td></tr>`).join("")}</tbody></table></div></div>`;
  } catch (e) {
    toast(e.message);
  }
}
function settings() {
  return (
    heading(
      "",
      "Connections",
      "Manage the accounts connected to this workspace.",
      `<button class="button" data-accounts-refresh>↻ Refresh status</button>`,
    ) +
    `<div class="settings-grid">${(S.metrics?.profiles || [])
      .map((p) => {
        const a = S.accounts.find((a) => a.profile === p.id);
        return `<div class="panel connection-card" style="--accent:${colors[p.id] || colors.claude}"><span class="source-logo">${p.source === "codex" ? "◎" : p.source === "agy" ? "△" : "✳"}</span><h3>${esc(p.label)}</h3><p>${esc(p.path)}</p><div class="connection-state ${a?.connected ? "" : "off"}"><i class="online-dot" style="background:${a?.connected ? "#b4dec0" : "#ac9a73"}"></i> ${a ? (a.connected ? "Connected" + (a.plan ? " · " + esc(a.plan) : "") : "Not connected") : "Checking connection…"}</div><button class="button" data-login="${esc(p.id)}">${a?.connected ? "Sign in again" : "Sign in with " + (p.source === "codex" ? "ChatGPT" : p.source === "agy" ? "Antigravity" : "Claude")} ↗</button>${a?.error ? `<p class="error">${esc(a.error)}</p>` : ""}</div>`;
      })
      .join("")}</div>${phonePanel()}${uploadsPanel()}${sleepPanel()}<div class="panel info-panel"><h3>A small service, on your machine.</h3>Collection continues when this tab is closed if the background service is installed. Metrics and workspace state are stored in <code>~/.context-find/dashboard</code>. Credentials stay in the installed tools.<p>Manage the collector with <code>cfind daemon status</code>, <code>cfind daemon start</code>, or <code>cfind daemon stop</code>. <code>cfind</code> on its own starts it.</p><p>Claude quota telemetry requires a terminal session with the collector status line. Restart existing Claude sessions after setup to load new hooks. Missing telemetry is shown as unavailable.</p></div>`
  );
}
function phonePanel() {
  const pair =
      S.pairing && S.pairing.expires > Date.now() ? S.pairing : null,
    link =
      pair?.url &&
      `cfind://pair?url=${encodeURIComponent(pair.url)}&code=${pair.code}`;
  return `<div class="panel phone-panel"><div class="phone-head"><div><h3>iPhone</h3><p>Read and reply from the cfind app on your iPhone. It reaches this Mac through Tailscale.</p></div>${pair ? "" : '<button class="button" data-pair>Pair an iPhone</button>'}</div>${
    pair
      ? `<div class="pair-box"><div class="pair-code">${esc(pair.code.slice(0, 3))} ${esc(pair.code.slice(3))}</div><p>${link ? `Copy the link, then tap <b>Paste pairing link</b> in the app. Or type the code.` : "Type this code in the app."} The code works once, until ${esc(clock(pair.expires))}.</p>${link ? `<div class="pair-link"><code>${esc(link)}</code><button class="button" data-copy-pair="${esc(link)}">Copy link</button></div>` : ""}</div>`
      : ""
  }${
    S.phones.host || pair?.url
      ? ""
      : `<p class="muted">Tailscale was not found on this Mac. Install it on this Mac and on the iPhone, sign in to the same account, then run <code>tailscale serve --bg 4319</code>.</p>`
  }${
    S.phones.devices.length
      ? `<div class="device-list">${S.phones.devices.map((d) => `<div class="device-row"><span>${esc(d.name)}</span><small>Paired ${esc(new Date(d.created).toLocaleDateString())} · Last seen ${esc(age(d.seen))}</small><button class="button" data-revoke-device="${esc(d.id)}">Revoke</button></div>`).join("")}</div>`
      : ""
  }</div>`;
}
function sleepPanel() {
  return `<div class="panel phone-panel"><div class="phone-head"><div><h3>Sleep idle chats</h3><p>Closes idle Claude chats beyond the 5 most recent to free memory. A message or Wake starts them again.</p></div><button type="button" class="switch" role="switch" data-sleep-setting aria-checked="${S.sleep.on}" aria-label="Sleep idle chats"><i></i></button></div></div>`;
}
function uploadsPanel() {
  const u = S.uploads;
  return `<div class="panel phone-panel"><div class="phone-head"><div><h3>Attached images</h3><p>Images you attach to a chat are kept for ${u?.keepDays ?? 7} days, then removed.${u ? ` ${full(u.count)} now, ${(u.bytes / 1048576).toFixed(1)} MB.` : ""}</p></div><button class="button" data-clear-uploads ${u?.count ? "" : "disabled"}>Clear now</button></div></div>`;
}
async function uploads() {
  try {
    S.uploads = await api("uploads");
    render();
  } catch (e) {
    toast(e.message);
  }
}
async function phones() {
  try {
    S.phones = await api("devices");
    render();
  } catch (e) {
    toast(e.message);
  }
}
function render() {
  if (!S.metrics || S.page === "machines") return;
  // A redraw would replace the select that an open list belongs to.
  if ($(".select-menu")) return;
  const f = document.activeElement;
  if (f && $("#main").contains(f) && ["INPUT", "TEXTAREA"].includes(f.tagName))
    return;
  S.shownCost = reportedCost();
  if (S.page === "todos" && patchTodos()) return;
  const scroll = window.scrollY,
    main = $("#main"),
    board = $(".board", main),
    left = board?.scrollLeft,
    html =
    (S.metrics.errors.length
      ? `<div class="warning-banner">Collection warning: ${S.metrics.errors.map(esc).join(" · ")}</div>`
      : "") +
    ({ overview, workspace, sessions, todos, settings }[S.page] || overview)();
  if (S.page === "workspace" && board) {
    const next = document.createElement("template");
    next.innerHTML = html;
    // Keep the scroll container connected while a trackpad gesture is active.
    board.innerHTML = $(".board", next.content).innerHTML;
    board.scrollLeft = left;
    $(".page-heading", main).replaceWith($(".page-heading", next.content));
    $(".reopen-banner", main)?.remove();
    const reopen = $(".reopen-banner", next.content);
    if (reopen) $(".page-heading", main).after(reopen);
    $(".warning-banner", main)?.remove();
    const warning = $(".warning-banner", next.content);
    if (warning) main.prepend(warning);
  } else main.innerHTML = html;
  window.scrollTo(0, scroll);
}
/** `fromHistory`: back or forward already chose the page and the chat. */
function navigate(page, fromHistory) {
  // A full-screen chat would hide the section, so it closes.
  if (S.view && S.chatFull && !fromHistory) closeDrawer();
  if (page !== "sessions") S.project = "all";
  if (!labels[page]) page = "overview";
  S.page = page;
  // pushState, not location.hash: a hash change would also send popstate, which
  // closes the chat. The step remembers a side-panel chat that stays open.
  if (location.hash !== "#" + page)
    history[fromHistory ? "replaceState" : "pushState"](
      S.view ? { chat: chatState() } : null,
      "",
      "#" + page,
    );
  $("#page-label").textContent = labels[page];
  $$(".nav-item").forEach((b) =>
    b.classList.toggle("active", b.dataset.page === page),
  );
  if (page === "machines") void machines();
  else render();
  window.scrollTo(0, 0);
  if (page === "settings") {
    void accounts();
    void phones();
    void uploads();
  }
}
async function accounts() {
  try {
    const d = await api("accounts");
    S.accounts = d.accounts;
    render();
  } catch (e) {
    toast(e.message);
  }
}
function openNew() {
  const dialog = $("#new-dialog");
  $("#new-profile").innerHTML = (S.metrics?.profiles || [])
    .map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`)
    .join("");
  if (!$("#new-cwd").value)
    $("#new-cwd").value = S.metrics?.sessions.find((s) => s.cwd)?.cwd || "";
  $("#new-error").textContent = "";
  dialog.showModal();
}
const profileSource = (profile) =>
  S.metrics?.profiles.find((p) => p.id === profile)?.source ||
  (profile === "codex" ? "codex" : "claude");
const agentName = (profile) =>
  ({ codex: "Codex", agy: "Antigravity" })[profileSource(profile)] || "Claude";
const mdCache = new Map(),
  RUNNING = ["running", "waiting", "queued"],
  md = (text, links) => {
    const key = links?.length ? text + "\u0001" + JSON.stringify(links) : text;
    let html = mdCache.get(key);
    if (html === undefined) {
      html = window.cfindMarkdown.markdown(text, links);
      // Oldest first out; a streaming message adds a new text on every change.
      if (mdCache.size >= 400) mdCache.delete(mdCache.keys().next().value);
      mdCache.set(key, html);
    }
    return html;
  },
  clock = (t) =>
    new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
function viewKey() {
  return !S.view
    ? ""
    : S.view.kind === "agent"
      ? "agent:" + S.view.id
      : "session:" + S.view.s.path;
}
// The Mac app skips banners for the chat on screen.
function tellApp() {
  window.webkit?.messageHandlers?.cfind?.postMessage(viewKey());
}
function viewAgent() {
  return S.view?.kind === "agent"
    ? S.workspace.agents.find((a) => a.id === S.view.id)
    : null;
}
/** Each chat opened or closed is a step that back and forward walk through,
 *  also with the mouse's side buttons. */
function chatState() {
  const v = S.view;
  return v.kind === "agent"
    ? { key: viewKey(), kind: "agent", id: v.id }
    : { key: viewKey(), kind: "session", path: v.s.path, host: v.s.host || "" };
}
let restoring = false;
window.addEventListener("popstate", (e) => {
  const c = e.state?.chat;
  if (c?.key === viewKey()) return;
  reopenChat(c);
});
function reopenChat(c) {
  restoring = true;
  try {
    if (c?.kind === "session")
      openSession({ path: c.path, host: c.host || undefined });
    else if (c && S.workspace.agents.some((a) => a.id === c.id))
      openView({ kind: "agent", id: c.id });
    else if (S.view) closeDrawer();
  } finally {
    restoring = false;
  }
}
// New dashboard code: reload when nothing is lost. The window is hidden or
// untouched for 20 s, and no text waits anywhere but the message box, whose
// drafts come back with the open chat. At most once a minute, in case the
// files keep changing.
let lastInput = Date.now();
for (const type of ["keydown", "pointerdown", "wheel"])
  addEventListener(type, () => (lastInput = Date.now()), { capture: true, passive: true });
setInterval(() => {
  if (
    !S.stale ||
    !(document.hidden || Date.now() - lastInput > 20000) ||
    S.heldEdit ||
    Object.values(S.images).some((l) => l.length) ||
    $$("input, textarea").some(
      (el) =>
        el.id !== "agent-prompt" &&
        !["checkbox", "radio", "range", "hidden", "file"].includes(el.type) &&
        el.getClientRects().length &&
        el.value.trim(),
    ) ||
    Date.now() - Number(sessionStorage.getItem("cfind-reloaded") || 0) < 60000
  )
    return;
  sessionStorage.setItem("cfind-reloaded", String(Date.now()));
  sessionStorage.setItem(
    "cfind-reload",
    JSON.stringify({
      chat: S.view ? chatState() : null,
      drafts: S.drafts,
      previews: { items: S.previews, from: S.previewFrom, open: S.previewOpen, hid: S.previewHid },
    }),
  );
  location.reload();
}, 2000);
/** Closing by hand is a step, so back opens the chat again. */
function leaveChat() {
  closeDrawer();
  history.pushState(null, "");
}
function closeDrawer() {
  S.view = null;
  S.chat = null;
  watchChat();
  tellApp();
  $("#drawer").hidden = true;
  drawPreview();
  // Emptied once it has slid away, unless a chat opened again.
  setTimeout(() => {
    if ($("#drawer").hidden) $("#drawer").innerHTML = "";
  }, 300);
}
function openAgent(id, owned, profile) {
  if (owned) openView({ kind: "agent", id });
  else {
    const s = S.metrics?.sessions.find(
      (s) => s.id === id && s.profile === profile,
    );
    if (s) openSession(s);
  }
}
function openSession(row) {
  // Search rows carry only the path and source; the collector knows the rest.
  const s = row.host
    ? row
    : {
        ...row,
        ...(S.metrics?.sessions.find((x) => x.path === row.path) || {}),
      };
  const a = S.workspace.agents.find(
    (a) => a.profile === s.profile && (a.history === s.path || a.sid === s.id),
  );
  if (a) openView({ kind: "agent", id: a.id });
  else openView({ kind: "session", s });
}
// The Mac app opens a chat this way when a notification is clicked.
window.cfindOpen = (kind, id) =>
  kind === "agent" ? openView({ kind: "agent", id }) : openSession({ path: id });
function openView(view) {
  S.view = view;
  S.chat = { key: viewKey(), history: [], omitted: 0, loading: true };
  S.todoPanel = false;
  if (restoring) history.replaceState({ chat: chatState() }, "");
  else if (history.state?.chat?.key !== S.chat.key)
    history.pushState({ chat: chatState() }, "");
  tellApp();
  // Each chat opens at the saved size.
  S.chatFull = localStorage.getItem("cfind-chat-size") !== "panel";
  const drawer = $("#drawer");
  drawer.hidden = false;
  drawer.classList.toggle("full", S.chatFull);
  drawer.innerHTML = `<div class="drawer-head"><div class="chat-heading"><h2 id="chat-title"></h2><small id="chat-meta"></small></div><div class="drawer-actions" id="chat-actions"></div></div><div class="reader-find" id="chat-find" hidden><input id="reader-q" placeholder="Find in conversation…" aria-label="Find in conversation" autocomplete="off"></div><div class="chat-todo" id="chat-todo" hidden></div><div class="conversation chat" id="chat-list"></div><div id="chat-pending"></div><form id="agent-form" class="composer"><div class="composer-box"><div class="slash-menu" id="slash-menu" role="listbox" aria-label="Commands" hidden></div><div class="composer-images" id="composer-images" hidden></div><textarea id="agent-prompt" rows="1" aria-label="Message"></textarea><div class="composer-tools"><button type="button" class="round-button attach" data-attach aria-label="Attach images" title="Attach images">${icon('<path d="M12 5v14M5 12h14"/>')}</button><input type="file" id="image-input" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden><button type="button" class="mode-button" data-mode hidden></button><span id="composer-buttons"></span></div></div><div class="composer-footer"><span id="composer-hint"></span></div></form>`;
  $("#agent-prompt").value = S.drafts[S.chat.key] || "";
  grow($("#agent-prompt"));
  renderAttachments();
  renderChat();
  if (!watchChat()) void loadHistory();
  void connectCodex();
}
async function connectCodex() {
  const chat = S.chat, a = viewAgent(), s = S.view?.kind === "session" ? S.view.s : null;
  const profile = a?.profile || s?.profile;
  const source = S.metrics?.profiles.find(p => p.id === profile)?.source;
  const sid = a?.sid || s?.id;
  if (source !== "codex" || !sid || s?.host || s?.parent) return;
  chat.connecting = true;
  renderChat();
  try {
    const connected = await api("agent", { action: "attach", profile, sid });
    if (S.chat !== chat) return;
    const existing = S.workspace.agents.find(x => x.id === connected.id);
    if (!existing) S.workspace.agents.unshift(connected);
    S.view = { kind: "agent", id: connected.id };
    chat.key = viewKey();
    chat.connectError = "";
    tellApp();
    watchChat();
  } catch (error) {
    if (S.chat !== chat) return;
    chat.connectError = error.message;
  } finally {
    if (S.chat === chat) { chat.connecting = false; renderChat(); }
  }
}
/** A local transcript pushes its new messages while its chat is open. Returns
 *  false for chats that load another way (remote sessions, dashboard agents). */
function watchChat() {
  S.chatStream?.close();
  S.chatStream = null;
  const chat = S.chat,
    s = S.view?.kind === "session" ? S.view.s : null;
  if (!chat || !s || s.host) return false;
  const es = new EventSource(
    "/api/chat-events?t=" +
      encodeURIComponent(T) +
      "&path=" +
      encodeURIComponent(s.path),
  );
  // The first event and each reconnect send the whole chat; later ones only the
  // new or changed messages, merged by id.
  es.addEventListener("chat", (e) => {
    const d = JSON.parse(e.data);
    chat.history = d.messages;
    chat.omitted = d.omitted;
    chat.loading = false;
    chat.error = "";
    if (S.chat === chat) renderChat();
  });
  es.addEventListener("chat-delta", (e) => {
    const d = JSON.parse(e.data),
      byId = new Map(chat.history.map((m) => [m.id, m]));
    for (const m of d.messages) byId.set(m.id, m);
    chat.history = [...byId.values()].slice(-400);
    chat.omitted = d.omitted;
    if (S.chat === chat) renderChat();
  });
  // A refused stream does not retry; the plain request shows why.
  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED && S.chatStream === es)
      void loadHistory();
  };
  S.chatStream = es;
  return true;
}
function grow(t) {
  // The auto height below lets the chat scroll for a moment; without this the
  // chat jumped up and down on every key.
  const list = $("#chat-list"),
    fromBottom = list && list.scrollHeight - list.scrollTop - list.clientHeight;
  t.style.height = "auto";
  t.style.height = Math.min(t.scrollHeight, 220) + "px";
  // Sub-pixel line heights round up; only scroll once the box reaches its limit.
  t.style.overflowY = t.scrollHeight > 220 ? "auto" : "hidden";
  if (list) list.scrollTop = list.scrollHeight - list.clientHeight - fromBottom;
}
async function loadHistory() {
  const chat = S.chat,
    a = viewAgent(),
    s = S.view?.kind === "session" ? S.view.s : null,
    path = a ? a.history : s?.path;
  try {
    if (s?.host) {
      const d = await api(
        "session?path=" +
          encodeURIComponent(s.path) +
          "&host=" +
          encodeURIComponent(s.host),
      );
      chat.lines = d.lines;
    } else if (path) {
      const d = await api("conversation?path=" + encodeURIComponent(path));
      chat.history = d.messages;
      chat.omitted = d.omitted;
    }
    chat.error = "";
  } catch (e) {
    chat.error = e.message;
  }
  chat.loading = false;
  chat.loadedAt = s?.updatedAt;
  chat.fetchedAt = Date.now();
  if (S.chat === chat) renderChat();
}
/** External sessions keep writing to their transcript; follow them while open. */
function followSession() {
  if (S.view?.kind !== "session" || S.view.s.host || !S.chat) return;
  const s = S.metrics?.sessions.find((x) => x.path === S.view.s.path);
  if (!s) return;
  // The live list drops a flag when it ends; the merge would keep the old one.
  S.view.s = { ...S.view.s, shell: undefined, ...s };
  // Each reload reads the whole transcript, so a busy session reloads at most every 3s.
  if (!S.chatStream && s.updatedAt !== S.chat.loadedAt && !S.chat.loading) {
    const chat = S.chat;
    chat.loading = true;
    setTimeout(
      () => S.chat === chat && void loadHistory(),
      Math.max(400, 3000 - (Date.now() - (chat.fetchedAt || 0))),
    );
  }
  renderChat();
}
function chatItems(a, s) {
  const items = [],
    label = profileLabel(a ? a.profile : s.profile || s.source),
    chat = S.chat;
  S.chatText = new Map();
  if (chat.omitted)
    items.push({
      key: "omitted",
      html: `<div class="chat-note">${full(chat.omitted)} earlier messages are not shown</div>`,
    });
  if (chat.lines)
    items.push({
      key: "lines",
      html: `<div class="reader-lines">${chat.lines.map(([style, line]) => `<div class="reader-line ${esc(style)}">${esc(line) || " "}</div>`).join("")}</div>`,
    });
  const history = a && !a.external
    ? chat.history.filter((m) => !m.time || m.time < a.startedAt)
    : chat.history;
  for (const m of history) items.push(messageItem("h:" + m.id, m, label));
  if (a && !a.external && history.length)
    items.push({
      key: "continued",
      html: `<div class="chat-note">Continued in the dashboard · ${esc(clock(a.startedAt))}</div>`,
    });
  for (const m of (a?.messages || []).filter(m => !a.external || m.role === "note"))
    items.push(messageItem("m:" + m.id, m, label));
  // Shown from the moment the agent starts, before its first words or tool call.
  if (a ? ["running", "queued"].includes(a.state) : s.state === "running") {
    const asked = [...(a ? a.messages : chat.history)]
      .reverse()
      .find((m) => m.role === "user" && m.time)?.time;
    items.push({
      key: "typing",
      html: `<div class="msg agent"><div class="bubble typing" aria-label="${esc(label)} is working"><i></i><i></i><i></i></div><div class="msg-meta"><span data-since="${asked || Date.now()}">Working</span></div></div>`,
    });
  }
  if (!a && s.shell && s.state === "idle")
    items.push({
      key: "shell",
      html: `<div class="chat-note">Done · a background command is still running</div>`,
    });
  (a?.queue || []).forEach((q, i) =>
    items.push({
      key: `q:${i}:${q.text.length}:${q.images?.length || 0}`,
      html: `<div class="msg user queued">${imagesHtml(q.images)}${q.text ? `<div class="bubble">${md(q.text)}</div>` : ""}<div class="msg-meta"><span>Queued</span>${RUNNING.includes(a.state) ? '<button type="button" class="link-button" data-send-now>Send now</button>' : ""}<button type="button" class="link-button" data-unqueue="${i}">Remove</button></div></div>`,
    }),
  );
  for (const p of outbox(a))
    items.push({
      key: "p:" + p.id,
      html: `<div class="msg user${p.dashed ? " queued" : ""}">${imagesHtml(p.images)}${p.text ? `<div class="bubble">${md(p.text)}</div>` : ""}<div class="msg-meta">${p.note ? `<span>${esc(p.note)}</span>` : `<span>You</span><time>${esc(clock(p.at))}</time>`}${p.sendNow ? '<button type="button" class="link-button" data-send-now>Send now</button>' : ""}</div></div>`,
    });
  items.push(...heldItems());
  if (a?.error)
    items.push({
      key: "error",
      html: `<div class="chat-note error">${esc(a.error)}</div>`,
    });
  if (chat.error)
    items.push({
      key: "load-error",
      html: `<div class="chat-note error">${esc(chat.error)}</div>`,
    });
  if (chat.loading && !items.length)
    items.push({
      key: "loading",
      html: `<div class="chat-note">Opening conversation…</div>`,
    });
  if (!chat.loading && !items.length)
    items.push({
      key: "empty",
      html: `<div class="chat-note">No messages yet</div>`,
    });
  return items;
}
/** A sent message shows at once. It goes when the chat has it: the agent's
 *  messages or queue, or the transcript for a message typed into a terminal. */
// ---- Held messages: a busy terminal chat's outbox (src/outbox.ts) ----
let heldFrame = 0;
function onHeld() {
  if (heldFrame) return;
  heldFrame = requestAnimationFrame(() => {
    heldFrame = 0;
    const open = heldOf(chatSid());
    if (S.heldEdit && !open.some((h) => h.id === S.heldEdit.id && h.state !== "sending"))
      S.heldEdit = null;
    if (S.view) renderChat();
    if (S.page === "workspace") renderAgents();
    else if (S.page !== "todos") render();
  });
}
/** The held messages of one chat, oldest first. */
const heldOf = (sid) =>
  sid
    ? S.held
        .filter((c) => c.sid === sid)
        .flatMap((c) => c.items.map((h) => ({ ...h, profile: c.profile, sid: c.sid })))
    : [];
const chatSid = () =>
  S.view?.kind === "agent" ? viewAgent()?.sid : S.view?.kind === "session" ? S.view.s.id : null;
const napChip = (s) => {
  const n = napOf(s.profile || s.source, s.id || s.sid);
  return n ? ` <span class="step-chip">${state(n.state)}</span>` : "";
};
const heldChip = (sid) => {
  const n = heldOf(sid).length;
  return n ? ` <span class="step-chip">${n} waiting</span>` : "";
};
function heldHtml(h, closed, nap) {
  const ids = `data-profile="${esc(h.profile)}" data-sid="${esc(h.sid)}" data-id="${esc(h.id)}"`,
    btn = (act, label) =>
      `<button type="button" class="link-button" data-held="${act}" ${ids}>${label}</button>`;
  if (S.heldEdit?.id === h.id)
    return `<div class="msg user queued"><div class="bubble"><textarea class="held-edit" rows="3" data-held-edit="${esc(h.id)}" ${ids} aria-label="Edit message">${esc(S.heldEdit.text)}</textarea></div><div class="msg-meta">${btn("save", "Save")}${btn("cancel", "Cancel")}</div></div>`;
  const who = agentName(h.profile),
    // Only Claude has a key that stops the reply and sends at once.
    now = profileSource(h.profile) === "claude" ? btn("send-now", "Send now") : "",
    [note, actions] =
    h.state === "sending"
      ? ["Sending…", ""]
      : nap && h.state === "held"
        ? [`Waiting until ${who} starts`, btn("edit", "Edit") + btn("unsend", "Unsend")]
        : closed
        ? ["Not sent: the chat closed", btn("copy", "Copy") + btn("unsend", "Unsend")]
        : h.state === "unsure"
          ? ["May have been sent. Check the terminal", btn("send-now", "Send again") + btn("unsend", "Unsend")]
          : [
              `Waiting until ${who} finishes`,
              btn("edit", "Edit") + btn("unsend", "Unsend") + now,
            ];
  return `<div class="msg user queued">${imagesHtml(h.images)}${h.text ? `<div class="bubble">${md(h.text)}</div>` : ""}<div class="msg-meta"><span>${note}</span>${actions}</div>${h.error ? `<div class="held-error">${esc(h.error)}</div>` : ""}</div>`;
}
function heldItems() {
  const sid = chatSid(),
    ms = (S.metrics?.sessions || []).find((x) => (x.id || x.sid) === sid),
    nap = ["asleep", "waking"].includes(napOf(ms?.profile, sid)?.state),
    closed = !!ms && !inTmux(ms) && !nap;
  return heldOf(sid).map((h) => ({
    key: "h:" + h.id,
    html: heldHtml(h, closed, nap),
  }));
}
async function heldAct(b) {
  const body = { profile: b.dataset.profile, sid: b.dataset.sid, id: b.dataset.id },
    h = heldOf(body.sid).find((x) => x.id === body.id);
  if (!h) return;
  const act = b.dataset.held;
  if (act === "copy") {
    await navigator.clipboard.writeText(h.text);
    b.textContent = "Copied";
    return;
  }
  if (act === "edit") {
    S.heldEdit = { id: h.id, text: h.text };
    renderChat();
    const t = $("[data-held-edit]");
    t?.focus();
    t?.setSelectionRange(t.value.length, t.value.length);
    return;
  }
  if (act === "cancel") {
    S.heldEdit = null;
    return renderChat();
  }
  b.disabled = true;
  try {
    if (act === "save") {
      const prompt = $("[data-held-edit]").value.trim();
      if (!prompt) return void (b.disabled = false);
      await api("agent", { action: "outbox-edit", ...body, prompt });
      S.heldEdit = null;
      for (const c of S.held) for (const i of c.items) if (i.id === h.id) i.text = prompt;
    } else if (act === "unsend") {
      await api("agent", { action: "outbox-unsend", ...body });
      for (const c of S.held) c.items = c.items.filter((i) => i.id !== h.id);
    } else await api("agent", { action: "outbox-send-now", ...body });
  } catch (e) {
    toast(e.message);
  }
  renderChat();
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-held]");
  if (b) void heldAct(b);
});
// Enter saves an edit and Esc cancels it. The window sees the key first, so Esc
// does not also close the chat.
window.addEventListener(
  "keydown",
  (e) => {
    const t = e.target;
    if (!t.matches?.("[data-held-edit]") || e.isComposing) return;
    if (e.key === "Escape") {
      e.stopPropagation();
      e.preventDefault();
      S.heldEdit = null;
      renderChat();
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.stopPropagation();
      e.preventDefault();
      $(`[data-held="save"]`)?.click();
    }
  },
  true,
);
function outbox(a) {
  const list = S.outbox[S.chat.key];
  if (!list?.length) return [];
  const seen = a
      ? [...a.messages, ...a.queue.map((q) => ({ role: "user", text: q.text }))]
      : S.chat.history,
    flat = (t) => (t || "").replace(/\s+/g, " ").trim();
  return (S.outbox[S.chat.key] = list.filter((p) => {
    // A ! command shows as its command, in a Shell row or <bash-input>. The
    // row's title is cut at 300 characters; its input has the whole command.
    // A /command typed into a terminal is logged as a note: "/effort: Set effort…".
    const want = flat(p.text.replace(/^!/, ""));
    return (
      Date.now() - p.at < 30 * 60 * 1000 &&
      !seen.some(
        (m) =>
          (m.role === "user" ||
            m.role === "tool" ||
            (m.role === "note" && want.startsWith("/"))) &&
          !(m.time < p.at - 5000) &&
          [m.text, m.tool?.input].some((t) => flat(t).includes(want)),
      )
    );
  }));
}
// Markdown is most of a render's cost. Live updates replace a changed message
// with a new object, so an unchanged one keeps its HTML.
const rendered = new WeakMap();
function messageItem(key, m, label) {
  if (m.role !== "tool" && m.role !== "note") S.chatText.set(key, m.text);
  const hit = rendered.get(m);
  if (hit?.key === key && hit.label === label) return hit.item;
  const item = messageHtml(key, m, label);
  rendered.set(m, { key, label, item });
  return item;
}
function messageHtml(key, m, label) {
  if (m.role === "tool") return { key, html: toolHtml(m) };
  if (m.role === "note")
    return { key, html: `<div class="chat-note">${esc(m.text)}</div>` };
  const user = m.role === "user";
  return {
    key,
    html: `<div class="msg ${user ? "user" : "agent"}">${imagesHtml(m.images)}${m.text ? `<div class="bubble">${md(m.text, m.links)}</div>` : ""}<div class="msg-meta"><span>${user ? "You" : esc(label)}</span>${m.time ? `<time>${esc(clock(m.time))}</time>` : ""}${m.text ? '<button type="button" class="link-button" data-copy-msg>Copy</button>' : ""}</div></div>`,
  };
}
// Transcripts carry images as data URLs, dashboard messages as upload ids. Both
// patterns allow only characters that are safe inside an attribute.
const IMAGE_URL = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/,
  UPLOAD_ID = /^[0-9a-f]{32}\.(png|jpg|gif|webp)$/;
function imagesHtml(list) {
  const urls = (list || [])
    .map((v) =>
      IMAGE_URL.test(v)
        ? v
        : UPLOAD_ID.test(v)
          ? `/api/upload?t=${encodeURIComponent(T)}&id=${v}`
          : "",
    )
    .filter(Boolean);
  return urls.length
    ? `<div class="msg-images">${urls.map((u) => `<img src="${u}" alt="Attached image" loading="lazy" data-view-image>`).join("")}</div>`
    : "";
}
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
async function attach(files) {
  const list = (S.images[S.chat.key] ||= []);
  for (const f of files) {
    if (!IMAGE_TYPES.includes(f.type)) {
      toast("Only PNG, JPEG, GIF and WebP images are supported");
      continue;
    }
    if (list.length >= 4) {
      toast("Attach up to 4 images");
      break;
    }
    if (f.size > 10 * 1024 * 1024) {
      toast("Images must be 10 MB or smaller");
      continue;
    }
    const item = { url: URL.createObjectURL(f) };
    list.push(item);
    renderAttachments();
    try {
      const r = await fetch("/api/upload?t=" + encodeURIComponent(T), {
          method: "POST",
          headers: { "content-type": f.type },
          body: f,
        }),
        data = await r.json();
      if (!r.ok || data.error)
        throw new Error(data.error || `Upload failed (${r.status})`);
      item.id = data.id;
    } catch (e) {
      if (list.includes(item)) list.splice(list.indexOf(item), 1);
      URL.revokeObjectURL(item.url);
      toast(e.message);
    }
    renderAttachments();
  }
}
function renderAttachments() {
  const box = $("#composer-images");
  if (!box || !S.chat) return;
  const list = S.images[S.chat.key] || [];
  box.hidden = !list.length;
  if ($("#composer-hint")) shellMode();
  box.innerHTML = list
    .map(
      (im, i) =>
        `<div class="attachment${im.id ? "" : " uploading"}"><img src="${esc(im.url)}" alt="Image to send"><button type="button" class="attachment-remove" data-remove-image="${i}" aria-label="Remove image">×</button></div>`,
    )
    .join("");
}
function codeBlock(label, text) {
  return `<div class="md-code"><div class="md-code-head"><span>${esc(label)}</span><button type="button" class="md-copy" data-copy-code>Copy</button></div><pre><code>${esc(text)}</code></pre></div>`;
}
function toolHtml(m) {
  const t = m.tool || { name: "Tool", input: m.text },
    status = t.output === undefined ? "" : t.error ? "Failed" : "Done";
  return `<details class="tool-call ${t.error ? "failed" : ""}"><summary>${icon('<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m7.5 10 2.5 2-2.5 2m5 0h4"/>')}<span class="tool-name">${esc(t.name)}</span><span class="tool-arg">${esc(m.text)}</span>${status ? `<span class="tool-state">${status}</span>` : ""}${imagesHtml(m.images)}</summary><div class="tool-body">${codeBlock("Input", t.input)}${t.output !== undefined ? codeBlock(t.error ? "Error" : "Output", t.output || "(no output)") : ""}</div></details>`;
}
/** `head`: a first child that is not an item. */
function patch(list, items, head = null) {
  const old = new Map(
    [...list.children].filter((el) => el !== head).map((el) => [el.dataset.key, el]),
  );
  let prev = head;
  for (const it of items) {
    let el = old.get(it.key);
    old.delete(it.key);
    if (!el || el._html !== it.html) {
      const t = document.createElement("template");
      t.innerHTML = it.html.trim();
      const next = t.content.firstElementChild;
      next.dataset.key = it.key;
      next._html = it.html;
      if (el) {
        if (el.open) next.open = true;
        const f = el.contains(document.activeElement) ? document.activeElement : null;
        el.replaceWith(next);
        // A card keeps keyboard focus when a change redraws it.
        const own = f?.dataset.agent
          ? `[data-agent="${CSS.escape(f.dataset.agent)}"]`
          : f?.dataset.child
            ? `[data-child="${CSS.escape(f.dataset.child)}"]`
            : f?.tagName === "SUMMARY"
              ? "summary"
              : "";
        if (own) $(own, next)?.focus({ preventScroll: true });
      }
      el = next;
    }
    const want = prev ? prev.nextElementSibling : list.firstElementChild;
    if (want !== el) list.insertBefore(el, want);
    prev = el;
  }
  for (const el of old.values()) el.remove();
}
function questionsOf(p) {
  const params = p.params || {};
  if (p.method === "item/tool/requestUserInput")
    return (params.questions || []).map((q) => ({
      key: q.id,
      header: q.header,
      question: q.question,
      options: q.options || [],
      other: q.isOther || !q.options?.length,
      secret: q.isSecret,
    }));
  if (params.tool_name === "AskUserQuestion")
    return (params.input?.questions || []).map((q) => ({
      key: q.question,
      header: q.header,
      question: q.question,
      options: q.options || [],
      multi: !!q.multiSelect,
      // A terminal menu takes picks only; typing goes through the terminal view.
      other: !p.menu,
    }));
  return null;
}
function pendingHtml(a) {
  const p = a.pending,
    params = p.params || {},
    label = agentName(a.profile),
    questions = questionsOf(p);
  if (questions)
    return `<div class="ask-card" data-pending="${esc(p.id)}"><div class="ask-title">${icon('<circle cx="12" cy="12" r="9"/><path d="M9.5 9.3a2.6 2.6 0 0 1 5 .9c0 1.7-2.5 2.3-2.5 3.8M12 17h.01"/>')}<span>${esc(label)} is asking</span></div>${questions
      .map(
        (q, qi) =>
          `<div class="ask-question" data-question="${qi}" data-key="${esc(q.key)}" ${q.multi ? "data-multi" : ""}>${q.header ? `<div class="ask-header">${esc(q.header)}</div>` : ""}<p>${esc(q.question)}</p><div class="ask-options">${q.options.map((o) => `<button type="button" class="ask-option" data-option aria-pressed="false" data-label="${esc(o.label)}"><b>${esc(o.label)}</b>${o.description && o.description !== o.label ? `<small>${esc(o.description)}</small>` : ""}</button>`).join("")}</div>${q.other ? `<input class="ask-other" data-other ${q.secret ? 'type="password"' : ""} placeholder="${q.options.length ? "Or type your own answer" : "Type your answer"}" autocomplete="off">` : ""}</div>`,
      )
      .join(
        "",
      )}<div class="ask-actions"><button type="button" class="button" data-respond="deny">Skip</button><button type="button" class="button light" data-respond="answer" disabled>Send answer</button></div></div>`;
  const claude = p.method === "can_use_tool",
    input = params.input || {},
    tool = claude ? params.display_name || params.tool_name : "",
    change = a.messages.find((m) => m.id === params.itemId)?.tool,
    preview = claude
      ? input.command
        ? codeBlock("Command", input.command)
        : input.file_path
          ? codeBlock(
              input.file_path,
              input.content ??
                [
                  input.old_string && "- " + input.old_string,
                  input.new_string && "+ " + input.new_string,
                ]
                  .filter(Boolean)
                  .join("\n") ??
                "",
            )
          : codeBlock("Input", JSON.stringify(input, null, 2))
      : params.command
        ? codeBlock(
            params.cwd ? "Command · " + folder(params.cwd) : "Command",
            params.command,
          )
        : change
          ? codeBlock("Changes", change.input)
          : codeBlock(
              "Request",
              JSON.stringify(
                params.permissions || params.requestedSchema || params,
                null,
                2,
              ),
            ),
    always = claude
      ? (params.permission_suggestions || []).some(
          (s) => s.destination === "session",
        ) &&
        ((params.permission_suggestions || []).some(
          (s) => s.mode === "acceptEdits",
        )
          ? "Allow edits this session"
          : "Allow this session")
      : [
          "item/commandExecution/requestApproval",
          "item/fileChange/requestApproval",
        ].includes(p.method) && "Allow this session",
    title = claude
      ? `Allow ${tool}?`
      : p.method === "item/fileChange/requestApproval"
        ? "Allow these file changes?"
        : p.method === "item/commandExecution/requestApproval"
          ? "Allow this command?"
          : p.method === "mcpServer/elicitation/request"
            ? esc(params.message || "A tool needs your input")
            : "Allow this request?";
  return `<div class="ask-card permission" data-pending="${esc(p.id)}"><div class="ask-title">${icon('<path d="M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6l-7-3Z"/>')}<span>${claude ? esc(title) : title}</span></div>${params.description || params.reason ? `<p class="ask-reason">${esc(params.description || params.reason)}</p>` : ""}${preview}<div class="ask-actions"><button type="button" class="button" data-respond="deny">Decline</button>${always ? `<button type="button" class="button" data-respond="always">${esc(always)}</button>` : ""}<button type="button" class="button light" data-respond="allow">Allow once</button></div>${claude ? `<p class="ask-hint">Or write a reply below to decline and tell ${esc(label)} what to do instead.</p>` : ""}</div>`;
}
function readyAnswers() {
  const card = $(".ask-card[data-pending]");
  if (!card) return null;
  const answers = {};
  for (const q of $$(".ask-question", card)) {
    const picked = $$(".ask-option.selected", q).map((o) => o.dataset.label),
      other = $("[data-other]", q)?.value.trim();
    if (other) picked.push(other);
    if (!picked.length) return null;
    answers[q.dataset.key] = picked;
  }
  return answers;
}
function composerState(a, s) {
  const label = a ? agentName(a.profile) : profileLabel(s.profile || s.source);
  if (S.chat?.connecting || S.chat?.connectError)
    return { enabled: false, placeholder: S.chat.connecting ? "Connecting to Codex…" : "Codex connection unavailable", hint: S.chat.connectError || "Connecting to this session's controls" };
  if (a) {
    const decline =
      a.pending?.method === "can_use_tool" &&
      a.pending.params?.tool_name !== "AskUserQuestion";
    return {
      enabled: true,
      placeholder: decline
        ? `Decline and tell ${label} what to do instead…`
        : a.state === "running"
          ? "Queue a follow-up…"
          : `Message ${label}…`,
      hint:
        a.state === "running"
          ? "Messages wait in the queue until the current reply ends."
          : `${folder(a.cwd)} · Enter to send, Shift Enter for a new line`,
      stop: RUNNING.includes(a.state),
    };
  }
  if (opening(s))
    return {
      enabled: false,
      placeholder: "Starting in a terminal…",
      hint: "Answer any question in the terminal view above",
    };
  const idle = s.state === "idle",
    local = !s.host && !s.parent;
  // The server checks who has the file open: the Codex helper, another window, or nobody.
  if (local && s.source === "codex" && s.profile)
    return ["running", "waiting"].includes(s.state)
      ? {
          enabled: true,
          placeholder: `Queue a message for ${label}…`,
          hint: "Runs after the current reply · Enter to send",
        }
      : {
          enabled: true,
          placeholder: "Continue this conversation…",
          hint: `Sends to ${label} if it is open, or starts it in tmux · Enter to send`,
        };
  if (local && s.open && s.tmux && (idle || s.state === "running"))
    return {
      enabled: true,
      live: true,
      stop: s.state === "running",
      placeholder: idle
        ? `Message ${label} in its terminal…`
        : `Message ${label} while it works…`,
      hint: idle
        ? "Types into its tmux pane · Enter to send"
        : s.source === "agy"
          ? "Sent when Antigravity finishes · Enter to send"
          : "Claude reads this before it finishes · Enter to send",
    };
  const reason = s.host
    ? "Remote sessions are read-only here. Resume them from the terminal."
    : s.parent
      ? "Subagent transcripts are read-only."
      : s.open && s.tmux
        ? s.state === "waiting"
          ? menuOf(s)
            ? "Pick an answer above. To type one, open the terminal view."
            : "Answer in the terminal view above, with its buttons or your keyboard."
          : "Its state is unclear. Open the terminal view to see it."
        : s.open && idle
          ? "Open in a terminal outside tmux. Reply there, or take over to continue here."
          : s.open || ["running", "waiting", "stale"].includes(s.state)
            ? "Open in another window. Reply there, or quit it there (/exit) to continue here."
            : !s.profile
              ? "Open this session from the Sessions list to continue it."
              : "";
  return reason
    ? {
        enabled: false,
        placeholder: "Read only",
        hint: reason,
        takeover: local && s.open && !s.tmux && idle,
      }
    : {
        enabled: true,
        placeholder: "Continue this conversation…",
        hint: napOf(s.profile, s.id)
          ? "Wakes this chat, then sends · Enter to send"
          : `Starts it in tmux in ${folder(s.cwd)} · Enter to send`,
      };
}
function renderChat() {
  if (!S.view || !S.chat) return;
  const a = viewAgent(),
    s = S.view.kind === "session" ? S.view.s : null;
  if (S.view.kind === "agent" && !a) return closeDrawer();
  const drawer = $("#drawer"),
    list = $("#chat-list"),
    state0 = shownState(a || { ...s, state: s.state || "idle" }),
    nap = s ? napOf(s.profile, s.id) : undefined,
    label = profileLabel(a ? a.profile : s.profile || s.source);
  $("#chat-title").textContent =
    (a ? a.title : s.title || s.summary) || "Conversation";
  $("#chat-meta").innerHTML =
    `<i class="state-dot ${esc(state0)}"></i> ${esc(state(state0))} · ${esc(label)} · ${esc(folder(a ? a.cwd : s.cwd))}${a?.model ? " · " + esc(a.model) : ""}${nap?.error ? ` · <span class="nap-error">${esc(nap.error)}</span>` : ""}`;
  const c = composerState(a, s),
    confirm = S.confirmTakeover === S.chat.key,
    term = !!s && termOpen(s),
    menu = !term && menuOf(s);
  followPreview(a);
  const actions =`<button class="icon-button todo-tool" data-todo-panel aria-pressed="${!!S.todoPanel}" aria-label="To do" title="To do">${icon('<rect x="4" y="4" width="16" height="16" rx="4"/><path d="m8.5 12 2.5 2.5 4.5-5"/>')}<span class="todo-count" id="chat-todo-count" hidden>0</span></button><button class="icon-button" data-find aria-label="Find in conversation" title="Find">${icon('<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>')}</button>${s && (inTmux(s) || waking(s)) ? `<button class="icon-button" data-term aria-pressed="${term}" aria-label="Terminal view" title="Terminal view">${icon('<rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="m7.5 9.5 2.5 2.5-2.5 2.5M12.5 14.5h4"/>')}</button>` : ""}${a && a.sid && !a.external && agentName(a.profile) === "Claude" && !RUNNING.includes(a.state) ? '<button class="button" data-open-terminal title="Continue this chat in a tmux window. Its terminal shows here.">Open in terminal</button>' : ""}${a && !RUNNING.includes(a.state) ? '<button class="button" data-dismiss>Remove card</button>' : ""}${nap?.state === "asleep" ? `<button class="button" data-wake>Wake</button>` : ""}${c.takeover ? `<button class="button${confirm ? " light" : ""}" data-takeover>${confirm ? "Stop it in the terminal?" : "Take over"}</button>` : ""}${S.previews[S.chat.key] ? `<button class="icon-button preview-tool" data-preview-toggle aria-pressed="${!!S.previewOpen[S.chat.key]}" aria-label="Preview" title="Preview">${icon('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M14 4v16"/>')}${S.previewNew[S.chat.key] ? '<i class="preview-dot"></i>' : ""}</button>` : ""}<button class="icon-button" data-chat-size aria-label="${S.chatFull ? "Show as side panel" : "Show full screen"}" title="${S.chatFull ? "Side panel" : "Full screen"}">${icon(S.chatFull ? '<path d="M4 14h6v6m10-10h-6V4m0 6 7-7M3 21l7-7"/>' : '<path d="M14 4h6v6M10 20H4v-6m16-10-7 7M4 20l7-7"/>')}</button><button class="icon-button" data-close-drawer aria-label="Close conversation">×</button>`;
  if ($("#chat-actions")._html !== actions) {
    $("#chat-actions").innerHTML = actions;
    $("#chat-actions")._html = actions;
  }
  const near =
      list.scrollHeight - list.scrollTop - list.clientHeight < 120 ||
      !list.children.length,
    items = chatItems(a, s);
  S.chatAgent = a;
  updateChatTodo();
  drawPreview();
  patch(list, items);
  tickWorking();
  markFind();
  if (near && !$("#reader-q").value) list.scrollTop = list.scrollHeight;
  const pending = $("#chat-pending"),
    pendingKey = a?.pending
      ? String(a.pending.id)
      : menu
        ? "menu:" + menu.id
        : term
          ? "term"
          : "";
  if (pending.dataset.key !== pendingKey) {
    pending.dataset.key = pendingKey;
    pending.innerHTML = a?.pending
      ? pendingHtml(a)
      : menu
        ? pendingHtml({
            profile: s.profile,
            pending: {
              id: pendingKey,
              menu: true,
              params: { tool_name: "AskUserQuestion", input: { questions: menu.questions } },
            },
          })
        : term
          ? termHtml()
          : "";
    if (term) pollTerm();
  }
  const t = $("#agent-prompt");
  t.disabled = !c.enabled;
  t.placeholder = c.placeholder;
  const hint = $("#composer-hint"),
    mode = $("[data-mode]"),
    auto = a?.permissionMode === "auto";
  hint.dataset.hint = c.hint;
  hint.dataset.shell = !c.enabled
    ? ""
    : a
      ? `Runs in ${folder(a.cwd)} · ${agentName(a.profile)} sees the output with your next message`
      : c.live
        ? "Its terminal runs this as a command"
        : "";
  shellMode();
  mode.hidden = !a || !c.enabled;
  mode.textContent = auto ? "Auto" : "Ask first";
  mode.classList.toggle("on", auto);
  mode.title = `${auto ? "Runs commands without asking" : "Asks before each command"} · Shift+Tab to switch`;
  $("[data-attach]").hidden = !c.enabled;
  const buttons = `${c.stop ? `<button type="button" class="round-button stop" data-cancel aria-label="Stop" title="Stop">${icon('<rect x="7" y="7" width="10" height="10" rx="2"/>')}</button>` : ""}${c.enabled ? `<button type="submit" class="round-button send" aria-label="Send" title="Send">${icon('<path d="M12 19V5m-6 6 6-6 6 6"/>')}</button>` : ""}`;
  if ($("#composer-buttons")._html !== buttons) {
    $("#composer-buttons").innerHTML = buttons;
    $("#composer-buttons")._html = buttons;
  }
  drawer.classList.toggle("read-only", !c.enabled);
}
/** A message that starts with ! runs as a command in the agent's folder. */
function shellMode() {
  const hint = $("#composer-hint"),
    t = $("#agent-prompt"),
    on = !!hint.dataset.shell && t.value.startsWith("!");
  $("#agent-form").classList.toggle("bang-mode", on);
  $("#agent-form").classList.toggle(
    "no-text",
    !t.value.trim() && !S.images[S.chat.key]?.length,
  );
  hint.textContent = on ? hint.dataset.shell : hint.dataset.hint;
}
/** Seconds since the agent was asked, as its terminal counts them. */
function tickWorking() {
  for (const el of document.querySelectorAll("[data-since]")) {
    const s = Math.max(0, Math.round((Date.now() - el.dataset.since) / 1000));
    el.textContent =
      "Working · " +
      (s < 60
        ? s + "s"
        : s < 3600
          ? `${Math.floor(s / 60)}m ${s % 60}s`
          : `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`);
  }
}
setInterval(tickWorking, 1000);
/** Shift+Tab, as in the terminal: switches between Auto and Ask first. */
function switchMode() {
  const a = viewAgent();
  if (a) {
    api("agent", {
      action: "mode",
      id: a.id,
      mode: a.permissionMode === "auto" ? "manual" : "auto",
    }).catch((e) => toast(e.message));
    return true;
  }
  if (S.view?.kind === "session" && composerState(null, S.view.s).live) {
    sendTermKey("BTab");
    toast("Switched mode in its terminal");
    return true;
  }
  return false;
}
const inTmux = (s) => !s.host && !s.parent && s.open && s.tmux;
/** One single-choice question (AskUserQuestion) waiting in a tmux chat's
 *  terminal. It shows as an answer card; a pick presses its number there. */
function menuOf(s) {
  const q = s && inTmux(s) && s.state === "waiting" ? s.choices?.questions : null;
  return q?.length === 1 && !q[0].multiSelect && q[0].options.length && q[0].options.length <= 9
    ? s.choices
    : null;
}
/** With an answer card, the terminal view shows only when opened by hand. */
function termOpen(s) {
  const t = S.term;
  return menuOf(s)
    ? t?.key === S.chat.key && t.state === s.state && t.show
    : termShown(s);
}
/** A tmux session shows its pane while a terminal menu waits, or when asked.
 *  Hiding it lasts until the session's state changes. */
function termShown(s) {
  const t = S.term;
  if (!inTmux(s)) return (opening(s) || waking(s)) && (t?.key !== S.chat.key || t.show);
  return t?.key === S.chat.key && t.state === s.state
    ? t.show
    : s.state === "waiting";
}
/** A chat that starts again shows its pane: Claude can stop at a startup
 *  question, such as a new MCP server, before it records the session. */
const waking = (s) => !inTmux(s) && napOf(s.profile, s.id)?.state === "waking";
/** A chat just moved to tmux shows its pane before Claude records the session;
 *  Claude waits for a folder trust answer before it does. */
function opening(s) {
  const o = S.opening;
  if (o?.path !== s.path) return false;
  if (inTmux(s) || Date.now() > o.until) {
    S.opening = null;
    // Keep the pane on screen once the session is live.
    if (S.term?.key === S.chat.key) S.term.state = s.state;
  }
  return !!S.opening;
}
/** Moves a Claude agent into a tmux window; the chat follows it there. */
async function openTerminal() {
  const a = viewAgent();
  if (!a) return;
  const t = await api("agent", { action: "terminal", id: a.id }),
    s = S.metrics?.sessions.find(
      (x) => x.profile === t.profile && x.id === t.sid,
    );
  S.workspace.agents = S.workspace.agents.filter((x) => x.id !== a.id);
  if (!s) {
    closeDrawer();
    return toast("Opened in tmux");
  }
  S.opening = { path: s.path, until: Date.now() + 2 * 60 * 1000 };
  openSession(s);
  S.term = { key: S.chat.key, state: S.view.s.state, show: true };
  renderChat();
}
function termHtml() {
  const keys = [
    ["Up", "↑"],
    ["Down", "↓"],
    ["Left", "←"],
    ["Right", "→"],
    ["Tab", "Tab"],
    ["Escape", "Esc"],
  ];
  return `<div class="term-card" tabindex="0" aria-label="Terminal view. Keys you press here go to the terminal."><div class="term-head"><span>Terminal</span><small id="term-status">Click here to use your keyboard</small><button type="button" class="button" data-term-zoom aria-pressed="false" title="Fill its tmux window with this pane, as prefix z does" hidden>Zoom</button><button type="button" class="icon-button" data-term aria-label="Hide terminal view">×</button></div><pre class="term-screen" id="term-screen"></pre><div class="term-keys">${keys.map(([k, label]) => `<button type="button" class="button" data-term-key="${k}">${label}</button>`).join("")}<button type="button" class="button light" data-term-key="Enter">Enter</button></div></div>`;
}
/** Reads the pane every second while the card is on screen. Only the newest
 *  call goes on, so a key press does not start a second loop. */
async function pollTerm() {
  clearTimeout(S.termTimer);
  const run = (S.termRun = (S.termRun || 0) + 1),
    s = S.view?.kind === "session" ? S.view.s : null,
    screen = $("#term-screen"),
    z = S.termZoom;
  // A zoom started here ends with the terminal view.
  if (z && (!screen || z.profile !== s?.profile || z.sid !== s?.id)) {
    S.termZoom = null;
    api("agent", { action: "live-zoom", ...z, on: false }).catch(() => {});
  }
  if (!s || !screen) return;
  try {
    const d = await api(
      `live-screen?profile=${encodeURIComponent(s.profile)}&sid=${encodeURIComponent(s.id)}`,
    );
    if (run !== S.termRun || !screen.isConnected) return;
    $("#term-status").textContent = "Click here to use your keyboard";
    const zoom = $("[data-term-zoom]");
    // A short pane shows a cut menu; only a split window can zoom.
    zoom.hidden = !d.split;
    zoom.textContent = d.zoomed ? "Unzoom" : "Zoom";
    zoom.setAttribute("aria-pressed", String(!!d.zoomed));
    if (screen.textContent !== d.screen) {
      // Text, never HTML: the pane shows whatever the session printed.
      screen.textContent = d.screen;
      screen.scrollTop = screen.scrollHeight;
    }
  } catch (error) {
    if (run !== S.termRun || !screen.isConnected) return;
    $("#term-status").textContent = error.message;
  }
  S.termTimer = setTimeout(pollTerm, document.hidden ? 5000 : 1000);
}
async function zoomTerm(on) {
  const s = S.view?.s;
  if (!s) return;
  try {
    await api("agent", { action: "live-zoom", profile: s.profile, sid: s.id, on });
    S.termZoom = on ? { profile: s.profile, sid: s.id } : null;
    // Claude redraws at the new size.
    setTimeout(pollTerm, 300);
  } catch (error) {
    toast(error.message);
  }
}
// Keys go one request at a time, so fast typing arrives in order; letters typed
// while one is on its way go together.
const termQueue = [];
let termSending = false;
function sendTermKey(key) {
  queueTerm({ key });
}
function queueTerm(item) {
  const last = termQueue.at(-1);
  if (item.text && last?.text) last.text += item.text;
  else termQueue.push(item);
  if (!termSending) void drainTerm();
}
async function drainTerm() {
  const s = S.view?.s;
  if (!s) return void (termQueue.length = 0);
  termSending = true;
  try {
    while (termQueue.length)
      await api("agent", {
        action: "live-key",
        profile: s.profile,
        sid: s.id,
        ...termQueue.shift(),
      });
  } catch (error) {
    termQueue.length = 0;
    toast(error.message);
  } finally {
    termSending = false;
    setTimeout(pollTerm, 120);
  }
}
const TERM_KEYS = {
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Enter: "Enter",
  Escape: "Escape",
  Tab: "Tab",
  " ": "Space",
  Backspace: "BSpace",
  Delete: "DC",
  Home: "Home",
  End: "End",
};
/** Keys pressed while the card has focus go to the terminal. */
function termKeyDown(e) {
  if (!e.target.closest?.(".term-card") || e.metaKey || e.ctrlKey || e.altKey)
    return false;
  const key = e.key === "Tab" && e.shiftKey ? "BTab" : TERM_KEYS[e.key];
  // Any other single character, such as A, 0 or #, is typed as text.
  if (!key && [...e.key].length !== 1) return false;
  e.preventDefault();
  queueTerm(key ? { key } : { text: e.key });
  return true;
}
function markFind() {
  const q = $("#reader-q")?.value.trim().toLowerCase();
  let first = null;
  for (const el of $("#chat-list")?.children || []) {
    const hit = !!q && el.textContent.toLowerCase().includes(q);
    el.classList.toggle("hit", hit);
    if (hit && !first) first = el;
  }
  return first;
}
async function sendFromComposer() {
  const t = $("#agent-prompt"),
    prompt = t.value.trim(),
    key = S.chat.key,
    list = S.images[key] || [],
    images = list.map((im) => im.id);
  if ((!prompt && !list.length) || t.disabled) return;
  if (!images.every(Boolean)) return toast("Wait for the images to upload");
  const a = viewAgent(),
    decline =
      !prompt.startsWith("!") &&
      a?.pending?.method === "can_use_tool" &&
      a.pending.params?.tool_name !== "AskUserQuestion";
  if (decline && images.length)
    return toast("Answer the request first, then send images");
  t.value = "";
  grow(t);
  shellMode();
  delete S.drafts[key];
  delete S.images[key];
  renderAttachments();
  // Shown before the server answers. Dashed when it waits: in a busy agent's
  // queue, or in a terminal until Claude reads it.
  const live = !a && composerState(null, S.view.s).live,
    sent = {
      id: Math.random().toString(36).slice(2),
      text: prompt,
      images,
      at: Date.now(),
      dashed:
        live ||
        (!!a && !decline && !prompt.startsWith("!") && RUNNING.includes(a.state)),
    };
  sent.note = sent.dashed ? (live ? "Sending…" : "Queued") : "";
  (S.outbox[key] ||= []).push(sent);
  const drop = () =>
    (S.outbox[key] = (S.outbox[key] || []).filter((p) => p !== sent));
  renderChat();
  $("#chat-list").scrollTop = $("#chat-list").scrollHeight;
  try {
    if (a) {
      if (decline)
        await api("agent", {
          action: "respond",
          id: a.id,
          answer: { allow: false, message: prompt },
        });
      else await api("agent", { action: "send", id: a.id, prompt, images });
    } else if (composerState(null, S.view.s).live) {
      const s = S.view.s,
        { queued } = await api("agent", {
          action: "live-send",
          profile: s.profile,
          sid: s.id,
          prompt,
          images,
        });
      if (queued) {
        // The daemon holds it; its outbox event draws the bubble.
        drop();
        renderChat();
      } else if (prompt.startsWith("/")) {
        // A /command runs at once, and a panel such as /usage is never
        // written to the transcript: show the pane instead of a bubble.
        drop();
        S.term = { key, state: s.state, show: true };
      } else {
        sent.note = "Sent to its terminal, not read yet";
        // Ctrl+X Ctrl+S is Claude's; Codex has no such key.
        sent.sendNow = s.source === "claude";
      }
      renderChat();
    } else {
      const s = S.view.s,
        created = await api("agent", {
          action: "create",
          profile: s.profile,
          cwd: s.cwd,
          sid: s.id,
          prompt,
          images,
        });
      if (created.held) {
        // An asleep chat starts again; the daemon holds the message and its outbox event draws the bubble.
        drop();
        renderChat();
      } else if (created.terminal) {
        // Claude's pane shows until the session is live there. Codex sends
        // later messages through its shared helper.
        if (s.source === "claude")
          S.opening = { path: s.path, until: Date.now() + 2 * 60 * 1000 };
        if (prompt.startsWith("/")) {
          drop();
          S.term = { key, state: s.state, show: true };
        } else
          Object.assign(sent, {
            dashed: true,
            note: "Sent to its terminal, not read yet",
          });
        renderChat();
      } else if (created.queued) {
        Object.assign(sent, {
          dashed: true,
          note: created.busy
            ? "Queued after the current reply"
            : "Sent to Codex, not read yet",
        });
        renderChat();
      } else {
        drop();
        // The live stream may have added it already.
        if (!S.workspace.agents.some((x) => x.id === created.id))
          S.workspace.agents.unshift(created);
        S.view = { kind: "agent", id: created.id };
        S.chat.key = viewKey();
        history.replaceState({ chat: chatState() }, "");
        tellApp();
        renderChat();
      }
    }
    list.forEach((im) => URL.revokeObjectURL(im.url));
  } catch (e) {
    drop();
    renderChat();
    t.value = prompt;
    S.drafts[key] = prompt;
    grow(t);
    shellMode();
    if (list.length) {
      S.images[key] = list;
      renderAttachments();
    }
    toast(e.message);
  }
}
function updateLogin() {
  if (!S.login) return;
  const l = S.workspace.logins.find((l) => l.profile === S.login);
  if (!l) return;
  $("#login-output").textContent =
    l.output || "Waiting for the tool’s sign-in response…";
  const urls = l.output.match(/https:\/\/[^\s\u001b]+/g) || [];
  $("#login-links").innerHTML = [...new Set(urls)]
    .filter((u) => {
      try {
        return /(^|\.)(claude\.ai|anthropic\.com)$/.test(new URL(u).hostname);
      } catch {
        return false;
      }
    })
    .map(
      (u) =>
        `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">Open sign-in page ↗</a>`,
    )
    .join("");
  if (l.state === "complete" && !S.loginDone) {
    S.loginDone = true;
    toast(profileLabel(S.login) + " connected");
    void accounts();
  }
}
async function login(profile) {
  S.login = profile;
  S.loginDone = false;
  $("#login-title").textContent = "Connect " + profileLabel(profile);
  $("#login-output").textContent = "Starting sign-in…";
  $("#login-links").textContent = "";
  $("#login-dialog").showModal();
  try {
    const r = await api("login", { profile });
    if (r.authUrl) {
      const u = new URL(r.authUrl);
      if (u.protocol === "https:") {
        $("#login-links").innerHTML =
          `<a href="${esc(u.href)}" target="_blank" rel="noopener noreferrer">Sign in with ChatGPT ↗</a>`;
        $("#login-output").textContent =
          "Complete sign-in through the link, then check the connection.";
      }
    } else if (r.terminal)
      $("#login-output").textContent =
        "Antigravity opened in a terminal window. Sign in there, then check the connection.";
    else updateLogin();
  } catch (e) {
    $("#login-output").textContent = e.message;
  }
}
document.addEventListener("click", async (e) => {
  const b = e.target.closest("button,[data-session],[data-child]");
  if (!b) return;
  try {
    if (b.dataset.page) navigate(b.dataset.page);
    if (b.dataset.slash) pickSlash(b.dataset.slash);
    if (b.dataset.termKey) sendTermKey(b.dataset.termKey);
    if (b.hasAttribute("data-term-zoom"))
      zoomTerm(b.getAttribute("aria-pressed") !== "true");
    if (b.hasAttribute("data-mode")) switchMode();
    if (b.hasAttribute("data-open-terminal")) await openTerminal();
    if (b.hasAttribute("data-term")) {
      S.term = {
        key: S.chat.key,
        state: S.view.s.state,
        show: !termOpen(S.view.s),
      };
      renderChat();
    }
    if (b.id === "new-agent" || b.hasAttribute("data-new")) openNew();
    if (b.hasAttribute("data-search")) openPalette();
    if (b.id === "sidebar-toggle")
      setSidebar(
        !document.documentElement.classList.contains("sidebar-hidden"),
      );
    if (b.hasAttribute("data-close-dialog")) $("#new-dialog").close();
    if (b.hasAttribute("data-close-login")) {
      $("#login-dialog").close();
      S.login = null;
    }
    if (b.hasAttribute("data-close-drawer")) leaveChat();
    if (b.hasAttribute("data-preview-toggle")) {
      const k = S.chat.key;
      S.previewOpen[k] = !S.previewOpen[k];
      S.previewHid[k] = !S.previewOpen[k];
      delete S.previewNew[k];
      renderChat();
    }
    if (b.hasAttribute("data-chat-size")) {
      S.chatFull = !S.chatFull;
      localStorage.setItem("cfind-chat-size", S.chatFull ? "full" : "panel");
      $("#drawer").classList.toggle("full", S.chatFull);
      renderChat();
    }
    if (b.dataset.child) {
      const s = S.metrics?.sessions.find(
        (s) =>
          s.profile === b.dataset.profileId &&
          (s.id === b.dataset.child || s.id === "agent-" + b.dataset.child),
      );
      if (s) openSession(s);
      else toast("This subagent has not written a local transcript yet.");
    }
    if (b.dataset.agent)
      openAgent(b.dataset.agent, b.dataset.owned === "1", b.dataset.profileId);
    if (b.hasAttribute("data-session")) {
      const s =
        S.metrics?.sessions.find((s) => s.path === b.dataset.path) ||
        S.sessions.find((s) => s.path === b.dataset.path);
      if (s) openSession(s);
    }
    if (b.hasAttribute("data-all-projects")) {
      S.allProjects = !S.allProjects;
      render();
    }
    if (b.hasAttribute("data-more")) {
      S.limit += 100;
      render();
    }
    if (b.hasAttribute("data-clear-search")) {
      searchRun?.abort();
      S.search = "";
      S.sessions = [];
      S.deepSearch = false;
      S.remoteErrors = [];
      render();
    }
    if (b.hasAttribute("data-find")) {
      const find = $("#chat-find");
      find.hidden = !find.hidden;
      if (find.hidden) {
        $("#reader-q").value = "";
        markFind();
      } else $("#reader-q").focus();
    }
    if (b.hasAttribute("data-copy-code") || b.hasAttribute("data-copy-msg")) {
      const text = b.hasAttribute("data-copy-code")
        ? $("pre", b.closest(".md-code")).textContent
        : S.chatText.get(b.closest("[data-key]").dataset.key);
      await navigator.clipboard.writeText(text ?? "");
      const old = b.textContent;
      b.textContent = "Copied";
      setTimeout(() => (b.textContent = old), 1200);
    }
    if (b.hasAttribute("data-option")) {
      const q = b.closest(".ask-question"),
        on = b.getAttribute("aria-pressed") !== "true";
      if (!q.hasAttribute("data-multi"))
        $$(".ask-option", q).forEach((o) => {
          o.classList.remove("selected");
          o.setAttribute("aria-pressed", "false");
        });
      b.classList.toggle("selected", on);
      b.setAttribute("aria-pressed", String(on));
      const answers = readyAnswers(),
        single =
          $$(".ask-question").length === 1 &&
          !q.hasAttribute("data-multi") &&
          !$("[data-other]", q)?.value.trim();
      $('[data-respond="answer"]').disabled = !answers;
      // One single-choice question works like a quick reply.
      if (answers && single) $('[data-respond="answer"]').click();
    }
    if (b.hasAttribute("data-attach")) $("#image-input").click();
    if (b.dataset.removeImage) {
      const list = S.images[S.chat.key] || [],
        [im] = list.splice(Number(b.dataset.removeImage), 1);
      if (im) URL.revokeObjectURL(im.url);
      renderAttachments();
    }
    if (b.dataset.unqueue) {
      b.disabled = true;
      await api("agent", {
        action: "unqueue",
        id: S.view.id,
        index: Number(b.dataset.unqueue),
      });
    }
    if (b.hasAttribute("data-takeover")) {
      const key = S.chat.key,
        s = S.view.s;
      // Stopping the terminal process needs a second click.
      if (S.confirmTakeover !== key) {
        S.confirmTakeover = key;
        setTimeout(() => {
          if (S.confirmTakeover === key) S.confirmTakeover = null;
          renderChat();
        }, 4000);
      } else {
        S.confirmTakeover = null;
        b.disabled = true;
        await api("agent", {
          action: "takeover",
          profile: s.profile,
          sid: s.id,
        });
        S.view.s = { ...s, open: false, state: "stopped" };
        $("#agent-prompt").focus();
      }
      renderChat();
    }
    if (b.hasAttribute("data-dismiss")) {
      await api("agent", { action: "dismiss", id: S.view.id });
      closeDrawer();
      // The card is gone, so its step is too.
      history.replaceState(null, "");
    }
    if (b.hasAttribute("data-cancel")) {
      b.disabled = true;
      const s = S.view.kind === "session" ? S.view.s : null;
      await api(
        "agent",
        s
          ? { action: "live-stop", profile: s.profile, sid: s.id }
          : { action: "cancel", id: S.view.id },
      );
    }
    // Stops the reply or ! command, so what waits is sent at once.
    if (b.hasAttribute("data-send-now")) {
      b.disabled = true;
      const s = S.view.kind === "session" ? S.view.s : null;
      await api(
        "agent",
        s
          ? { action: "live-key", key: "send-now", profile: s.profile, sid: s.id }
          : { action: "send-now", id: S.view.id },
      );
      if (s) {
        (S.outbox[S.chat.key] || []).forEach((p) => delete p.sendNow);
        renderChat();
      }
    }
    if (b.dataset.respond && b.closest(".ask-card")?.dataset.pending.startsWith("menu:")) {
      // A tmux chat's question: the server presses the pick in its terminal.
      const kind = b.dataset.respond,
        s = S.view.s,
        options = $$(".ask-card .ask-option");
      $$("[data-respond]").forEach((x) => (x.disabled = true));
      try {
        await api(
          "agent",
          kind === "answer"
            ? {
                action: "live-answer",
                profile: s.profile,
                sid: s.id,
                option: options.findIndex((o) => o.classList.contains("selected")),
              }
            : { action: "live-key", profile: s.profile, sid: s.id, key: "Escape" },
        );
      } catch (error) {
        $$("[data-respond]").forEach(
          (x) => (x.disabled = x.dataset.respond === "answer" && !readyAnswers()),
        );
        throw error;
      }
    } else if (b.dataset.respond) {
      const kind = b.dataset.respond;
      $$("[data-respond]").forEach((x) => (x.disabled = true));
      await api("agent", {
        action: "respond",
        id: S.view.id,
        answer:
          kind === "answer"
            ? { allow: true, answers: readyAnswers() }
            : { allow: kind !== "deny", always: kind === "always" },
      });
    }
    if (b.dataset.login) void login(b.dataset.login);
    if (b.hasAttribute("data-pair")) {
      b.disabled = true;
      S.pairing = await api("devices", { action: "pair-start" });
      await phones();
    }
    if (b.dataset.copyPair) {
      await navigator.clipboard.writeText(b.dataset.copyPair);
      b.textContent = "Copied";
    }
    if (b.dataset.revokeDevice) {
      b.disabled = true;
      await api("devices", { action: "revoke", id: b.dataset.revokeDevice });
      await phones();
      toast("iPhone removed");
    }
    if (b.hasAttribute("data-wake") && S.view?.kind === "session") {
      b.disabled = true;
      await api("agent", { action: "wake", profile: S.view.s.profile, sid: S.view.s.id });
    }
    if (b.hasAttribute("data-reopen")) {
      b.disabled = true;
      const n = S.sleep.lost,
        { reopened } = await api("agent", { action: "reopen" });
      toast(`Reopened ${reopened}.${reopened < n ? " The rest wake when you message them." : ""}`);
    }
    if (b.hasAttribute("data-reopen-dismiss")) {
      b.disabled = true;
      await api("agent", { action: "reopen-dismiss" });
    }
    if (b.hasAttribute("data-sleep-setting")) {
      const on = b.getAttribute("aria-checked") !== "true",
        was = S.sleep.on;
      S.sleep.on = on;
      render();
      try {
        await api("agent", { action: "sleep-setting", on });
      } catch (e) {
        S.sleep.on = was;
        render();
        throw e;
      }
    }
    if (b.hasAttribute("data-clear-uploads")) {
      b.disabled = true;
      const { removed } = await api("uploads", { action: "clear" });
      await uploads();
      toast(`${removed} image${removed === 1 ? "" : "s"} removed`);
    }
    if (
      b.hasAttribute("data-accounts-refresh") ||
      b.id === "refresh-accounts"
    ) {
      b.disabled = true;
      await accounts();
      b.disabled = false;
      toast("Connection status updated");
    }
  } catch (error) {
    toast(error.message);
    b.disabled = false;
  }
});
document.addEventListener("change", (e) => {
  if (e.target.matches("[data-profile]")) {
    S.profile = e.target.value;
    render();
  }
  if (e.target.matches("[data-project]")) {
    S.project = e.target.value;
    render();
  }
  if (e.target.matches("[data-days]")) {
    S.days = Number(e.target.value);
    render();
  }
  if (e.target.id === "image-input") {
    void attach([...e.target.files]);
    e.target.value = "";
  }
});
// Opened tool details can end below the fold; bring them into view. toggle does
// not bubble, so listen in the capture phase.
document.addEventListener(
  "toggle",
  (e) => {
    if (e.target.matches?.("details.tool-call") && e.target.open)
      e.target.scrollIntoView({ block: "nearest", behavior: "smooth" });
  },
  true,
);
document.addEventListener("paste", (e) => {
  if (e.target.id !== "agent-prompt" || e.target.disabled) return;
  const files = [...e.clipboardData.files].filter((f) =>
    f.type.startsWith("image/"),
  );
  if (!files.length) return;
  if (!e.clipboardData.getData("text/plain")) e.preventDefault();
  void attach(files);
});
// A file dropped anywhere else would make the browser leave the dashboard.
document.addEventListener("dragover", (e) => {
  if (e.dataTransfer.types.includes("Files")) e.preventDefault();
});
document.addEventListener("drop", (e) => {
  if (!e.dataTransfer.types.includes("Files")) return;
  e.preventDefault();
  if (e.target.closest?.("#drawer") && !$("#agent-prompt")?.disabled)
    void attach([...e.dataTransfer.files]);
});
document.addEventListener("click", (e) => {
  const img = e.target.closest?.("[data-view-image]"),
    path = e.target.closest?.(".path-link");
  if (path) {
    e.preventDefault();
    const { path: p, kind, line } = path.dataset;
    // In the Mac app a text file or a folder opens in its own app; previews show here.
    if (inMacApp() && (kind === "file" || kind === "dir")) tellMacApp("open:" + p);
    else showPreview({ path: p, kind, line: Number(line) || 0 });
  } else if (e.target.closest?.("[data-preview-hide]")) {
    S.previewOpen[S.chat.key] = false;
    S.previewHid[S.chat.key] = true;
    renderChat();
  } else if (e.target.closest?.("[data-preview-copy]")) {
    const b = e.target.closest("[data-preview-copy]");
    void navigator.clipboard.writeText(S.previews[S.chat.key]?.path ?? "").then(() => {
      b.textContent = "Copied";
      setTimeout(() => (b.textContent = "Copy Path"), 1200);
    });
  } else if (e.target.closest?.("[data-preview-reload]")) drawPreview(true);
  else if (e.target.closest?.("[data-preview-app]"))
    tellMacApp(e.target.closest("[data-preview-app]").dataset.previewApp + ":" + S.previews[S.chat.key]?.path);
  else if (e.target.closest?.("#preview-pane .preview-body img") || e.target.closest?.("#image-dialog img"))
    e.target.classList.toggle("zoomed");
  else if (img) {
    // A screenshot in a tool row's summary opens the viewer, not the row.
    e.preventDefault();
    $("#image-dialog img").src = img.src;
    $("#image-dialog img").classList.remove("zoomed");
    $("#image-dialog").showModal();
  } else if (e.target === $("#image-dialog")) e.target.close();
});

const inMacApp = () => !!window.webkit?.messageHandlers?.cfind;
const tellMacApp = (message) => window.webkit?.messageHandlers?.cfind?.postMessage(message);
const PREVIEWABLE = new Set(["html", "markdown", "image", "pdf", "csv"]);
const fileUrl = (path, extra = "") => `/api/file?path=${encodeURIComponent(path)}&t=${encodeURIComponent(T)}${extra}`;

/** A click on a path: it becomes the chat's preview, and the panel shows. */
function showPreview(p) {
  const k = S.chat.key;
  S.previews[k] = p;
  S.previewOpen[k] = true;
  delete S.previewHid[k];
  delete S.previewNew[k];
  renderChat();
}

/** Claude-like: the newest file the chat names or writes is its preview. A chat
 *  opened again shows the button; a new render opens the panel unless the user
 *  hid it, then the button gets a dot. */
function followPreview(a) {
  if (S.chat.loading) return;
  const k = S.chat.key,
    first = !(k in S.previewFrom),
    msgs = [...(S.chat.history || []), ...(a?.messages || [])];
  let found;
  for (let i = msgs.length - 1; i >= 0 && !found; i--) {
    const l = msgs[i].links?.findLast((l) => PREVIEWABLE.has(l.kind));
    if (l) found = { from: msgs[i].id + "|" + l.path, p: { path: l.path, kind: l.kind, line: l.line || 0 } };
  }
  if (!found) {
    if (first) S.previewFrom[k] = "";
    return;
  }
  if (S.previewFrom[k] === found.from) return;
  S.previewFrom[k] = found.from;
  if (first && S.previews[k]) return;
  S.previews[k] = found.p;
  if (first) return;
  if (S.previewHid[k]) S.previewNew[k] = true;
  else S.previewOpen[k] = true;
}

/** Shows or hides the panel beside the chat; draws the file when it changed. */
function drawPreview(again = false) {
  const pane = $("#preview-pane"),
    k = S.chat?.key,
    p = k && S.previews[k],
    show = !!(p && S.previewOpen[k] && !$("#drawer").hidden);
  pane.hidden = !show;
  document.documentElement.classList.toggle("with-preview", show);
  if (!show) return;
  const id = JSON.stringify(p);
  if (!again && pane._id === id) return;
  pane._id = id;
  pane._mtime = undefined;
  void renderPreview(p);
}

async function renderPreview({ path, kind, line }) {
  const pane = $("#preview-pane"),
    body = pane.querySelector(".preview-body"),
    name = path.split("/").filter(Boolean).pop() || path,
    id = pane._id,
    current = () => pane._id === id;
  pane.querySelector(".preview-name").textContent = name;
  pane.querySelector(".preview-path").textContent = path;
  for (const b of pane.querySelectorAll("[data-preview-app]")) b.hidden = !inMacApp();
  body.className = "preview-body " + kind;
  const put = (...nodes) => current() && body.replaceChildren(...nodes),
    fail = (text) => put(Object.assign(document.createElement("p"), { className: "preview-error", textContent: text }));
  try {
    const st = await fetch(fileUrl(path, "&stat=1")).then((r) => r.json());
    if (st.error) return fail(st.error);
    pane._mtime = st.mtime;
    if (kind === "image") {
      const img = document.createElement("img");
      img.alt = name;
      img.onerror = () => fail("This image could not be shown.");
      img.src = fileUrl(path, "&v=" + st.mtime);
      return put(img);
    }
    if (kind === "html" || kind === "pdf") {
      const { url } = await api("preview", { path }),
        frame = document.createElement("iframe");
      // A page runs in a sandbox; a PDF viewer cannot, and its key opens only that file.
      if (kind === "html") frame.setAttribute("sandbox", "allow-scripts allow-forms");
      frame.title = name;
      frame.src = url;
      return put(frame);
    }
    const r = await fetch(fileUrl(path));
    if (!r.ok) return fail((await r.json().catch(() => ({}))).error || `Could not open it (${r.status})`);
    const text = await r.text();
    if (kind === "markdown") {
      const doc = document.createElement("div");
      doc.className = "preview-doc";
      doc.innerHTML = window.cfindMarkdown.markdown(text);
      return put(doc);
    }
    if (kind === "csv") return put(csvTable(text, /\.tsv$/i.test(path) ? "\t" : ","));
    const pre = document.createElement("pre");
    pre.append(...text.split("\n").map((t, i) => {
      const row = document.createElement("span");
      row.className = "file-line" + (i + 1 === line ? " hit" : "");
      row.dataset.n = String(i + 1);
      row.textContent = t + "\n";
      return row;
    }));
    put(pre);
    pre.querySelector(".hit")?.scrollIntoView({ block: "center" });
  } catch (err) {
    fail(err.message);
  }
}

const CSV_ROWS = 2000;
/** CSV or TSV: quoted fields may hold the separator, newlines and "" quotes. */
function parseCsv(text, sep) {
  const rows = [];
  let row = [],
    field = "",
    quoted = false,
    total = 0;
  const end = () => {
    row.push(field);
    if (rows.length <= CSV_ROWS) rows.push(row);
    total++;
    row = [];
    field = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') field += text[i++];
      else quoted = false;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === sep) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      end();
    } else field += c;
  }
  if (field || row.length) end();
  return { rows, total };
}
function csvTable(text, sep) {
  const { rows, total } = parseCsv(text, sep),
    [head = [], ...rest] = rows,
    shown = rest.slice(0, CSV_ROWS - 1),
    more = total - 1 - shown.length,
    wrap = document.createElement("div");
  wrap.className = "preview-table";
  wrap.innerHTML = `<table><thead><tr>${head.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${shown.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>${more > 0 ? `<p class="preview-more">${more.toLocaleString()} more rows</p>` : ""}`;
  return wrap;
}

// In the Mac app a right-click on a path gets a native menu (Open, Copy Path,
// Show in Finder); WebKit's own link items would act on "#".
document.addEventListener("contextmenu", (e) => {
  const link = e.target.closest?.(".path-link");
  if (link && inMacApp()) tellMacApp("menu:" + link.dataset.path);
});

// Live: the shown file is checked every 2 s, and drawn again when it changed.
setInterval(async () => {
  const pane = $("#preview-pane"),
    p = S.chat && S.previews[S.chat.key];
  if (pane.hidden || !p || pane._mtime === undefined || document.hidden) return;
  const id = pane._id,
    st = await fetch(fileUrl(p.path, "&stat=1")).then((r) => r.json()).catch(() => ({}));
  if (pane._id === id && st.mtime && st.mtime !== pane._mtime) drawPreview(true);
}, 2000);

// The panel's width, dragged at its left edge.
document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest?.(".preview-resize")) return;
  e.preventDefault();
  const move = (m) => {
    const w = Math.round(Math.min(Math.max(innerWidth - m.clientX, 320), innerWidth - 460));
    document.documentElement.style.setProperty("--preview-w", w + "px");
    localStorage.setItem("cfind-preview-w", String(w));
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", () => removeEventListener("pointermove", move), { once: true });
});
if (localStorage.getItem("cfind-preview-w"))
  document.documentElement.style.setProperty("--preview-w", localStorage.getItem("cfind-preview-w") + "px");

document.addEventListener("input", (e) => {
  if (e.target.id === "reader-q")
    markFind()?.scrollIntoView({ block: "center" });
  if (e.target.id === "agent-prompt") {
    S.drafts[S.chat.key] = e.target.value;
    grow(e.target);
    slashMenu();
    shellMode();
  }
  if (e.target.matches("[data-other]")) {
    const ready = $('[data-respond="answer"]');
    if (ready) ready.disabled = !readyAnswers();
  }
  if (e.target.id === "session-q") S.search = e.target.value;
});
document.addEventListener("submit", async (e) => {
  if (e.target.id === "new-form") {
    e.preventDefault();
    const b = $("[type=submit]", e.target);
    b.disabled = true;
    try {
      const f = new FormData(e.target),
        a = await api("agent", {
          action: "create",
          profile: f.get("profile"),
          cwd: f.get("cwd"),
          prompt: f.get("prompt"),
        });
      if (!S.workspace.agents.some((x) => x.id === a.id))
        S.workspace.agents.unshift(a);
      $("#new-dialog").close();
      navigate("workspace");
      openAgent(a.id, true);
    } catch (error) {
      $("#new-error").textContent = error.message;
    } finally {
      b.disabled = false;
    }
  }
  if (e.target.id === "agent-form") {
    e.preventDefault();
    await sendFromComposer();
  }
  if (e.target.id === "session-search") {
    e.preventDefault();
    const b = $("[type=submit]", e.target);
    b.disabled = true;
    b.textContent = "Searching…";
    searchRun?.abort();
    const run = (searchRun = new AbortController()),
      q = S.search,
      current = () => searchRun === run;
    let local = [],
      remote = [];
    const show = () => {
      S.sessions = [...local, ...remote].sort((a, b) => b.mtime - a.mtime);
      S.deepSearch = true;
      render();
    };
    const get = async (scope) => {
      const r = await fetch(
        "/api/search?q=" + encodeURIComponent(q) + "&scope=" + scope + "&t=" + encodeURIComponent(T),
        { signal: run.signal },
      );
      const data = await r.json();
      if (!r.ok || data.error) throw new Error(data.error || `Request failed (${r.status})`);
      return data;
    };
    S.remoteErrors = [];
    get("remote")
      .then((r) => {
        if (!current()) return;
        remote = r.sessions;
        S.remoteErrors = r.errors;
        show();
      })
      .catch(() => {});
    try {
      local = (await get("local")).sessions;
      if (current()) {
        document.activeElement.blur();
        show();
      }
    } catch (error) {
      if (current()) {
        toast(error.message);
        b.disabled = false;
        b.textContent = "Search full text ↵";
      }
    }
  }
  if (e.target.id === "login-form") {
    e.preventDefault();
    try {
      await api("login", {
        action: "input",
        profile: S.login,
        input: $("#login-code").value,
      });
      $("#login-code").value = "";
    } catch (error) {
      toast(error.message);
    }
  }
});
// Single keys, as in Linear: only when not typing and no dialog is open.
const goKeys = {
  o: "overview",
  a: "workspace",
  s: "sessions",
  t: "todos",
  m: "machines",
};
function shortcut(e) {
  if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return false;
  if (e.target.closest?.("input,textarea,select,[contenteditable]"))
    return false;
  if ($("dialog[open]")) return false;
  if (shortcut.g && Date.now() - shortcut.g < 1000 && goKeys[e.key]) {
    shortcut.g = 0;
    navigate(goKeys[e.key]);
  } else if (e.key === "g") shortcut.g = Date.now();
  else if (e.key === "c") openNew();
  else if (e.key === "?") $("#keys-dialog").showModal();
  else return false;
  return true;
}
// The / menu: Claude's commands for this chat's profile and folder.
// Claude's model names for dashboard agents; /model with one changes the model
// for that agent only. A tmux chat opens Claude's own picker in the terminal view.
const MODELS = [
  { name: "model default", description: "Your usual model" },
  { name: "model opus", description: "Most capable" },
  { name: "model sonnet", description: "Fast and capable" },
  { name: "model haiku", description: "Fastest" },
];
function slashMenu() {
  const t = $("#agent-prompt"),
    m = $("#slash-menu"),
    q = /^\/(\S*|model\s+\S*)$/.exec(t?.value ?? "")?.[1]?.replace(/\s+/, " "),
    a = viewAgent(),
    s = S.view?.kind === "session" ? S.view.s : null,
    c = a || s;
  if (!m) return;
  if (q === undefined || t.disabled || !c?.profile) return (m.hidden = true);
  const key = c.profile + "\0" + c.cwd;
  if (!(key in S.commands)) {
    S.commands[key] = null;
    api(
      `commands?profile=${encodeURIComponent(c.profile)}&cwd=${encodeURIComponent(c.cwd)}`,
    )
      .then((d) => (S.commands[key] = d.commands))
      .catch((error) => (S.commands[key] = error.message))
      .finally(slashMenu);
  }
  const all = S.commands[key],
    live = composerState(a, s).live,
    rank = (name) => {
      const n = name.toLowerCase(),
        w = q.toLowerCase();
      return n.startsWith(w)
        ? 0
        : n.slice(n.lastIndexOf(":") + 1).startsWith(w)
          ? 1
          : n.includes(w)
            ? 2
            : 3;
    },
    found = !Array.isArray(all)
      ? []
      : q.includes(" ")
        ? (agentName(c.profile) === "Claude" && !live && q.startsWith("model ")
            ? MODELS : all).filter(x => x.name.includes(" ") && rank(x.name) === 0)
        : all
            .filter((x) => (live || !x.terminal) && rank(x.name) < 3)
            .sort(
              (x, y) =>
                rank(x.name) - rank(y.name) || x.name.localeCompare(y.name),
            );
  if (Array.isArray(all) && !found.length) return (m.hidden = true);
  if (m.dataset.q !== q) {
    m.dataset.q = q;
    S.slashAt = 0;
  }
  S.slashAt = Math.min(S.slashAt, Math.max(0, found.length - 1));
  m.innerHTML =
    all === null
      ? '<div class="slash-note">Loading commands…</div>'
      : typeof all === "string"
        ? `<div class="slash-note">${esc(all)}</div>`
        : found
            .map(
              (x, i) =>
                `<button type="button" class="slash-item${i === S.slashAt ? " active" : ""}" role="option" data-slash="${esc(x.name)}"><span class="slash-name">/${esc(x.name)}${x.hint ? ` <small>${esc(x.hint)}</small>` : ""}</span><span class="slash-desc">${esc(x.description || "")}</span></button>`,
            )
            .join("");
  m.hidden = false;
  m.querySelector(".active")?.scrollIntoView({ block: "nearest" });
}
function slashKey(e) {
  const m = $("#slash-menu");
  if (e.target.id !== "agent-prompt" || !m || m.hidden || e.isComposing)
    return false;
  const items = $$("[data-slash]", m),
    pick = items[S.slashAt]?.dataset.slash;
  if (e.key === "Escape") m.hidden = true;
  else if (!items.length) return false;
  else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    S.slashAt =
      (S.slashAt + (e.key === "ArrowDown" ? 1 : -1) + items.length) %
      items.length;
    slashMenu();
  } else if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
    // Enter on a command typed in full sends it.
    if (e.key === "Enter" && e.target.value === "/" + pick) {
      m.hidden = true;
      return false;
    }
    pickSlash(pick);
  } else return false;
  e.preventDefault();
  return true;
}
function pickSlash(name) {
  const t = $("#agent-prompt");
  if (name.startsWith("model ") || name.startsWith("effort ")) {
    t.value = "/" + name;
    $("#slash-menu").hidden = true;
    return $("#agent-form").requestSubmit();
  }
  t.value = "/" + name + " ";
  t.focus();
  t.dispatchEvent(new Event("input", { bubbles: true }));
}
// Clicking the menu keeps the cursor in the message box; leaving the box closes it.
document.addEventListener("mousedown", (e) => {
  if (e.target.closest?.("#slash-menu")) e.preventDefault();
});
document.addEventListener("focusout", (e) => {
  if (e.target.id === "agent-prompt")
    $("#slash-menu")?.setAttribute("hidden", "");
});
document.addEventListener("keydown", (e) => {
  if (slashKey(e) || termKeyDown(e)) return;
  if (
    e.key === "Tab" &&
    e.shiftKey &&
    !e.isComposing &&
    e.target.id === "agent-prompt" &&
    switchMode()
  )
    return e.preventDefault();
  if ((e.metaKey || e.ctrlKey) && e.key === "k") {
    e.preventDefault();
    openPalette();
  }
  if (shortcut(e)) e.preventDefault();
  // ⌃⌘F in the Mac app, the usual macOS full-screen key.
  const app = window.webkit?.messageHandlers?.cfind;
  if (app && e.metaKey && e.ctrlKey && e.code === "KeyF") {
    e.preventDefault();
    app.postMessage("window:fullscreen");
  }
  if ((e.metaKey || e.ctrlKey) && e.key === "b") {
    e.preventDefault();
    setSidebar(!document.documentElement.classList.contains("sidebar-hidden"));
  }
  // ⌘1 to ⌘6 open the sidebar sections in order.
  const pages = $$(".nav-item[data-page]").map((b) => b.dataset.page),
    n = Number(e.key);
  if ((e.metaKey || e.ctrlKey) && !e.altKey && pages[n - 1]) {
    e.preventDefault();
    navigate(pages[n - 1]);
  }
  // Escape in an open dialog closes only the dialog; otherwise it closes the chat.
  // Handled here, so the Mac app does not also leave full screen.
  if (e.key === "Escape" && !e.isComposing && !$("dialog[open]") && S.view) {
    e.preventDefault();
    leaveChat();
  }
  if (
    e.key === "Enter" &&
    !e.shiftKey &&
    !e.isComposing &&
    e.target.id === "agent-prompt"
  ) {
    e.preventDefault();
    $("#agent-form").requestSubmit();
  }
  if (
    e.key === "/" &&
    !["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)
  ) {
    e.preventDefault();
    navigate("sessions");
    $("#session-q")?.focus();
  }
  if (e.key === "Enter" && e.target.matches("[data-session],[data-child]"))
    e.target.click();
});
window.addEventListener("hashchange", () => {
  const p = location.hash.slice(1);
  if (p !== S.page) navigate(p, true);
});
setInterval(() => {
  $("#clock").textContent = new Date().toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  if (S.metrics) {
    $("#footer-update").textContent = `Updated ${age(S.metrics.updatedAt)}`;
    $$("[data-reset]").forEach((e) => {
      try {
        e.textContent = resetTime(JSON.parse(e.dataset.reset));
      } catch {}
    });
  }
}, 1000);
const icon = (paths) =>
  `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
function sourceIcon(source) {
  if (source === "agy")
    return icon('<path d="M12 3 4.5 20 12 16l7.5 4L12 3Z"/>');
  if (source === "codex")
    return icon(
      '<path d="M12 3 20 7.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="m8 9 4-2.3L16 9v6l-4 2.3L8 15V9Z"/><path d="M12 3v3.7M20 7.5 16 10M20 16.5 16 14M12 21v-3.7M4 16.5 8 14M4 7.5 8 10"/>',
    );
  return icon(
    '<path d="m12 2 .8 6.2L17 3.3l-2.6 5.8L21 7l-5 4.2 6 .8-6 1.1 4.8 4.1-6.2-2.3 2.4 6-4.2-4.8-.8 6-.9-6-4.2 4.8 2.5-6L3 17.2l4.9-4.1L2 12l6-.8L3 7l6.6 2.1L7 3.3l4.2 4.9L12 2Z"/>',
  );
}
const navIcons = {
  overview:
    '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  workspace:
    '<rect x="3" y="5" width="18" height="14" rx="4"/><path d="m8 10 3 2-3 2m6 0h3"/>',
  sessions:
    '<path d="M8 4h9a3 3 0 0 1 3 3v12H8a4 4 0 0 1-4-4V6a2 2 0 0 1 4 0v13M11 8h5m-5 4h5"/>',
  todos:
    '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  machines:
    '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="m9 3-1 3-3 1 1 3-2 2 2 2-1 3 3 1 1 3 3-1 3 1 1-3 3-1-1-3 2-2-2-2 1-3-3-1-1-3-3 1-3-1Z"/>',
};
$$(".nav-item[data-page]").forEach((b) => {
  const span = b.querySelector("span");
  if (span) span.innerHTML = icon(navIcons[b.dataset.page] || "");
});
$("#new-agent span").innerHTML = icon('<path d="M12 5v14M5 12h14"/>');
$("[data-search] span").innerHTML = icon(
  '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
);
$("#sidebar-toggle").innerHTML = icon(
  '<rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="M9.5 4.5v15"/>',
);
// The Mac app's page runs under the title bar: empty space in the top rows
// moves the window, and a double click zooms it, as a title bar does.
document.addEventListener("mousedown", (e) => {
  const app = window.webkit?.messageHandlers?.cfind;
  if (
    !app ||
    e.button !== 0 ||
    !e.target.closest(".sidebar-top, .topbar, .drawer-head") ||
    e.target.closest("button, a, input, select, textarea")
  )
    return;
  // A drag must not start a text selection in the title.
  e.preventDefault();
  app.postMessage(e.detail === 2 ? "window:zoom" : "window:drag");
});
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("cfind-theme", theme);
  // The Mac app's glass follows the page, not the system appearance.
  window.webkit?.messageHandlers?.cfind?.postMessage("theme:" + theme);
  document.querySelector('meta[name="theme-color"]').content =
    theme === "pi" ? "#142433" : "#101112";
  // The button shows the next theme: light -> dark -> pi -> light.
  $("#theme-toggle").innerHTML = icon(
    {
      light: '<path d="M20.5 14A8.5 8.5 0 0 1 10 3.5 8.5 8.5 0 1 0 20.5 14Z"/>',
      dark: '<path d="M5 8h14M9 8v10M15 8v8a2 2 0 0 0 2 2"/>',
      pi: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>',
    }[theme],
  );
}
setTheme(
  localStorage.getItem("cfind-theme") ||
    (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"),
);
function setSidebar(hidden) {
  document.documentElement.classList.toggle("sidebar-hidden", hidden);
  localStorage.setItem("cfind-sidebar", hidden ? "hidden" : "shown");
}
setSidebar(localStorage.getItem("cfind-sidebar") === "hidden");
// The board redraws often; keep unfolded subagents open across redraws.
document.addEventListener(
  "toggle",
  (e) => {
    const id = e.target.dataset?.parent;
    if (!id) return;
    e.target.open ? S.openKids.add(id) : S.openKids.delete(id);
    // The card's cached markup follows, so the next patch keeps this node.
    const card = e.target.parentElement;
    if (card._html)
      card._html = card._html.replace(
        /(data-parent="[^"]*")( open)?/,
        e.target.open ? "$1 open" : "$1",
      );
  },
  true,
);
$("#theme-toggle").onclick = () =>
  setTheme(
    { light: "dark", dark: "pi", pi: "light" }[
      document.documentElement.dataset.theme
    ],
  );
// ⌘K: commands first; with text, matching agents and sessions too.
function paletteItems(q) {
  const t = q.trim().toLowerCase(),
    has = (...s) => s.some((x) => String(x || "").toLowerCase().includes(t)),
    keys = { overview: "G O", workspace: "G A", sessions: "G S", todos: "G T" },
    commands = [
      { label: "New agent", hint: "C", run: openNew },
      ...Object.entries(labels).map(([page, label]) => ({
        label: "Go to " + label,
        hint: keys[page],
        run: () => navigate(page),
      })),
      {
        label: "Switch appearance",
        run: () => $("#theme-toggle").click(),
      },
      ...[
        ["Light theme", "light"],
        ["Dark theme", "dark"],
        ["pi theme", "pi"],
      ].map(([label, theme]) => ({ label, run: () => setTheme(theme) })),
      {
        label: "Hide or show the sidebar",
        hint: "⌘B",
        run: () =>
          setSidebar(
            !document.documentElement.classList.contains("sidebar-hidden"),
          ),
      },
      {
        label: "Keyboard shortcuts",
        hint: "?",
        run: () => $("#keys-dialog").showModal(),
      },
    ].filter((c) => !t || has(c.label));
  if (!t) return commands;
  const agents = S.workspace.agents
      .filter((a) => has(a.title, a.cwd))
      .map((a) => ({
        label: a.title || "Agent session",
        sub: folder(a.cwd),
        hint: "Agent",
        run: () => openView({ kind: "agent", id: a.id }),
      })),
    sessions = (S.metrics?.sessions || [])
      .filter((s) => !s.parent && has(s.title, s.cwd))
      .slice(0, 12)
      .map((s) => ({
        label: s.title || "Session",
        sub: folder(s.cwd),
        hint: profileLabel(s.profile),
        run: () => openSession(s),
      }));
  return [...commands, ...agents, ...sessions].slice(0, 30);
}
function openPalette() {
  if ($("#palette").open) return;
  $("#palette-q").value = "";
  S.palette = 0;
  renderPalette();
  $("#palette").showModal();
  $("#palette-q").focus();
}
function renderPalette() {
  const items = (S.paletteItems = paletteItems($("#palette-q").value));
  S.palette = Math.max(0, Math.min(S.palette, items.length - 1));
  $("#palette-list").innerHTML = items.length
    ? items
        .map(
          (it, i) =>
            `<button type="button" role="option" class="palette-item${i === S.palette ? " active" : ""}" data-palette="${i}"><span>${esc(it.label)}${it.sub ? `<small>${esc(it.sub)}</small>` : ""}</span>${it.hint ? `<kbd>${esc(it.hint)}</kbd>` : ""}</button>`,
        )
        .join("")
    : '<div class="palette-empty">No results</div>';
  $("#palette-list .active")?.scrollIntoView({ block: "nearest" });
}
function runPalette(i) {
  const it = S.paletteItems?.[i];
  if (!it) return;
  $("#palette").close();
  it.run();
}
$("#palette-q").oninput = () => {
  S.palette = 0;
  renderPalette();
};
$("#palette-q").onkeydown = (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    S.palette += e.key === "ArrowDown" ? 1 : -1;
    renderPalette();
  } else if (e.key === "Enter" && !e.isComposing) {
    e.preventDefault();
    runPalette(S.palette);
  }
};
$("#palette").onclick = (e) => {
  const b = e.target.closest("[data-palette]");
  if (b) runPalette(+b.dataset.palette);
  else if (e.target === e.currentTarget) e.currentTarget.close();
};
$("#keys-dialog").onclick = (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close();
};
connect();
navigate(S.page);
void accounts();

// The browser draws an open <select> with the operating system's menu. Keep the
// select for its value and change events, and draw the open list in page style.
function openMenu(select) {
  $(".select-menu")?.remove();
  const rect = select.getBoundingClientRect(),
    menu = document.createElement("div");
  menu.className = "select-menu";
  menu.popover = "auto";
  menu.setAttribute("role", "listbox");
  menu.innerHTML = [...select.options]
    .map(
      (o, i) =>
        `<button type="button" role="option" data-option-index="${i}" aria-selected="${o.selected}"${o.disabled ? " disabled" : ""}>${esc(o.textContent)}</button>`,
    )
    .join("");
  menu._select = select;
  // Inside a modal dialog, anything outside the dialog is inert.
  (select.closest("dialog") || document.body).append(menu);
  menu.style.minWidth = rect.width + "px";
  menu.style.left = Math.min(rect.left, innerWidth - rect.width - 8) + "px";
  menu.showPopover();
  const below = rect.bottom + 6,
    up = below + menu.offsetHeight > innerHeight - 8;
  // It grows from the select, above or below it.
  menu.classList.toggle("up", up);
  menu.style.top =
    (up ? Math.max(8, rect.top - 6 - menu.offsetHeight) : below) + "px";
  menu.addEventListener("toggle", (e) => {
    if (e.newState !== "closed") return;
    const back = menu.contains(document.activeElement);
    menu.remove();
    if (back) select.focus();
  });
  (
    menu.querySelector('[aria-selected="true"]:not(:disabled)') ||
    menu.querySelector("button:not(:disabled)")
  )?.focus();
}
function chooseOption(menu, index) {
  const select = menu._select;
  menu.hidePopover();
  menu.remove();
  select.focus();
  if (select.selectedIndex === index) return;
  select.selectedIndex = index;
  select.dispatchEvent(new Event("input", { bubbles: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
}
// Open on click: an auto popover shown during mousedown closes again on mouseup.
document.addEventListener("mousedown", (e) => {
  const select = e.target.closest?.("select");
  if (!select || select.multiple || select.disabled || e.button !== 0) return;
  e.preventDefault();
  select.focus();
  select._wasOpen = $(".select-menu")?._select === select;
});
document.addEventListener("click", (e) => {
  const select = e.target.closest?.("select");
  if (!select || select.multiple || select.disabled) return;
  if (select._wasOpen) $(".select-menu")?.hidePopover();
  else openMenu(select);
  select._wasOpen = false;
});
document.addEventListener("keydown", (e) => {
  const select = e.target.closest?.("select");
  if (
    select &&
    !select.multiple &&
    [" ", "Enter", "ArrowDown", "ArrowUp"].includes(e.key)
  ) {
    e.preventDefault();
    openMenu(select);
    return;
  }
  const menu = e.target.closest?.(".select-menu");
  if (!menu) return;
  const items = [...menu.querySelectorAll("button:not(:disabled)")],
    i = items.indexOf(document.activeElement),
    to = (n) => {
      e.preventDefault();
      items[Math.max(0, Math.min(items.length - 1, n))]?.focus();
    };
  if (e.key === "ArrowDown") to(i + 1);
  else if (e.key === "ArrowUp") to(i - 1);
  else if (e.key === "Home") to(0);
  else if (e.key === "End") to(items.length - 1);
  else if (e.key === "Tab") {
    e.preventDefault();
    menu.hidePopover();
  } else if (e.key.length === 1 && /\S/.test(e.key)) {
    const next = [...items.slice(i + 1), ...items.slice(0, i + 1)].find((b) =>
      b.textContent.trim().toLowerCase().startsWith(e.key.toLowerCase()),
    );
    if (next) to(items.indexOf(next));
  }
});
document.addEventListener("click", (e) => {
  const option = e.target.closest?.(".select-menu [data-option-index]");
  if (option)
    chooseOption(
      option.closest(".select-menu"),
      Number(option.dataset.optionIndex),
    );
});

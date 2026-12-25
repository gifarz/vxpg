export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>vxpg — Branchable Postgres on Virtax</title>
  <style>
    :root {
      --bg: #0b0d12;
      --panel: #131720;
      --border: #232a38;
      --text: #eef1f7;
      --muted: #8b95a7;
      --accent: #6ee7b7;
      --warn: #fbbf24;
      --info: #60a5fa;
      --danger: #f87171;
      --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace;
      --sans: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--text);
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 16px 24px;
      border-bottom: 1px solid var(--border);
      background: rgba(19, 23, 32, 0.9);
      position: sticky;
      top: 0;
      z-index: 10;
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .badge {
      font-family: var(--mono);
      font-size: 11px;
      padding: 3px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      color: var(--accent);
      background: rgba(110, 231, 183, 0.08);
    }
    main {
      display: grid;
      grid-template-columns: 1.5fr 1fr;
      gap: 16px;
      padding: 20px 24px;
      max-width: 1400px;
      margin: 0 auto;
    }
    @media (max-width: 980px) { main { grid-template-columns: 1fr; } }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
    }
    .card h2 {
      margin: 0 0 12px 0;
      font-size: 13px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .branch-row {
      display: grid;
      grid-template-columns: 1.3fr 0.8fr 0.8fr 1fr auto;
      gap: 10px;
      align-items: center;
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      margin-bottom: 8px;
      background: #0f131b;
    }
    .pill {
      display: inline-block;
      font-family: var(--mono);
      font-size: 11px;
      padding: 2px 8px;
      border-radius: 999px;
      text-transform: uppercase;
    }
    .pill.running { color: var(--accent); background: rgba(110,231,183,.12); }
    .pill.hibernated { color: var(--info); background: rgba(96,165,250,.12); }
    .pill.waking { color: var(--warn); background: rgba(251,191,36,.12); }
    .pill.stopped, .pill.unknown { color: var(--danger); background: rgba(248,113,113,.12); }
    .mono { font-family: var(--mono); font-size: 12px; }
    .muted { color: var(--muted); font-size: 12px; }
    button {
      background: #1d2433;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 5px 10px;
      font-size: 12px;
      cursor: pointer;
    }
    button:hover { border-color: var(--accent); }
    button.primary { background: #14362d; border-color: var(--accent); color: var(--accent); }
    input, select, textarea {
      background: #0b0d12;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 7px 10px;
      font-family: var(--mono);
      font-size: 12px;
      width: 100%;
    }
    .timeline {
      max-height: 280px;
      overflow-y: auto;
      font-family: var(--mono);
      font-size: 12px;
    }
    .ev {
      padding: 6px 8px;
      border-bottom: 1px solid rgba(35,42,56,.6);
      display: flex;
      justify-content: space-between;
      gap: 8px;
    }
    .sql-out {
      margin-top: 8px;
      background: #0b0d12;
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
      font-family: var(--mono);
      font-size: 12px;
      max-height: 220px;
      overflow: auto;
      white-space: pre-wrap;
    }
    svg#dag { width: 100%; height: 190px; background: #0b0d12; border-radius: 8px; border: 1px solid var(--border); }
    .row { display: flex; gap: 8px; margin-bottom: 8px; align-items: center; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <strong style="font-size:18px;letter-spacing:-0.02em">vxpg</strong>
      <span class="badge">Virtax Native Guest Hooks + Host WhoIs</span>
    </div>
    <div class="mono muted" id="conn-info">PG Proxy: :5432</div>
  </header>
  <main>
    <section style="display:flex;flex-direction:column;gap:16px">
      <div class="card">
        <h2>Branch Lineage DAG <span class="muted mono" id="tpl-info"></span></h2>
        <svg id="dag" viewBox="0 0 760 190"></svg>
      </div>
      <div class="card">
        <h2>Branches <button class="primary" onclick="refresh()">Refresh</button></h2>
        <div id="branches"></div>
        <div class="row" style="margin-top:12px">
          <select id="fork-parent"></select>
          <input id="fork-child" placeholder="new-branch-name" />
          <button class="primary" onclick="doFork()">Instant Fork</button>
        </div>
      </div>
      <div class="card">
        <h2>SQL Runner (via Virtax Guest gRPC)</h2>
        <div class="row">
          <select id="sql-branch" style="max-width:180px"></select>
          <input id="sql-input" value="SELECT * FROM _vxpg_lineage ORDER BY id DESC LIMIT 10;" />
          <button class="primary" onclick="runSQL()">Run</button>
        </div>
        <div class="sql-out" id="sql-out">Ready.</div>
      </div>
    </section>
    <section style="display:flex;flex-direction:column;gap:16px">
      <div class="card">
        <h2>Live TLS+SCRAM Traffic Shadowing</h2>
        <div class="row">
          <select id="shadow-source"></select>
          <span class="muted mono">-&gt;</span>
          <select id="shadow-candidate"></select>
          <button class="primary" onclick="startShadowUi()">Start</button>
          <button onclick="stopShadowUi()">Stop</button>
        </div>
        <div id="shadow-status" class="muted mono">No active shadow session.</div>
      </div>
      <div class="card">
        <h2>Live Proxy &amp; Lifecycle Events</h2>
        <div class="timeline" id="events"></div>
      </div>
      <div class="card">
        <h2>Host Service Verified WhoIs Events <button onclick="loadHooks()">Load</button></h2>
        <div class="timeline" id="hooks"><div class="muted">Click Load to fetch from 169.254.169.254/events</div></div>
      </div>
    </section>
  </main>
  <script>
    const $ = (id) => document.getElementById(id);
    function esc(v) {
      return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
    }
    async function api(path, body) {
      const r = await fetch(path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined);
      return r.json();
    }
    function renderDag(tpl, branches) {
      const svg = $("dag");
      const nodes = [];
      const edges = [];
      if (tpl) {
        nodes.push({ id: "__tpl__", label: "PG17 Template", sub: tpl.pinned ? "PINNED" : "POINT", x: 90, y: 95, color: "#a78bfa" });
      }
      const roots = branches.filter((b) => !b.parentBranch);
      const childrenOf = (name) => branches.filter((b) => b.parentBranch === name);
      let yCursor = 40;
      const place = (b, depth, parentX, parentY) => {
        const x = 260 + depth * 170;
        const y = yCursor;
        yCursor += 56;
        const color = b.lastPhase === "running" ? "#6ee7b7" : b.lastPhase === "hibernated" ? "#60a5fa" : "#fbbf24";
        nodes.push({ id: b.name, label: b.name, sub: b.lastPhase.toUpperCase() + (b.forkMs ? " · " + b.forkMs + "ms" : ""), x, y, color });
        if (parentX !== null) edges.push({ x1: parentX + 58, y1: parentY, x2: x - 58, y2: y });
        for (const c of childrenOf(b.name)) place(c, depth + 1, x, y);
      };
      for (const r of roots) place(r, 0, tpl ? 90 : null, tpl ? 95 : null);
      const height = Math.max(190, yCursor + 20);
      svg.setAttribute("viewBox", "0 0 760 " + height);
      svg.innerHTML =
        edges.map((e) => \`<path d="M\${e.x1},\${e.y1} C\${(e.x1+e.x2)/2},\${e.y1} \${(e.x1+e.x2)/2},\${e.y2} \${e.x2},\${e.y2}" stroke="#334155" stroke-width="2" fill="none"/>\`).join("") +
        nodes.map((n) => \`<g transform="translate(\${n.x},\${n.y})">
          <rect x="-58" y="-20" width="116" height="40" rx="8" fill="#131720" stroke="\${n.color}" stroke-width="1.5"/>
          <text x="0" y="-2" text-anchor="middle" fill="#eef1f7" font-family="ui-monospace,monospace" font-size="12" font-weight="600">\${esc(n.label)}</text>
          <text x="0" y="12" text-anchor="middle" fill="\${n.color}" font-family="ui-monospace,monospace" font-size="9">\${esc(n.sub)}</text>
        </g>\`).join("");
    }
    async function refresh() {
      const s = await api("/api/state");
      $("conn-info").textContent = "PG Proxy: 127.0.0.1:" + s.pgPort;
      $("tpl-info").textContent = s.template ? s.template.pointId + (s.template.pinned ? " (pinned)" : "") : "not initialized";
      const list = $("branches");
      list.innerHTML = s.branches.map((b) => \`<div class="branch-row">
        <div><strong>\${esc(b.name)}</strong><div class="muted mono">\${esc(b.machineId)}</div></div>
        <div><span class="pill \${esc(b.lastPhase)}">\${esc(b.lastPhase)}</span></div>
        <div class="mono muted">\${esc(b.activeConnections)} conn · \${esc(b.memoryMiB)}MiB</div>
        <div class="mono muted">LSN \${esc(b.lastLsn || "-")}</div>
        <div style="display:flex;gap:4px">
          \${b.lastPhase === "running" ? \`<button data-action="hibernate" data-branch="\${esc(b.name)}">Hibernate</button>\` : \`<button data-action="wake" data-branch="\${esc(b.name)}">Wake</button>\`}
          \${b.name !== "main" ? \`<button class="primary" data-action="promote" data-branch="\${esc(b.name)}">Promote</button>\` : ""}
          <button data-action="rollback" data-branch="\${esc(b.name)}">Rollback</button>
        </div>
      </div>\`).join("") || '<div class="muted">No branches yet.</div>';
      const opts = s.branches.map((b) => \`<option value="\${esc(b.name)}">\${esc(b.name)}</option>\`).join("");
      const prevParent = $("fork-parent").value;
      const prevSql = $("sql-branch").value;
      const prevShSrc = $("shadow-source").value;
      const prevShCand = $("shadow-candidate").value;
      $("fork-parent").innerHTML = opts;
      $("sql-branch").innerHTML = opts;
      $("shadow-source").innerHTML = opts;
      $("shadow-candidate").innerHTML = opts;
      if (prevParent) $("fork-parent").value = prevParent;
      if (prevSql) $("sql-branch").value = prevSql;
      if (prevShSrc) $("shadow-source").value = prevShSrc;
      if (prevShCand) $("shadow-candidate").value = prevShCand;
      renderShadows(s.shadows || []);
      renderDag(s.template, s.branches);
    }
    function renderShadows(shadows) {
      const box = $("shadow-status");
      if (!shadows.length) {
        box.innerHTML = '<div class="muted">No shadow session recorded.</div>';
        return;
      }
      box.innerHTML = shadows.map((sh) => \`<div style="border:1px solid var(--border);border-radius:8px;padding:10px;margin-top:6px;background:#0f131b">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>\${esc(sh.sourceBranch)} -&gt; \${esc(sh.candidateBranch)}</strong>
          <span class="pill \${sh.active ? "running" : "stopped"}">\${sh.active ? "SHADOWING" : "STOPPED"}</span>
        </div>
        <div class="muted mono" style="margin-top:4px">
          replayed=\${esc(sh.replayedQueries)} · errDiv=\${esc(sh.errorDivergences)} · hashDiv=\${esc(sh.checksumDivergences)} · p95=\${esc(sh.primaryLatencyMs.p95)}ms/\${esc(sh.shadowLatencyMs.p95)}ms (\${esc(sh.p95Ratio)}x) · drop=\${esc(sh.droppedForBackpressure)}
        </div>
      </div>\`).join("");
    }
    async function startShadowUi() {
      const source = $("shadow-source").value;
      const candidate = $("shadow-candidate").value;
      if (!source || !candidate || source === candidate) return;
      await api("/api/shadow/start", { source, candidate });
      refresh();
    }
    async function stopShadowUi() {
      const source = $("shadow-source").value;
      if (!source) return;
      await api("/api/shadow/stop", { source });
      refresh();
    }
    async function doFork() {
      const parent = $("fork-parent").value;
      const child = $("fork-child").value.trim();
      if (!parent || !child) return;
      await api("/api/branch", { parent, child });
      $("fork-child").value = "";
      refresh();
    }
    async function doHibernate(branch) { await api("/api/hibernate", { branch }); refresh(); }
    async function doWake(branch) { await api("/api/wake", { branch }); refresh(); }
    async function doRollback(branch) { await api("/api/rollback", { branch }); refresh(); }
    async function doPromote(source) {
      if (!confirm('Promote branch "' + source + '" to main? Current main will be archived and a pre-promote safety Point will be captured.')) return;
      await api("/api/promote", { source, target: "main" });
      refresh();
    }
    async function runSQL() {
      const branch = $("sql-branch").value;
      const sql = $("sql-input").value;
      $("sql-out").textContent = "Running...";
      const res = await api("/api/sql", { branch, sql });
      $("sql-out").textContent = JSON.stringify(res, null, 2);
    }
    $("branches").addEventListener("click", (ev) => {
      const btn = ev.target.closest("button[data-action]");
      if (!btn) return;
      const action = btn.dataset.action;
      const branch = btn.dataset.branch;
      if (!branch) return;
      if (action === "hibernate") doHibernate(branch);
      else if (action === "wake") doWake(branch);
      else if (action === "promote") doPromote(branch);
      else if (action === "rollback") doRollback(branch);
    });
    async function loadHooks() {
      const d = await api("/api/hooks");
      const list = d.events || [];
      $("hooks").innerHTML = list.slice().reverse().map((e) => \`<div class="ev">
        <span><strong>\${esc(e.verifiedMachineName || e.verifiedMachineId)}</strong> · \${esc(e.moment)}</span>
        <span class="muted">\${esc(e.lsn || "")} \${e.durationMs ? e.durationMs.toFixed(1)+"ms" : ""}</span>
      </div>\`).join("") || '<div class="muted">No verified hook events yet.</div>';
    }
    const es = new EventSource("/api/events");
    es.onmessage = (m) => {
      const e = JSON.parse(m.data);
      const row = document.createElement("div");
      row.className = "ev";
      row.innerHTML = \`<span>[\${esc(e.type)}] \${esc(e.detail)}</span><span class="muted">\${esc(new Date(e.at).toLocaleTimeString())}</span>\`;
      $("events").prepend(row);
      if (["wake-done","auto-hibernate","branch","rollback","promote","shadow-start","shadow-stop","shadow-divergence","shadow-gate-blocked"].includes(e.type)) refresh();
    };
    refresh();
  </script>
</body>
</html>`;
}

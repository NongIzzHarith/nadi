// Nadi rescue server: the device posts live motion status here, the Nadi voice
// agent reads it through an MCP tool, and a ranger watches it on a live dashboard.
// No dependencies: node server.mjs  (PORT defaults to 8787)
import http from "node:http";
import fs from "node:fs";
import os from "node:os";

// OpenAI key: env, else the file Harith keeps it in. Never logged.
function loadKey() {
  if (process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY;
  try {
    const t = fs.readFileSync(`${os.homedir()}/Documents/TM RND/ai-interview/.env`, "utf8");
    return (t.match(/^OPENAI_API_KEY=(.*)$/m) || [])[1]?.trim().replace(/^["']|["']$/g, "");
  } catch { return undefined; }
}
const OPENAI_KEY = loadKey();
const VISION_MODEL = process.env.VISION_MODEL || "gpt-4o-mini";

// ---- Mata: vision for a blind walker ----
const mata = { frame: null, frameAt: null, alert: "CLEAR", say: "", description: "", hazards: [], analyzedAt: null, busy: false, log: [] };
const VISION_PROMPT = `You are the eyes of a blind person walking in Malaysia. This photo is from a camera worn on their chest, facing where they walk.
Return ONLY JSON: {"alert":"AHEAD|LEFT|RIGHT|CLEAR","say":"...","description":"...","hazards":["..."]}
- alert: AHEAD if something within about 2 metres blocks the straight path (pole, wall, person, parked motorbike, step down, open drain/longkang, hole, stairs, car). LEFT or RIGHT if the hazard is close but to that side. CLEAR otherwise.
- say: at most 8 words, in Bahasa Melayu, telling them what to do (e.g. "Tiang depan, ke kanan sikit").
- description: 1 to 2 calm sentences in simple English describing the scene, nearest things first, with rough distances and clock directions.
- hazards: short list of hazards seen.`;

async function analyze(jpeg, detail) {
  if (!OPENAI_KEY) return { alert: "CLEAR", say: "", description: "Vision is not configured on the server.", hazards: [] };
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${OPENAI_KEY}` },
    body: JSON.stringify({
      model: VISION_MODEL,
      response_format: { type: "json_object" },
      max_tokens: 200,
      messages: [{ role: "user", content: [
        { type: "text", text: VISION_PROMPT },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${jpeg.toString("base64")}`, detail } },
      ] }],
    }),
  });
  if (!r.ok) throw new Error(`vision ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = JSON.parse((await r.json()).choices[0].message.content);
  const alert = ["AHEAD", "LEFT", "RIGHT", "CLEAR"].includes(j.alert) ? j.alert : "CLEAR";
  return { alert, say: j.say || "", description: j.description || "", hazards: Array.isArray(j.hazards) ? j.hazards : [] };
}

function mataSummary() {
  if (!mata.analyzedAt) return "No camera view yet. Ask the user to turn on walk mode (left touch pad) or press the right touch pad to look.";
  const age = Math.round((Date.now() - mata.analyzedAt) / 1000);
  return `View from ${age} seconds ago: ${mata.description} Hazards: ${mata.hazards.join(", ") || "none"}. Path status: ${mata.alert}.${age > 15 ? " This view is old; tell the user to press the right touch pad for a fresh look." : ""}`;
}

const PORT = Number(process.env.PORT || 8787);
function freshState() {
  return {
    updatedAt: null,
    device: null,          // last raw status from the device
    cprStartedAt: null,
    fallDetectedAt: null,
    totalPushes: 0,
    bpmSum: 0,
    bpmCount: 0,
    pauseStartedAt: null,
    totalPausedMs: 0,
    longestPauseMs: 0,
    pauseCount: 0,
    log: [],               // handover timeline
    photo: null,           // latest scene JPEG from the device camera
    photoAt: null,
    snapRequested: false,
    handoff: null,         // { generatedAt, source, bullets: string[] }
    handoffBusy: false,
  };
}
const state = freshState();

const now = () => new Date();
const hhmmss = (d) => d.toLocaleTimeString("en-GB", { hour12: false, timeZone: "Asia/Kuala_Lumpur" });
const addLog = (text) => {
  state.log.push({ at: now().toISOString(), text });
  if (state.log.length > 200) state.log.shift();
  console.log(`[${hhmmss(now())}] ${text}`);
};

function metricsSnapshot() {
  const tNow = Date.now();
  const activePauseMs = state.pauseStartedAt ? Math.max(0, tNow - state.pauseStartedAt.getTime()) : 0;
  const totalPausedSec = Math.round((state.totalPausedMs + activePauseMs) / 1000);
  const longestPauseSec = Math.round(Math.max(state.longestPauseMs, activePauseMs) / 1000);
  const avgBpm = state.bpmCount ? Math.round(state.bpmSum / state.bpmCount) : null;
  const durationSec = state.cprStartedAt ? Math.max(0, Math.floor((tNow - state.cprStartedAt.getTime()) / 1000)) : 0;
  return { avgBpm, totalPausedSec, longestPauseSec, pauseCount: state.pauseCount, durationSec };
}

function fallbackHandoff(m) {
  const mins = Math.floor(m.durationSec / 60);
  const secs = String(m.durationSec % 60).padStart(2, "0");
  const quality = m.avgBpm == null ? "No compressions recorded yet"
    : m.avgBpm < 100 ? `Average ${m.avgBpm} BPM (below 100–120 target)`
    : m.avgBpm > 120 ? `Average ${m.avgBpm} BPM (above 100–120 target)`
    : `Average ${m.avgBpm} BPM (within 100–120 AHA target)`;
  const trigger = state.fallDetectedAt
    ? `Triggered after fall detected at ${hhmmss(state.fallDetectedAt)}${state.photo ? " (scene photo captured)" : ""}.`
    : "Manual CPR coaching session (no fall alert).";
  return [
    `Duration & Trigger: ${mins}:${secs} elapsed CPR · ${state.totalPushes} total compressions. ${trigger}`,
    `Compression Quality: ${quality}.`,
    `Hands-Off Time: ${m.totalPausedSec}s total idle across ${m.pauseCount} pause(s); longest single interruption ${m.longestPauseSec}s.`,
    `Status for EMS: ${state.device?.cpr_active ? (state.device.paused ? "Compressions currently paused — rescuer alerted." : `CPR active at ${state.device.rate_per_min}/min.`) : "Session ended; ready for paramedic takeover and AED assessment."}`,
  ];
}

async function generateHandoff() {
  if (state.handoffBusy) return state.handoff;
  state.handoffBusy = true;
  const m = metricsSnapshot();
  try {
    if (!OPENAI_KEY) {
      state.handoff = { generatedAt: now().toISOString(), source: "telemetry", bullets: fallbackHandoff(m) };
      return state.handoff;
    }
    const payload = {
      duration_sec: m.durationSec,
      total_pushes: state.totalPushes,
      avg_bpm: m.avgBpm,
      current_bpm: state.device?.rate_per_min ?? null,
      cpr_active: !!state.device?.cpr_active,
      currently_paused: !!state.device?.paused,
      pause_count: m.pauseCount,
      total_hands_off_sec: m.totalPausedSec,
      longest_pause_sec: m.longestPauseSec,
      fall_detected: !!state.fallDetectedAt,
      scene_photo_captured: !!state.photo,
      recent_events: state.log.slice(-10),
    };
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${OPENAI_KEY}` },
      body: JSON.stringify({
        model: VISION_MODEL,
        response_format: { type: "json_object" },
        max_tokens: 240,
        messages: [{
          role: "system",
          content: "You are an emergency EMS handover assistant. Return ONLY JSON {\"bullets\": [\"...\", \"...\", \"...\", \"...\"]} with exactly 4 crisp clinical bullets for arriving paramedics: 1) Total CPR duration, push count & trigger (fall/manual), 2) Compression quality (average BPM vs 100-120 target), 3) Hands-off idle time & longest pause, 4) Concise handover note. Use ONLY the provided numbers; never invent vitals or symptoms.",
        }, {
          role: "user",
          content: JSON.stringify(payload),
        }],
      }),
    });
    if (!r.ok) throw new Error(`handoff ${r.status}`);
    const j = JSON.parse((await r.json()).choices[0].message.content);
    const bullets = Array.isArray(j.bullets) && j.bullets.length ? j.bullets.slice(0, 4).map(String) : fallbackHandoff(m);
    state.handoff = { generatedAt: now().toISOString(), source: "ai", bullets };
    addLog("Paramedic handoff summary generated");
    return state.handoff;
  } catch (e) {
    console.log(`[nadi] handoff fallback: ${e.message}`);
    state.handoff = { generatedAt: now().toISOString(), source: "telemetry", bullets: fallbackHandoff(m) };
    return state.handoff;
  } finally {
    state.handoffBusy = false;
  }
}

// Turn each device status into timeline events by comparing with the previous one.
function ingest(s) {
  const prev = state.device || {};
  const t = now();
  if (s.fall_alert && !prev.fall_alert) {
    state.fallDetectedAt = state.fallDetectedAt || t;
    addLog("Fall detected: drop, impact, then no movement");
  }
  if (s.cpr_active && !prev.cpr_active) {
    state.cprStartedAt = state.cprStartedAt || t;
    addLog("CPR started");
  }
  if (s.paused && !prev.paused) {
    state.pauseStartedAt = t;
    state.pauseCount += 1;
    addLog("CPR paused");
  }
  if ((!s.paused || !s.cpr_active) && state.pauseStartedAt) {
    const dur = Math.max(0, t.getTime() - state.pauseStartedAt.getTime());
    state.totalPausedMs += dur;
    if (dur > state.longestPauseMs) state.longestPauseMs = dur;
    state.pauseStartedAt = null;
  }
  if (!s.paused && prev.paused && s.cpr_active) addLog(`CPR resumed at ${s.rate_per_min}/min`);
  if (s.cpr_active && !s.paused && s.rate_per_min > 0) {
    state.bpmSum += s.rate_per_min;
    state.bpmCount += 1;
  }
  if (s.cpr_active && s.pushes > (prev.pushes || 0)) state.totalPushes += s.pushes - (prev.pushes || 0);
  if (!s.cpr_active && prev.cpr_active) {
    addLog(`CPR run ended after ${prev.pushes} pushes`);
    if (state.totalPushes > 0) void generateHandoff();
  }
  state.device = s;
  state.updatedAt = t;
}

function summary() {
  const d = state.device;
  if (!d) return "No data from the Nadi device yet.";
  const m = metricsSnapshot();
  const ageS = Math.round((now() - state.updatedAt) / 1000);
  const parts = [];
  if (ageS > 5) parts.push(`Warning: last device update was ${ageS} seconds ago.`);
  if (d.fall_alert) parts.push("A fall was just detected and the person has not moved since.");
  if (d.cpr_active) {
    const mins = (m.durationSec / 60).toFixed(1);
    const verdict = d.rate_per_min < 100 ? "too slow, target is 100 to 120" : d.rate_per_min > 120 ? "too fast, target is 100 to 120" : "good, within 100 to 120";
    parts.push(`CPR in progress for ${mins} minutes. Current rate ${d.rate_per_min} per minute (${verdict}). ${d.pushes} pushes in this run, ${state.totalPushes} in total.`);
    if (d.paused) parts.push("The rescuer has PAUSED compressions. Tell them to continue immediately.");
  } else if (!d.fall_alert) {
    parts.push(state.totalPushes ? `CPR is not active right now. ${state.totalPushes} pushes done so far.` : "No CPR or fall detected.");
  }
  if (m.avgBpm != null || m.pauseCount > 0) {
    parts.push(`Session clinical stats: average ${m.avgBpm ?? "--"} BPM, ${m.totalPausedSec}s total hands-off time across ${m.pauseCount} pause(s), longest pause ${m.longestPauseSec}s.`);
  }
  const recent = state.log.slice(-6).map((e) => `${hhmmss(new Date(e.at))} ${e.text}`).join("; ");
  if (recent) parts.push(`Recent events: ${recent}.`);
  return parts.join(" ");
}

// ---- Minimal MCP (streamable HTTP, JSON responses) ----
const TOOLS = [{
  name: "describe_surroundings",
  description: "What the blind user's chest camera currently sees: scene description, hazards with rough distance and direction, and whether the path ahead is clear. Call this whenever the user asks what is around or in front of them, where they are, or whether it is safe to walk.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
}, {
  name: "get_rescue_status",
  description: "Live readings from the Nadi device on the rescuer's hand or the patient's backpack: CPR compression rate, push count, pauses, fall detection and the event timeline. Call this whenever the rescuer asks how they are doing, how long it has been, or what happened.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
}];

function mcp(msg, scope) {
  const tools = scope ? TOOLS.filter((t) => (scope === "mata") === (t.name === "describe_surroundings")) : TOOLS;
  const { id, method } = msg;
  if (id === undefined) return null; // notification
  if (method === "initialize") {
    return { jsonrpc: "2.0", id, result: {
      protocolVersion: msg.params?.protocolVersion || "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "nadi-rescue", version: "0.1.0" },
    } };
  }
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools } };
  if (method === "tools/call") {
    if (!tools.some((t) => t.name === msg.params?.name)) {
      return { jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool" } };
    }
    if (msg.params?.name === "describe_surroundings") {
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: mataSummary() }] } };
    }
    if (msg.params?.name !== "get_rescue_status") {
      return { jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool" } };
    }
    return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: summary() }] } };
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
}

const readBody = (req) => new Promise((resolve) => {
  let b = ""; req.on("data", (c) => { b += c; if (b.length > 1e6) req.destroy(); }); req.on("end", () => resolve(b));
});
const send = (res, code, body, type = "application/json") => {
  res.writeHead(code, { "content-type": type, "access-control-allow-origin": "*" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (req.method === "POST" && url.pathname === "/status") {
      ingest(JSON.parse(await readBody(req)));
      const snap = state.snapRequested;
      if (snap) state.snapRequested = false;
      return send(res, 200, snap ? { ok: true, snap: true } : { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/snap") {
      state.snapRequested = true;
      addLog("Scene photo requested from Ranger View");
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/photo") {
      const chunks = []; for await (const c of req) chunks.push(c);
      state.photo = Buffer.concat(chunks); state.photoAt = now();
      addLog(`Scene photo received (${Math.round(state.photo.length / 1024)} KB)`);
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/frame") {
      const chunks = []; for await (const c of req) chunks.push(c);
      const jpeg = Buffer.concat(chunks);
      mata.frame = jpeg; mata.frameAt = Date.now();
      const look = url.searchParams.get("look") === "1";
      if (mata.busy && !look) return send(res, 200, mata.alert, "text/plain");   // keep the walk loop moving
      mata.busy = true;
      const t0 = Date.now();
      try {
        const v = await analyze(jpeg, look ? "high" : "low");
        Object.assign(mata, v, { analyzedAt: Date.now() });
        const line = `${v.alert}${v.say ? " · " + v.say : ""} (${Date.now() - t0} ms)`;
        mata.log.push({ at: new Date().toISOString(), text: line }); if (mata.log.length > 100) mata.log.shift();
        console.log(`[mata] ${line}`);
        return send(res, 200, v.alert, "text/plain");
      } catch (e) {
        console.log(`[mata] vision error: ${e.message}`);
        return send(res, 200, "CLEAR", "text/plain");
      } finally { mata.busy = false; }
    }
    if (url.pathname === "/mata/frame.jpg") {
      if (!mata.frame) return send(res, 404, { error: "no frame" });
      res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" }); return res.end(mata.frame);
    }
    if (url.pathname === "/mata/state") { const { frame, ...rest } = mata; return send(res, 200, { ...rest, summary: mataSummary() }); }
    if (url.pathname === "/mata") return send(res, 200, MATA_PAGE, "text/html; charset=utf-8");
    if (url.pathname === "/photo.jpg") {
      if (!state.photo) return send(res, 404, { error: "no photo yet" });
      res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" }); return res.end(state.photo);
    }
    const mcpScope = { "/mcp": null, "/nadi/mcp": "nadi", "/mata/mcp": "mata" };
    if (url.pathname in mcpScope) {
      const scope = mcpScope[url.pathname];
      if (process.env.NADI_MCP_KEY && url.searchParams.get("key") !== process.env.NADI_MCP_KEY) return send(res, 401, { error: "bad key" });
      if (req.method === "GET") return send(res, 405, { error: "Use POST" });
      if (req.method === "DELETE") return send(res, 200, {});
      const body = JSON.parse(await readBody(req));
      const out = Array.isArray(body) ? body.map((m) => mcp(m, scope)).filter(Boolean) : mcp(body, scope);
      if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202); return res.end(); }
      return send(res, 200, out);
    }
    if (req.method === "POST" && url.pathname === "/api/handoff") {
      const h = await generateHandoff();
      return send(res, 200, h);
    }
    if (req.method === "POST" && url.pathname === "/api/reset") {
      Object.assign(state, freshState());
      return send(res, 200, { ok: true });
    }
    if (url.pathname === "/api/state") {
      const { photo, ...rest } = state;
      return send(res, 200, { ...rest, metrics: metricsSnapshot(), hasPhoto: !!photo, summary: summary() });
    }
    if (url.pathname === "/") return send(res, 200, DASHBOARD, "text/html; charset=utf-8");
    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 400, { error: String(e.message || e) });
  }
});
server.listen(PORT, () => console.log(`Nadi server on http://localhost:${PORT}  (dashboard /, device POST /status, MCP /mcp)`));

const DASHBOARD = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Nadi Ranger View</title>
<style>
:root{--bg:#0f1716;--panel:#162120;--fg:#e4eeec;--muted:#93a7a4;--ok:#2cc4b3;--warn:#f2b84b;--bad:#ff6b57}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;padding:24px max(16px,env(safe-area-inset-left))}
.top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:20px}
h1{margin:0 0 4px;font-size:22px}.sub{color:var(--muted);margin:0}
.actions{display:flex;gap:10px;align-items:center}
button{background:#1f3330;color:#d6f5ef;border:1px solid #2d554f;border-radius:10px;padding:9px 14px;font:600 14px system-ui,sans-serif;cursor:pointer}
button:hover{background:#274440}button.primary{background:#0d9488;border-color:#2dd4bf;color:#05221f}button.primary:hover{background:#14b8a6}
button:disabled{opacity:.55;cursor:wait}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:14px;margin-bottom:18px}
.card{background:var(--panel);border-radius:12px;padding:18px;border:1px solid #223230}.k{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.08em;font-weight:600}
.v{font-size:40px;font-weight:700;font-variant-numeric:tabular-nums;margin-top:4px}.v small{font-size:15px;color:var(--muted);font-weight:400}
.pill{display:inline-block;padding:4px 12px;border-radius:999px;font-weight:600;font-size:14px}
.ok{background:#2cc4b333;color:var(--ok)}.warn{background:#f2b84b33;color:var(--warn)}.bad{background:#ff6b5733;color:var(--bad)}
.handoff{border-color:#2cc4b355;background:linear-gradient(135deg,#132624,#162120);margin-bottom:18px}
.handoff-head{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:10px}
.handoff ul{margin:8px 0 0;padding-left:20px}.handoff li{margin:6px 0;color:#e6f4f1;line-height:1.45}
.mini-stats{display:flex;gap:18px;flex-wrap:wrap;margin-top:6px;font-size:14px;color:var(--muted)}.mini-stats b{color:var(--fg)}
ol{list-style:none;padding:0;margin:0}li{padding:8px 0;border-bottom:1px solid #2a3a38;font-variant-numeric:tabular-nums}li b{color:var(--muted);font-weight:500;margin-right:10px}
</style></head><body>
<div class="top">
 <div><h1>Nadi Ranger View</h1><p class="sub" id="age">Waiting for device...</p></div>
 <div class="actions">
  <button class="primary" id="btnHandoff" onclick="genHandoff()">Generate Paramedic Handoff</button>
  <button onclick="resetSession()">Reset Session</button>
 </div>
</div>
<div class="grid">
 <div class="card"><div class="k">Status</div><div class="v" style="font-size:24px;margin-top:10px"><span id="status" class="pill warn">No data</span></div></div>
 <div class="card"><div class="k">Compression rate</div><div class="v"><span id="rate">--</span> <small>/min (100–120)</small></div></div>
 <div class="card"><div class="k">Pushes</div><div class="v"><span id="pushes">0</span> <small>total</small></div></div>
 <div class="card"><div class="k">CPR time</div><div class="v"><span id="dur">0:00</span></div></div>
</div>
<div class="card handoff">
 <div class="handoff-head">
  <div><div class="k">Automated Paramedic Handoff Summary</div><div class="mini-stats"><span>Avg BPM: <b id="avgBpm">--</b></span><span>Hands-off: <b id="pausedSec">0s</b></span><span>Longest pause: <b id="longestPause">0s</b></span></div></div>
  <span id="handoffBadge" class="pill ok" style="display:none"></span>
 </div>
 <ul id="handoffBullets"></ul>
 <p id="handoffEmpty" class="sub" style="margin-top:6px">Auto-generates when a CPR run ends, or click "Generate Paramedic Handoff" anytime.</p>
</div>
<div class="grid" style="grid-template-columns:minmax(0,1fr) minmax(0,1fr)"><div class="card"><div class="handoff-head"><div class="k">Scene photo</div><button id="btnSnap" onclick="takePhoto()">Take Scene Photo</button></div><img id="photo" alt="No photo yet" style="width:100%;border-radius:8px;display:none"><p id="nophoto" class="sub">No photo yet. Click "Take Scene Photo" or trigger a fall alert.</p></div><div class="card"><div class="k" style="margin-bottom:8px">Handover timeline</div><ol id="log"></ol></div></div>
<script>
const $=id=>document.getElementById(id);
const esc=s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;');
async function takePhoto(){
 const b=$('btnSnap'); b.disabled=true; b.textContent='Capturing...';
 try{ await fetch('/api/snap',{method:'POST'}); }
 finally{ setTimeout(()=>{ b.disabled=false; b.textContent='Take Scene Photo'; }, 5000); }
}
async function genHandoff(){
 const b=$('btnHandoff'); b.disabled=true; b.textContent='Generating...';
 try{ await fetch('/api/handoff',{method:'POST'}); await tick(); }
 finally{ b.disabled=false; b.textContent='Generate Paramedic Handoff'; }
}
async function resetSession(){
 await fetch('/api/reset',{method:'POST'}); window.__pa=null; $('photo').style.display='none'; $('nophoto').style.display='block'; await tick();
}
async function tick(){
 try{
  const s=await (await fetch('/api/state')).json(); const d=s.device; const m=s.metrics||{};
  $('avgBpm').textContent=m.avgBpm!=null?m.avgBpm+' /min':'--';
  $('pausedSec').textContent=(m.totalPausedSec||0)+'s';
  $('longestPause').textContent=(m.longestPauseSec||0)+'s';
  if(d){
   const age=Math.round((Date.now()-new Date(s.updatedAt))/1000);
   $('age').textContent= age>5 ? 'Device offline for '+age+'s' : 'Live from device';
   let cls='ok',txt='Standing by';
   if(d.fall_alert){cls='bad';txt='FALL DETECTED'} else if(d.cpr_active&&d.paused){cls='bad';txt='CPR PAUSED'}
   else if(d.cpr_active){const r=d.rate_per_min;cls=r>=100&&r<=120?'ok':'warn';txt=r<100?'CPR: too slow':r>120?'CPR: too fast':'CPR: good'}
   $('status').className='pill '+cls;$('status').textContent=txt;
   $('rate').textContent=d.cpr_active?d.rate_per_min:'--';$('pushes').textContent=s.totalPushes;
   const sec=m.durationSec||0;$('dur').textContent=Math.floor(sec/60)+':'+String(sec%60).padStart(2,'0');
  } else {
   $('age').textContent='Waiting for device...';$('status').className='pill warn';$('status').textContent='No data';
   $('rate').textContent='--';$('pushes').textContent='0';$('dur').textContent='0:00';
  }
  if(s.handoff&&s.handoff.bullets&&s.handoff.bullets.length){
   $('handoffBullets').innerHTML=s.handoff.bullets.map(b=>'<li>'+esc(b)+'</li>').join('');
   $('handoffEmpty').style.display='none';
   $('handoffBadge').style.display='inline-block';
   $('handoffBadge').textContent=s.handoff.source==='ai'?'AI Clinical Summary':'Telemetry Summary';
  } else {
   $('handoffBullets').innerHTML='';$('handoffEmpty').style.display='block';$('handoffBadge').style.display='none';
  }
  if(s.hasPhoto&&s.photoAt!==window.__pa){window.__pa=s.photoAt;$('photo').src='/photo.jpg?'+Date.now();$('photo').style.display='block';$('nophoto').style.display='none'}
  $('log').innerHTML=s.log.slice().reverse().map(e=>'<li><b>'+new Date(e.at).toLocaleTimeString('en-GB',{hour12:false})+'</b>'+esc(e.text)+'</li>').join('');
 }catch(e){$('age').textContent='Server unreachable'}
}
setInterval(tick,1000);tick();
</script></body></html>`;

const MATA_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Mata Live View</title>
<style>
:root{--bg:#0e1116;--panel:#171c24;--fg:#e8edf3;--muted:#9aa6b5;--ok:#4cc3ff;--warn:#f2b84b;--bad:#ff6b57}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;padding:24px max(16px,env(safe-area-inset-left))}
h1{margin:0 0 4px;font-size:22px}.sub{color:var(--muted);margin:0 0 18px}
.grid{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr);gap:16px}@media(max-width:800px){.grid{grid-template-columns:1fr}}
.card{background:var(--panel);border-radius:12px;padding:18px;min-width:0}img{width:100%;border-radius:8px;display:block}
.k{color:var(--muted);font-size:13px;text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px}
.alert{font-size:40px;font-weight:800}.say{font-size:22px;margin:6px 0 14px}
.CLEAR{color:var(--ok)}.LEFT,.RIGHT{color:var(--warn)}.AHEAD{color:var(--bad)}
ol{list-style:none;padding:0;margin:0;max-height:260px;overflow:auto}li{padding:6px 0;border-bottom:1px solid #263040;font-variant-numeric:tabular-nums;font-size:14px}
</style></head><body>
<h1>Mata Live View</h1><p class="sub" id="age">Waiting for camera...</p>
<div class="grid"><div class="card"><img id="img" alt="Camera view"></div>
<div class="card"><div class="k">Path</div><div id="alert" class="alert CLEAR">--</div><div id="say" class="say"></div>
<div class="k">Scene</div><p id="desc"></p><div class="k">Recent</div><ol id="log"></ol></div></div>
<script>
const $=id=>document.getElementById(id);let last=0;
async function tick(){try{const s=await (await fetch('/mata/state')).json();
if(s.frameAt&&s.frameAt!==last){last=s.frameAt;$('img').src='/mata/frame.jpg?'+last}
if(s.analyzedAt){$('age').textContent='Updated '+Math.round((Date.now()-s.analyzedAt)/1000)+'s ago';
$('alert').textContent=s.alert;$('alert').className='alert '+s.alert;$('say').textContent=s.say;$('desc').textContent=s.description}
$('log').innerHTML=s.log.slice().reverse().map(e=>'<li>'+new Date(e.at).toLocaleTimeString('en-GB',{hour12:false})+' '+e.text.replace(/</g,'&lt;')+'</li>').join('')}catch(e){}}
setInterval(tick,700);tick();
</script></body></html>`;

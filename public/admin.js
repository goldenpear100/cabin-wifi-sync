const $ = (id) => document.getElementById(id);
let snap = { clients: [], eps: 0, history: [], library: [], session: {} };
let mode = "scheduled";

const post = (payload) =>
  fetch("/api/command", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).then((r) => r.json());

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

/* ---------------- 节目下拉 ---------------- */
function fillLibrary(lib) {
  const sel = $("prog");
  const cur = sel.value;
  sel.innerHTML = lib
    .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.title)}${m.kind === "frames" ? "" : "（MP4）"}</option>`)
    .join("");
  if (cur && lib.some((m) => m.id === cur)) sel.value = cur;
}

$("prog").addEventListener("change", () => post({ type: "select", programId: $("prog").value }));
$("rescan").addEventListener("click", async () => {
  const r = await fetch("/api/scan").then((x) => x.json());
  fillLibrary(r.library);
});

/* ---------------- 控制按钮 ---------------- */
$("btnPlay").addEventListener("click", () => post({ type: "play", programId: $("prog").value }));
$("btnStop").addEventListener("click", () => post({ type: "stop" }));
$("btnInsert").addEventListener("click", async () => {
  const r = await post({ type: "insert" });
  if (r && r.ok === false) alert(r.error || "插播未执行（语音广播进行中）");
});
$("btnBcast").addEventListener("click", () => post({ type: "broadcast" }));
$("btnResume").addEventListener("click", () => post({ type: "resume" }));

document.querySelectorAll('input[name="mode"]').forEach((r) =>
  r.addEventListener("change", async () => {
    mode = r.value;
    await post({ type: "mode", mode });
  })
);

const jit = $("jitter");
jit.addEventListener("input", () => ($("jitterVal").textContent = jit.value));
jit.addEventListener("change", () => post({ type: "jitter", jitter: Number(jit.value) }));

$("open3").addEventListener("click", () => {
  for (let i = 0; i < 3; i++) window.open("/", "term" + i, "width=800,height=640");
});

/* ---------------- 实时数据 ---------------- */
const STATIC = new URLSearchParams(location.search).get("static") === "1";
if (STATIC) fetch("/api/state").then((r) => r.json()).then(render);
const es = STATIC ? { addEventListener() {} } : new EventSource("/api/events");
es.addEventListener("hello", (e) => render(JSON.parse(e.data)));
es.addEventListener("stats", (e) => render(JSON.parse(e.data)));

function render(s) {
  snap = s;
  if (s.library && s.library.length && $("prog").options.length !== s.library.length) fillLibrary(s.library);

  const eps = s.eps || 0;
  const big = $("epsBig");
  big.textContent = s.activeCount > 1 ? Math.round(eps) + " ms" : "–";
  big.className = "epval " + (s.activeCount <= 1 ? "" : eps > 40 ? "bad" : eps > 20 ? "warn" : "good");

  const j = $("epsJudge");
  if (s.activeCount <= 1) {
    j.textContent = "至少需要 2 个终端窗口";
    j.className = "epjudge";
  } else if (eps === 0) {
    j.textContent = "所有终端显示同一帧（同步误差 < 40 ms 粒度）";
    j.className = "epjudge good";
  } else if (eps <= 20) {
    j.textContent = "达标（≤ 20 ms）";
    j.className = "epjudge good";
  } else if (eps <= 100) {
    j.textContent = "存在可察觉的错位";
    j.className = "epjudge warn";
  } else {
    j.textContent = "明显失步";
    j.className = "epjudge bad";
  }

  $("cnt").textContent = s.activeCount;
  $("modeNow").textContent = s.session.mode === "scheduled" ? "到点才播" : "收到就播";
  $("leadNow").textContent = ((s.session.lead || 0) / 1000).toFixed(1) + " s";
  $("jitterNow").textContent = (s.session.jitter || 0) + " ms";

  const tb = $("clients");
  if (!s.clients.length) {
    tb.innerHTML = '<tr><td colspan="8" class="empty">暂无终端，点右上角“打开终端窗口”。</td></tr>';
  } else {
    tb.innerHTML = s.clients
      .map((c) => {
        const fresh = (c.age || 0) < 3000;
        const delay = c.delay || 0;
        const ip = c.ip || "";
        const local = !ip || ip.startsWith("127.") || ip === "::1";
        return `<tr class="${fresh ? "" : "stale"}">
        <td><b>#${escapeHtml(c.id)}</b>${c.audio ? ' <span class="pill">有声</span>' : ""}</td>
        <td><span class="tag ${local ? "" : "remote"}">${local ? "本机" : "局域网"}</span>
          <span class="muted">${ip || "—"}</span></td>
        <td>${num(c.theta)} ms</td>
        <td>${num(c.rtt)} ms</td>
        <td>${num(c.skew, true)} ms</td>
        <td>${c.mediaTime != null ? c.mediaTime.toFixed(2) + " s" : "–"}</td>
        <td>${c.mode === "scheduled" ? "到点才播" : "收到就播"}</td>
        <td><button class="mini" data-id="${escapeHtml(c.id)}" data-v="${delay >= 300 ? 0 : 300}">${
          delay >= 300 ? "清除延迟" : "+300ms 延迟"
        }</button></td>
      </tr>`;
      })
      .join("");
    tb.querySelectorAll("button[data-id]").forEach((b) =>
      b.addEventListener("click", () => post({ type: "delay", id: b.dataset.id, delay: Number(b.dataset.v) }))
    );
  }

  drawChart(s.history || []);
}

const num = (v, signed = false) =>
  typeof v === "number" && isFinite(v) ? (signed && v >= 0 ? "+" : "") + v.toFixed(1) : "–";

/* ---------------- 曲线 ---------------- */
function drawChart(hist) {
  const cv = $("chart"), ctx = cv.getContext("2d");
  const W = cv.width, H = cv.height, pad = 34;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = "#0d1730";
  ctx.fillRect(0, 0, W, H);

  const maxY = Math.max(80, ...hist.map((h) => h.eps)) * 1.15;
  ctx.font = "12px Consolas, monospace";
  for (let i = 0; i <= 4; i++) {
    const y = pad + ((H - 2 * pad) * i) / 4;
    ctx.strokeStyle = "rgba(120,170,255,.12)";
    ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(W - 10, y); ctx.stroke();
    ctx.fillStyle = "rgba(150,180,220,.6)";
    ctx.fillText(Math.round(maxY * (1 - i / 4)) + "ms", 2, y + 4);
  }
  const y20 = pad + (H - 2 * pad) * (1 - Math.min(1, 20 / maxY));
  ctx.strokeStyle = "rgba(67,217,163,.85)";
  ctx.setLineDash([6, 4]);
  ctx.beginPath(); ctx.moveTo(pad, y20); ctx.lineTo(W - 10, y20); ctx.stroke();
  ctx.setLineDash([]);

  if (hist.length < 2) return;
  ctx.beginPath();
  hist.forEach((h, i) => {
    const x = pad + ((W - pad - 10) * i) / (hist.length - 1);
    const y = pad + (H - 2 * pad) * (1 - Math.min(1, h.eps / maxY));
    i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  });
  ctx.strokeStyle = "#4ea1ff";
  ctx.lineWidth = 2;
  ctx.stroke();
}

/* ---------------- 一键对比 ---------------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sample(sec) {
  let peak = 0, sum = 0, n = 0;
  const t0 = performance.now();
  while (performance.now() - t0 < sec * 1000) {
    if (snap.activeCount > 1) {
      peak = Math.max(peak, snap.eps || 0);
      sum += snap.eps || 0;
      n++;
    }
    await sleep(200);
  }
  return { peak, avg: n ? sum / n : 0, n };
}

function addLog(scene, r, verdict) {
  const tb = $("logBody");
  if (tb.querySelector(".empty")) tb.innerHTML = "";
  const tr = document.createElement("tr");
  tr.innerHTML = `<td>${scene}</td><td><b>${Math.round(r.peak)} ms</b> / ${r.avg.toFixed(0)} ms</td><td>${verdict}</td>`;
  tb.appendChild(tr);
}

$("autoDemo").addEventListener("click", async () => {
  const btn = $("autoDemo");
  if (snap.activeCount < 2) {
    for (let i = 0; i < 3; i++) window.open("/", "term" + i, "width=800,height=640");
    alert("已打开 3 个终端窗口，等它们加载完成（约 3 秒）后再点一次“一键对比演示”。");
    return;
  }
  btn.disabled = true;

  // 每次演示都重新开始：清掉上一轮结果，避免看起来停在旧结果上
  const tb = $("logBody");
  tb.innerHTML = `<tr><td colspan="3" class="empty">演示进行中，结果会逐步追加在这里…</td></tr>`;

  try {
    btn.textContent = "演示中… ① 收到就播";
    jit.value = 400;
    $("jitterVal").textContent = "400";
    await post({ type: "jitter", jitter: 400 });
    await post({ type: "mode", mode: "immediate" });
    document.querySelector('input[value="immediate"]').checked = true;
    await sleep(300);
    await post({ type: "play" });
    const a = await sample(8);
    addLog("① 抖动 400 ms + 收到就播", a, a.peak > 40 ? "✗ 明显失步" : "同步（网络恰好不抖）");

    btn.textContent = "演示中… ② 到点才播";
    await post({ type: "mode", mode: "scheduled" });
    document.querySelector('input[value="scheduled"]').checked = true;
    await sleep(300);
    await post({ type: "play" });
    const b = await sample(9);
    addLog("② 同样的抖动 + 到点才播", b, b.peak <= 40 ? "✓ 同帧显示" : "仍有偏差，检查窗口是否被最小化");
  } catch (e) {
    tb.innerHTML = `<tr><td colspan="3" class="empty">演示出错：${escapeHtml((e && e.message) || e)}（检查服务是否还在运行）</td></tr>`;
  } finally {
    await post({ type: "jitter", jitter: 0 }).catch(() => {});
    jit.value = 0;
    $("jitterVal").textContent = "0";
    btn.disabled = false;
    btn.textContent = "▶ 再演示一次";
  }
});

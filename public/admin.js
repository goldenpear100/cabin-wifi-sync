const $ = (id) => document.getElementById(id);
let snap = { clients: [], eps: 0, history: [], library: [], session: {} };
const LIMIT = 30;
// 临界值按原始数据判断，避免把 29.99 ms 四舍五入为 30 ms。
function formatMs(value) {
  if (!Number.isFinite(value)) return "–";
  if (value < LIMIT && Number(value.toFixed(1)) >= LIMIT) return "<30 ms";
  return value.toFixed(1) + " ms";
}
function showPeak(id, value, suffix = "") {
  const el = $(id);
  el.textContent = formatMs(value) + suffix;
  el.style.color = value >= LIMIT ? "var(--red)" : "";
}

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
    await post({ type: "mode", mode: r.value });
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

function renderAlignment(s) {
  const { pending: p, release, loop, t0, notReady, alignmentError } = s.session;
  const missing = p ? p.members.filter(id => !p.ready.includes(id)) : (notReady || []);
  const count = "参与比较 " + s.measuredCount + " 台 / 在线 " + s.activeCount + " 台";
  const prefix = loop ? "第 " + loop + " 轮 · " : "";
  const summary = p ? "对齐中 " + p.ready.length + "/" + p.members.length +
    " · 目标 " + p.pos.toFixed(3) + " 秒" :
    release && s.serverNow < t0 ? "已就绪 " + release.ready.length + "/" + release.members.length +
      " · " + ((t0 - s.serverNow) / 1000).toFixed(1) + " 秒后起播" : count;
  const strategy = !s.session.aligned ? "" : s.session.continuous
    ? "连续循环，跨轮不重启 · " : "兼容模式，逐轮对齐 · ";
  $("alignment").textContent = prefix + (alignmentError || strategy + summary);
  $("notReady").textContent = missing.length ? (p ? "未就绪 " : "超时未就绪 ") + missing.join("、") : "";
  $("rounds").innerHTML = (s.rounds || []).slice().reverse().map(r => {
    const continuous = r.reason === "continuous";
    const ready = r.ready || [], missing = r.notReady || [];
    const times = (r.first || []).filter(x => ready.includes(x.id) && Number.isFinite(x.at) && Number.isFinite(x.pos))
      .map(x => x.at - 1000 * (x.pos - r.pos));
    const spread = !continuous && times.length >= 2 && times.length === ready.length
      ? formatMs(Math.max(...times) - Math.min(...times)) : "–";
    const label = {start:"起播", loop:"循环", resume:"恢复", continuous:"连续循环"}[r.reason] || "播放";
    const time = Number.isFinite(r.t0) ? new Date(r.t0).toISOString().slice(11,23) + " UTC" : "–";
    const wait = continuous ? 0 : Math.max(0, ...Object.values(r.waits || {}));
    const prep = continuous ? "–" : formatMs(r.t0 - r.since);
    const ack = continuous ? "–" : `${ready.length}/${r.members.length}` +
      (missing.length ? " · 未就绪 " + escapeHtml(missing.join("、")) : "");
    return `<tr><td>${r.targetLoop} · ${label}${wait ? " · 补偿 " + wait + " ms" : ""}</td>
      <td>${(r.pos ?? 0).toFixed(3)} s</td><td title="${continuous ? "" : escapeHtml(ready.join("、"))}">${ack}</td>
      <td>${time}</td><td>${prep}</td>
      <td>${escapeHtml(spread)}</td><td class="${r.peak >= LIMIT ? "bad" : ""}">${escapeHtml(formatMs(r.peak))}</td></tr>`;
  }).join("");
}

function render(s) {
  renderAlignment(s);
  const online = s.clients.filter(c => c.age < 3000);
  const oldPages = online.filter(c => !c.diagnostic).map(c => "#" + c.id);
  $("diagnosis").textContent = `诊断已接入 ${online.length - oldPages.length}/${online.length} 个在线终端 · 已保留 ${s.diagnosticCount || 0} 条记录` +
    (oldPages.length ? " · 请刷新播放页 " + oldPages.join("、") : "");
  snap = s;
  if (s.library && s.library.length && $("prog").options.length !== s.library.length) fillLibrary(s.library);

  const { eps, complete, summary } = s;
  const big = $("epsBig"), j = $("epsJudge");
  big.textContent = formatMs(eps);
  big.className = "epval " + (!Number.isFinite(eps) ? "" :
    eps >= LIMIT ? "bad" : complete ? "good" : "warn");
  if (!Number.isFinite(eps)) {
    j.textContent = s.activeCount < 2 ? "至少需要 2 个终端窗口" : "等待同期播放数据";
  } else if (!complete) {
    j.textContent = `仅 ${s.measuredCount} 台参与，当前样本不完整`;
  } else {
    j.textContent = eps >= LIMIT ? "当前全员样本超标（≥ 30 ms）" : "当前全员样本低于 30 ms";
  }
  showPeak("peak", summary?.peak);
  showPeak("boundaryPeak", summary?.boundaryPeak, summary?.boundaryFull ? `（${summary.boundaryFull} 点）` : "");
  $("coverage").textContent = summary ? `${summary.full} / ${summary.total - summary.full}` : "–";
  $("over").textContent = summary?.full ? summary.over : "–";
  $("over").style.color = summary?.over ? "var(--red)" : "";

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
        const p = s.session.pending;
        const state = p ? (p.ready.includes(c.id) ? "已就绪" : "未就绪") :
          s.session.notReady?.includes(c.id) ? "未就绪" :
          ({playing:"播放中",ready:"已就绪",buffering:"缓冲中",waiting:"对齐中",paused:"暂停",
            stalled:"停滞",idle:"待机",insert:"插播",broadcast:"广播中"})[c.status];
        const delay = c.delay || 0;
        const ip = c.ip || "";
        const local = !ip || ip.startsWith("127.") || ip === "::1";
        return `<tr class="${fresh ? "" : "stale"}">
        <td><b>#${escapeHtml(c.id)}</b> ${fresh ? escapeHtml(state || "") : "离线"}${c.audio ? ' <span class="pill">有声</span>' : ""}</td>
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

  const valid = h => h.complete && Number.isFinite(h.eps);
  const maxY = Math.max(80, ...hist.filter(valid).map((h) => h.eps)) * 1.15;
  ctx.font = "12px Consolas, monospace";
  for (let i = 0; i <= 4; i++) {
    const y = pad + ((H - 2 * pad) * i) / 4;
    ctx.strokeStyle = "rgba(120,170,255,.12)";
    ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(W - 10, y); ctx.stroke();
    ctx.fillStyle = "rgba(150,180,220,.6)";
    ctx.fillText(Math.round(maxY * (1 - i / 4)) + "ms", 2, y + 4);
  }
  const thresholdY = pad + (H - 2 * pad) * (1 - Math.min(1, LIMIT / maxY));
  ctx.strokeStyle = "rgba(67,217,163,.85)";
  ctx.setLineDash([6, 4]);
  ctx.beginPath(); ctx.moveTo(pad, thresholdY); ctx.lineTo(W - 10, thresholdY); ctx.stroke();
  ctx.setLineDash([]);

  if (!hist.length) return;
  const start = hist[0].t, span = hist.at(-1).t - start;
  ctx.fillStyle = "#4ea1ff";
  ctx.beginPath();
  hist.forEach((h, i) => {
    if (!valid(h)) return;
    const x = pad + (W - pad - 10) * (span ? (h.t - start) / span : 0);
    const y = pad + (H - 2 * pad) * (1 - Math.min(1, h.eps / maxY));
    if (i && valid(hist[i-1]) && h.run === hist[i-1].run && h.t - hist[i-1].t < 900) ctx.lineTo(x, y);
    else ctx.moveTo(x, y);
    ctx.fillRect(x - 1, y - 1, 2, 2);
  });
  ctx.strokeStyle = "#4ea1ff";
  ctx.lineWidth = 2;
  ctx.stroke();
}

/* ---------------- 一键对比 ---------------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 演示直接读取这一轮的服务端采样，避免重复计入同一份 SSE 快照。
async function sample(sec, started) {
  await sleep(sec * 1000);
  const s = await fetch("/api/state", { cache: "no-store" }).then(r => r.json());
  if (s.session.startedAt !== started.startedAt || s.session.mode !== started.mode ||
      s.session.status !== "playing") throw new Error("演示已中断");
  const values = new Map();
  for (const point of s.history) {
    if (point.t >= started.startedAt && point.complete && Number.isFinite(point.eps))
      values.set(point.t, point.eps);
  }
  const n = values.size, samples = [...values.values()];
  return { n, total: s.summary?.total, peak: n ? Math.max(...samples) : null,
    avg: n ? samples.reduce((sum, eps) => sum + eps, 0) / n : null };
}

function addLog(scene, r) {
  const tb = $("logBody");
  if (tb.querySelector(".empty")) tb.innerHTML = "";
  const tr = document.createElement("tr");
  const verdict = !r.n ? "无全员样本" : r.peak >= LIMIT ? "峰值超标" :
    r.n !== r.total ? "有缺样，无法确认全程达标" : "观测峰值低于 30 ms";
  const values = r.n ? `<b>${escapeHtml(formatMs(r.peak))}</b> / ${escapeHtml(formatMs(r.avg))}` : "–";
  tr.innerHTML = `<td>${scene}</td><td>${values}</td><td>${verdict}（${r.n}/${r.total ?? "–"} 点）</td>`;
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
    const startA = await post({ type: "play" });
    const a = await sample(8, startA.session);
    addLog("① 抖动 400 ms + 收到就播", a);

    btn.textContent = "演示中… ② 到点才播";
    await post({ type: "mode", mode: "scheduled" });
    document.querySelector('input[value="scheduled"]').checked = true;
    await sleep(300);
    const startB = await post({ type: "play" });
    const b = await sample(9, startB.session);
    addLog("② 同样的抖动 + 到点才播", b);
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

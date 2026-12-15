/* ============================================================
   终端播放器：时钟同步 + 绝对时刻调度 + 双路渲染（帧序列 / MP4）
   ============================================================ */
const qs = new URLSearchParams(location.search);
const clientId = (qs.get("id") || Math.random().toString(36).slice(2, 5)).toUpperCase();
const $ = (id) => document.getElementById(id);
$("cid").textContent = "#" + clientId;

const imgA = $("fa");
const imgB = $("fb");
const video = $("video");
const video2 = $("video2");

// 待机底板：先显示节目首帧，避免一片黑
imgA.src = "/fallback/program/0030.jpg";
imgA.classList.add("show");

/* ------------------------- 1. 时钟同步 ------------------------- */
const clock = { refPerf: performance.now(), refMaster: 0, drift: 0, theta: 0, theta0: null, rtt: 0, samples: [] };
const masterAt = (perf) => clock.refMaster + (perf - clock.refPerf) * (1 + clock.drift);
const masterNow = () => masterAt(performance.now());

async function syncOnce() {
  const t1 = performance.now();
  let r;
  try {
    r = await fetch("/api/sync?t1=" + t1, { cache: "no-store" }).then((x) => x.json());
  } catch {
    return;
  }
  const t4 = performance.now();
  const rtt = Math.max(0, t4 - t1 - (r.t3 - r.t2));
  const theta = (r.t2 - t1 + (r.t3 - t4)) / 2;
  clock.rtt = rtt;
  clock.theta = theta;
  if (clock.theta0 === null && clock.samples.length >= 5) clock.theta0 = theta;
  clock.samples.push({ mid: (t1 + t4) / 2, theta, rtt });
  while (clock.samples.length > 40) clock.samples.shift();

  // 用“往返延迟最低”的样本来估计时钟：误差上限约为最小 RTT 的一半
  const minRtt = Math.min(...clock.samples.map((s) => s.rtt));
  const good = clock.samples.filter((s) => s.rtt <= Math.max(1, minRtt * 1.8 + 0.8));
  const span = good.length ? good[good.length - 1].mid - good[0].mid : 0;
  if (good.length >= 6 && span > 4000) {
    const n = good.length, origin = good[0].mid;
    const xs = good.map((s) => s.mid - origin);
    const ys = good.map((s) => s.theta - good[0].theta);
    const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
    let num = 0, den = 0;
    for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
    const b = den > 1e-6 ? num / den : 0;
    clock.drift = Math.max(-5e-4, Math.min(5e-4, b));
    const last = good[n - 1];
    clock.refMaster = last.mid + good[0].theta + (my - b * mx) + b * (last.mid - origin);
    clock.refPerf = last.mid;
  } else {
    // 样本还不够做回归时，用 RTT 最小（最可靠）的那次估计，避免被抖动样本带偏
    const best = clock.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    clock.refMaster = best.mid + best.theta;
    clock.refPerf = best.mid;
  }
  if (clock.samples.length >= 3) $("dot").classList.add("ok");
}
(async () => {
  for (let i = 0; i < 10; i++) await syncOnce();
  setInterval(syncOnce, 1000);
})();

/* ------------------------- 2. 会话状态 ------------------------- */
const S = {
  status: "idle", // idle | playing | insert | broadcast
  mode: "scheduled",
  program: null, // {kind:'frames'|'file', ...}
  t0: null,
  insert: null, // {t0, dur, dir, fps, count, duration}
  bcast: null, // {t0, dur, text}
  jitter: 0,
  extraDelay: 0,
  seq: -1,
  mediaTime: 0, // 当前显示的媒体时间（秒）
  skew: 0, // 呈现相位（ms）
  progress: 0, // 帧缓存进度 0~1
  ready: false, // 帧是否已全部缓存
};

// —— 原视频时间线：因插播/广播暂停时冻结，恢复后从同一进度继续 ——
function progTime(now) {
  if (S.t0 == null) return 0;
  const paused = (S.pausedAccum || 0) + (S.pauseStart != null ? now - S.pauseStart : 0);
  return Math.max(0, (now - S.t0 - paused) / 1000);
}

function onSession(s) {
  if (!s || s.seq === S.seq || s.seq < S.seq) return;
  // 模拟网络抖动：指令随机延迟到达
  const d = S.extraDelay + (s.jitter ? Math.random() * s.jitter : 0);
  if (d > 0.5) setTimeout(() => apply(s), d);
  else apply(s);
}

function apply(s) {
  S.seq = s.seq;
  S.mode = s.mode;
  S.jitter = s.jitter || 0;

  if (s.status === "idle") {
    S.status = "idle";
    S.t0 = null;
    S.program = null;
    S.insert = null;
    S.bcast = null;
    video.pause();
    video.removeAttribute("src");
    showHint("已停止");
    return;
  }

  if (s.status === "playing" && s.program && s.program.id !== (S.program && S.program.id)) {
    S.program = s.program;
    prepareProgram(s.program);
  }
  if (s.program) S.program = s.program;

  if (s.status === "playing") {
    S.insert = null;
    S.bcast = null;
    if (s.t0 && s.t0 !== S.t0) {
      // 到点才播：用服务端给的同一个绝对时刻；收到就播：用“现在”（错误示范）
      S.t0 = s.mode === "immediate" ? masterNow() : s.t0;
      S.status = "buffering";
      showHint(s.mode === "immediate" ? "收到就播：立即开始" : "缓冲中，等待统一起播时刻 T0");
    }
  }
  if (s.insert) {
    insDone = false;
    insIdx = -1;
    insHold = null;
    S.insert = {
      ...s.insert,
      dir: (S.program && S.program.insertDir) || "/fallback/insert",
      fps: (S.program && S.program.insertFps) || 25,
      count: (S.program && S.program.insertCount) || 200,
      duration: (S.program && S.program.insertDuration) || 8,
    };
  }
  if (s.bcast) {
    S.bcast = s.bcast;
    // 广播指令一到就立刻停掉插播，不等广播真正开始（避免提前量里闪出插播画面）
    insDone = true;
    insHold = null;
    S.insert = null;
    video2.pause();
    video2.classList.remove("show");
  }
}

function showHint(t) {
  const h = $("hint");
  h.textContent = t;
  h.style.display = "block";
}
function hideHint() { $("hint").style.display = "none"; }

/* ------------------------- 3. 渲染器 ------------------------- */
const frameCache = new Set();
const V = { nextAt: 0, lastSeek: 0, lastRate: 1 };  // MP4 纠偏状态
let curIdx = -1, curDir = "", active = imgA, standby = imgB, renderToken = 0, paintTs = 0;

function frameUrl(dir, idx) { return `${dir}/${String(idx).padStart(4, "0")}.jpg`; }

function preload(dir, idx, count) {
  for (let k = idx; k < idx + 40; k++) {
    const i = k % count;
    const key = dir + i;
    if (frameCache.has(key)) continue;
    frameCache.add(key);
    const im = new Image();
    im.src = frameUrl(dir, i);
  }
}

/* 预取全部帧：播放前先把素材缓存到本地，播放时不再依赖网络，避免卡顿 */
let prefetchToken = 0;
function prefetchAll(p) {
  const token = ++prefetchToken;
  S.progress = 0;
  S.ready = false;
  const total = p.count;
  let next = 0;

  const loadOne = (url) =>
    new Promise((r) => {
      const im = new Image();
      im.onload = im.onerror = () => r();
      im.src = url;
    });

  const worker = async () => {
    for (;;) {
      if (token !== prefetchToken) return;
      const i = next++;
      if (i >= total) return;
      const key = p.dir + i;
      if (!frameCache.has(key)) {
        frameCache.add(key);
        await loadOne(frameUrl(p.dir, i));
      }
      if (token === prefetchToken) S.progress = Math.min(1, (i + 1) / total);
    }
  };

  Promise.all([worker(), worker(), worker(), worker()]).then(() => {
    if (token === prefetchToken) {
      S.ready = true;
      S.progress = 1;
    }
  });
}

async function showFrame(dir, idx, count) {
  const key = dir + idx;
  const url = frameUrl(dir, idx);
  if (!frameCache.has(key)) {
    frameCache.add(key);
    await new Promise((r) => { const im = new Image(); im.onload = r; im.onerror = r; im.src = url; });
  }
  const token = ++renderToken;
  standby.src = url;
  try { await standby.decode(); } catch {}
  if (token !== renderToken) return;
  standby.classList.add("show");
  active.classList.remove("show");
  const t = active; active = standby; standby = t;
  paintTs = performance.now();
  preload(dir, idx + 1, count);
}

function prepareProgram(p) {
  if (p.kind === "file") {
    imgA.classList.remove("show");
    imgB.classList.remove("show");
    video.classList.add("show");
    if (!video.src.endsWith(p.src)) {
      video.src = p.src;
      video.loop = true;
      video.muted = !audio.on;
      playVideo();
    }
  } else {
    video.classList.remove("show");
    video.pause();
    imgA.src = "/fallback/program/0030.jpg";
    imgA.classList.add("show");
  }
  curIdx = -1;
  curDir = "";
  if (p.kind === "frames") {
    if (frameCache.size < p.count) prefetchAll(p); // 已有缓存则不重复下载
  } else {
    frameCache.clear();
  }
}

/* ------------------------- 4. 音频 ------------------------- */
const audio = { ctx: null, on: true, lastBeep: -1, lastTick: -1, duck: false }; // 默认开启声音
let audioBlocked = false; // 浏览器拦截了“带声音自动播放”

// 播放视频；若被浏览器拦截（NotAllowedError），先静音播起来，并提示用户点一下开启声音
function playVideo() {
  if (!video.paused) return;
  const pr = video.play();
  if (!pr || !pr.catch) return;
  pr.catch((e) => {
    if (e && e.name === "NotAllowedError" && audio.on) {
      audioBlocked = true;
      video.muted = true;
      setSound(false);
      showHint("浏览器限制了有声自动播放：点一下屏幕或 🔊 开启声音");
      video.play().catch(() => {});
    }
  });
}

// 全屏 / 沉浸模式（手机、iPad 演示用）
const body = document.body;
$("fs").addEventListener("click", () => body.classList.toggle("immersive"));
document.querySelector(".stage").addEventListener("click", () => {
  if (body.classList.contains("immersive")) body.classList.remove("immersive");
});

// 喇叭：默认开启，点击循环切换（开 → 关 → 开 …）
async function ensureAudioCtx() {
  if (!audio.ctx) audio.ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (audio.ctx.state !== "running") {
    try { await audio.ctx.resume(); } catch {}
  }
}

function setSound(on) {
  audio.on = !!on;
  video.muted = !audio.on;
  video2.muted = !audio.on;
  if (!audio.on) {
    try { speechSynthesis.cancel(); } catch {}
  }
  const btn = $("sound");
  btn.textContent = audio.on ? "🔊 声音" : "🔇 已静音";
  btn.classList.toggle("on", audio.on);
  btn.setAttribute("aria-pressed", String(audio.on));
}

$("sound").addEventListener("click", async () => {
  await ensureAudioCtx();
  const wasBlocked = audioBlocked;
  audioBlocked = false;
  setSound(!audio.on);            // 关 → 开 → 关 …
  if (wasBlocked && audio.on) hideHint();
  if (audio.on && video.src && video.paused && S.status === "playing") playVideo();
});

// 首次点击页面任意位置时，解除浏览器自动播放限制（但不会主动播任何广播内容）
addEventListener("pointerdown", async () => {
  await ensureAudioCtx();
  if (audioBlocked) {
    audioBlocked = false;
    setSound(true);
    hideHint();
  }
  video.muted = !audio.on;
  video2.muted = !audio.on;
  if (audio.on && video.src && video.paused && S.status === "playing") playVideo();
}, { once: true });

const toAudioTime = (m) => audio.ctx.currentTime + (m - masterNow()) / 1000;

function tone(at, freq, dur, gain) {
  if (!audio.ctx || !audio.on) return;
  const c = audio.ctx, o = c.createOscillator(), g = c.createGain();
  o.type = "sine";
  o.frequency.value = freq;
  g.gain.setValueAtTime(0, at);
  g.gain.linearRampToValueAtTime(gain, at + 0.008);
  g.gain.linearRampToValueAtTime(0, at + dur);
  o.connect(g).connect(c.destination);
  o.start(at);
  o.stop(at + dur + 0.03);
}

// 每 5 s 白闪对应一次提示音；每秒一次轻滴答
setInterval(() => {
  if (!audio.on || S.t0 == null) return;
  const p = S.program;
  if (!p || p.kind !== "frames") return;
  const now = masterNow();
  const t = (now - S.t0) / 1000;
  if (t < 0) return;
  const beepEvery = p.beepEverySec || 5;
  const k = Math.floor(t / beepEvery);
  if (k !== audio.lastBeep && t - k * beepEvery < 0.4) {
    audio.lastBeep = k;
    tone(toAudioTime(S.t0 + k * beepEvery * 1000), 1000, 0.12, audio.duck ? 0.08 : 0.28);
  }
  const sec = Math.floor(t);
  if (sec !== audio.lastTick) {
    audio.lastTick = sec;
    tone(toAudioTime(S.t0 + (sec + 1) * 1000), 1600, 0.03, 0.05);
  }
}, 80);

function speak(text) {
  if (!("speechSynthesis" in window)) return;
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "zh-CN";
    u.rate = 1;
    u.volume = 1;
    speechSynthesis.speak(u);
  } catch {}
}

/* ------------------------- 5. 主循环 ------------------------- */


function loop(ts) {
  const now = masterAt(ts || performance.now());
  const p = S.program;

  // 到点起播
  if (S.status === "buffering" && S.t0 != null && now >= S.t0) {
    S.status = "playing";
    hideHint();
    // 起播瞬间给播放器 1.2 秒启动时间：期间不做跳转/纠偏，避免“越纠越卡”
    V.guardUntil = now + 1200;
    V.nextAt = 0;
    V.lastSeek = 0;
    V.lastRate = 1;
  }

  // 插播 / 广播 判定
  const ins = S.insert;
  const bc = S.bcast;
  const bcastActive = bc && now >= bc.t0 && now < bc.t0 + bc.dur;

  // 插播有效时长：有视频用视频真实长度（未知时按 30 秒上限），否则用内置 8 秒
  const insertDurMs = ins ? (ins.media ? (S.insClipDur ? S.insClipDur * 1000 : 30000) : ins.dur) : 0;
  const insertActive =
    !bcastActive && ins && !insDone && now >= ins.t0 && now < ins.t0 + insertDurMs;

  // 广播优先级最高：广播一开始就彻底作废插播（不续播、不排队、不残留画面）
  if (bcastActive && !S.wasBcast) {
    if (ins) {
      insDone = true;
      insHold = null;
      if (ins.media) video2.pause();
      video2.classList.remove("show");
    }
    S.insert = null;
  }
  S.wasBcast = bcastActive;

  // 被插播/广播占用时暂停原视频；结束后从暂停处继续（不跳进度）
  const busy = bcastActive || insertActive;
  if (busy && S.pauseStart == null) {
    S.pauseStart = now;
    if (!video.paused) video.pause();
  } else if (!busy && S.pauseStart != null) {
    S.pausedAccum = (S.pausedAccum || 0) + (now - S.pauseStart);
    S.pauseStart = null;
  }

  if (bcastActive && !audio.duck) duck(true);
  if (!bcastActive && audio.duck) duck(false);

  if (insertActive) {
    if (ins.media) renderInsertVideo(now, ins);
    else renderInsert(now, ins);
  } else if (!bcastActive) {
    if (video2.classList.contains("show")) {
      video2.classList.remove("show");
      video2.pause();
    }
    if (S.status === "playing" && p && S.t0 != null && now >= S.t0) renderProgram(now, p);
    else if (S.status === "idle") showIdle();
  }

  // 统一结算状态：广播 > 插播 > 播放 > 待机
  if (bcastActive) S.status = "broadcast";
  else if (insertActive) S.status = "insert";
  else if (S.status === "broadcast" || S.status === "insert") {
    S.status = S.t0 != null && S.program ? "playing" : "idle";
  }

  // 广播覆盖层
  const bcEl = $("bcast");
  if (bcastActive) {
    bcEl.classList.add("show");
    $("bcastText").textContent = bc.text;
    drawBars(now);
    if (!bc.spoke) { bc.spoke = true; speak(bc.text); }
  } else {
    bcEl.classList.remove("show");
    if (bc && bc.spoke) bc.spoke = false;
  }

  // HUD
  const dTheta = clock.theta0 == null ? 0 : clock.theta - clock.theta0;
  $("theta").textContent = Math.abs(dTheta) > 500 ? "校准中" : dTheta.toFixed(2) + " ms";
  $("rtt").textContent = clock.rtt.toFixed(2) + " ms";
  const ppm = clock.drift * 1e6;
  $("drift").textContent =
    clock.samples.length >= 6 && Math.abs(ppm) < 200 ? ppm.toFixed(1) + " ppm" : "校准中";
  $("skew").textContent = (S.skew >= 0 ? "+" : "") + S.skew.toFixed(1) + " ms";
  $("mt").textContent = S.mediaTime.toFixed(3) + " s";
  $("status").textContent = {
    idle: "待机", buffering: "缓冲中", playing: "同步播放中", insert: "安全插播", broadcast: "广播中",
  }[S.status] || "—";

  requestAnimationFrame(loop);
}

function duck(on) {
  audio.duck = on;
  if (video.src) video.volume = on ? 0.15 : 1;
}

function renderProgram(now, p) {
  const t = progTime(now);   // 暂停/恢复感知：插播、广播期间冻结
  if (p.kind === "frames") {
    const loopT = t % p.duration;
    const idx = Math.min(p.count - 1, Math.floor(loopT * p.fps));

    // 全部缓存完再开始呈现，彻底避免边播边下载导致的卡顿
    if (!S.ready) {
      showHint(`缓冲中 ${Math.round(S.progress * 100)}%（正在缓存素材，完成后自动开始）`);
      S.mediaTime = idx / p.fps;
      return;
    }
    hideHint();

    if (idx !== curIdx || curDir !== p.dir) {
      const prevIdx = curIdx;
      curIdx = idx;
      curDir = p.dir;
      showFrame(p.dir, idx, p.count);
      // 呈现相位 = 当前帧已经显示了多久（0 ~ 一帧时长），循环播放也不会累积
      S.skew = (loopT - idx / p.fps) * 1000;
      if (prevIdx >= 0 && idx !== (prevIdx + 1) % p.count) S.skew = 0; // 跳帧不参与统计
    }
    S.mediaTime = idx / p.fps;
  } else {
    // MP4：以视频自身时钟为准，低频、小幅度纠偏（避免频繁 seek 和速率抖动）
    const dur = video.duration || p.duration || 0;
    if (!dur) return;
    if (video.paused && video.readyState >= 2) playVideo();
    if (video.readyState < 2) return;
    // 浏览器拦截了带声音的自动播放：视频处于暂停，先别纠偏，等用户点一下
    if (video.paused) {
      S.mediaTime = video.currentTime;
      S.skew = 0;
      return;
    }

    const target = t % dur;
    const cur = video.currentTime;
    let err = (cur - target) * 1000; // 正=超前，负=落后
    if (err > dur * 500) err -= dur * 1000; // 循环回绕
    if (err < -dur * 500) err += dur * 1000;

    // 缓冲/加载/定位中：先不纠偏。此时 seek 会打断加载，越纠越卡
    if (video.readyState < 3 || video.seeking) {
      if (!video.classList.contains("show")) video.classList.add("show");
      S.mediaTime = cur;
      S.skew = -err;
      return;
    }

    // 刚起播的前 1.2 秒也不跳，给播放器一点启动时间
    if (now < (V.guardUntil || 0)) {
      if (!video.classList.contains("show")) video.classList.add("show");
      S.mediaTime = cur;
      S.skew = -err;
      return;
    }

    // 每 250 ms 评估一次，按偏差分档纠偏：小偏差不动、中等偏差调速追、大偏差直接对齐
    if (now >= (V.nextAt || 0)) {
      V.nextAt = now + 250;
      const absErr = Math.abs(err);
      if (absErr > 350 && now - (V.lastSeek || 0) > 1500) {
        // 偏差较大：直接跳到正确位置（1.5 秒内最多一次）
        V.lastSeek = now;
        V.nextAt = now + 500; // 跳完等它稳定一下再评估
        video.currentTime = target;
        video.playbackRate = 1;
        V.lastRate = 1;
      } else if (absErr > 60) {
        // 中等偏差：按偏差大小调速，最多 ±5%，尽快追平
        const rate = 1 - Math.max(-0.05, Math.min(0.05, err * 0.00025));
        if (Math.abs(rate - (V.lastRate || 1)) > 0.004) {
          video.playbackRate = rate;
          V.lastRate = rate;
        }
      } else if ((V.lastRate || 1) !== 1) {
        video.playbackRate = 1;
        V.lastRate = 1;
      }
    }
    if (!video.classList.contains("show")) video.classList.add("show");
    S.mediaTime = cur;
    S.skew = -err;
  }
}

function renderInsertVideo(now, ins) {
  const src = ins.media.src;
  const fresh = !video2.src || !video2.src.endsWith(src);
  if (fresh) {
    video2.src = src;
    video2.loop = false;
    video2.currentTime = 0;
  }
  // 被广播打断过：从暂停处继续，而不是按绝对时刻跳
  if (insHold != null) {
    video2.currentTime = insHold;
    insHold = null;
  }
  if (video2.paused) video2.play().catch(() => {});
  // 只在刚开始播的那一刻按绝对时刻对齐一次
  if (fresh && video2.readyState >= 1) {
    const t = (now - ins.t0) / 1000;
    const d = video2.duration || Infinity;
    if (Math.abs(video2.currentTime - t) > 0.5 && t < d) video2.currentTime = t;
  }
  video2.classList.add("show");
  video.classList.remove("show");
  if (!video.paused) video.pause();
  S.status = "insert";
  S.mediaTime = video2.currentTime;
  S.skew = 0;
  $("hint").style.display = "none";
}

let insIdx = -1, insDir = "", insDone = false, insHold = null;
video2.addEventListener("ended", () => { insDone = true; });
video2.addEventListener("loadedmetadata", () => {
  if (isFinite(video2.duration) && video2.duration > 0) S.insClipDur = video2.duration;
});
function renderInsert(now, ins) {
  // 插播时必须把视频层藏起来，否则视频会盖在插播画面上（只有状态栏变化，看不到画面）
  if (video.classList.contains("show") || !video.paused) {
    video.pause();
    video.classList.remove("show");
  }
  const t = (now - ins.t0) / 1000;
  const loopT = Math.max(0, Math.min(ins.duration - 0.001, t));
  const idx = Math.min(ins.count - 1, Math.floor(loopT * ins.fps));
  S.status = "insert";
  if (idx !== insIdx || insDir !== ins.dir) {
    insIdx = idx;
    insDir = ins.dir;
    showFrame(ins.dir, idx, ins.count);
  }
  S.mediaTime = (S.t0 != null ? (now - S.t0) / 1000 : 0);
  S.skew = 0;
  hideHint();
}

function showIdle() {
  if (!S.idleShown) {
    S.idleShown = true;
    showHint("终端已接入，等待控制台起播");
  }
}

function drawBars(now) {
  const el = $("bars");
  const t = now / 1000;
  if (el.childElementCount !== 28) el.innerHTML = "<i></i>".repeat(28);
  [...el.children].forEach((b, i) => {
    const h = 20 + Math.abs(Math.sin(t * 3 + i * 0.6)) * 120;
    b.style.height = h.toFixed(0) + "px";
  });
}

requestAnimationFrame(loop);

// 页面一打开就预取内置测试信号，避免"点起播后才开始下载"
fetch("/fallback/manifest.json")
  .then((r) => r.json())
  .then((m) => {
    const p = m.program;
    if (p && p.count) prefetchAll({ dir: p.dir, count: p.count });
    const ins = m.insert;
    if (ins && ins.count) prefetchAll({ dir: ins.dir, count: ins.count }); // 插播素材也缓存
  })
  .catch(() => {});

/* ------------------------- 6. 事件与上报 ------------------------- */
const STATIC = qs.get("static") === "1";
if (STATIC) { fetch("/api/state").then((r) => r.json()).then(updateEps); }
const es = STATIC ? { addEventListener() {} } : new EventSource("/api/events");
es.addEventListener("hello", (e) => {
  const d = JSON.parse(e.data);
  if (d.session && d.session.seq > 0) apply(d.session);
  updateEps(d);
});
es.addEventListener("command", (e) => onSession(JSON.parse(e.data).session));
es.addEventListener("delay", (e) => {
  const d = JSON.parse(e.data);
  if (d.id === clientId) S.extraDelay = d.delay || 0;
});
es.addEventListener("stats", (e) => updateEps(JSON.parse(e.data)));

function updateEps(snap) {
  const me = (snap.clients || []).find((c) => c.id === clientId);
  if (me) S.delay = me.delay || 0;
  const eps = snap.eps || 0;
  const el = $("eps");
  el.textContent = snap.activeCount > 1 ? Math.round(eps) + " ms" : "–";
  el.className = eps > 40 ? "bad" : eps > 20 ? "warn" : "good";
}

setInterval(() => {
  fetch("/api/report", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: clientId,
      theta: clock.theta0 != null && Math.abs(clock.theta - clock.theta0) <= 500 ? clock.theta - clock.theta0 : 0,
      rtt: clock.rtt,
      skew: S.skew,
      start: S.t0,
      mediaTime: S.mediaTime,
      duration: S.program && S.program.kind === "file" ? (isFinite(video.duration) ? video.duration : 0) : (S.program ? S.program.duration : 0),
      at: masterNow(),
      mode: S.mode,
      delay: S.extraDelay,
      audio: audio.on,
      status: S.status,
      ua: navigator.platform,
    }),
  }).catch(() => {});
}, 250);


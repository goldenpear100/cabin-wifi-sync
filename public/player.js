/* ============================================================
   终端播放器：时钟同步 + 绝对时刻调度 + 双路渲染（帧序列 / MP4）
   ============================================================ */
const qs = new URLSearchParams(location.search);
function getId() {
  const id = qs.get("id");
  if (id && /^[a-z0-9_-]{1,32}$/i.test(id)) return id.toUpperCase();
  const fresh = Math.random().toString(36).slice(2, 8).toUpperCase();
  try {
    const saved = sessionStorage.getItem("terminalId");
    if (saved && performance.getEntriesByType("navigation")[0]?.type === "reload") return saved;
    sessionStorage.setItem("terminalId", fresh);
  } catch {}
  return fresh;
}
const clientId = getId();
const $ = (id) => document.getElementById(id);
$("cid").textContent = "#" + clientId;

const imgA = $("fa");
const imgB = $("fb");
const video = $("video");
const video2 = $("video2");
let movie;
const position = () => movie ? movie.time : video.currentTime;
const duration = () => movie ? movie.period : video.duration;
const progressInClip = () => movie ? movie.time % movie.period : video.currentTime;
function closeMovie() {
  movie?.close();
  movie = null;
}
const startup = PlaybackControl.learner();
const startupKey = () => JSON.stringify([S.program?.id, video.muted]);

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
    const b = Math.max(-5e-4, Math.min(5e-4, den > 1e-6 ? num / den : 0));
    clock.drift = b;
    const last = good[n - 1];
    clock.refMaster = last.mid + good[0].theta + (my - b * mx) + b * (last.mid - origin);
    clock.refPerf = last.mid;
  } else {
    // 样本还不够做回归时，用 RTT 最小（最可靠）的那次估计，避免被抖动样本带偏
    const best = clock.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    clock.drift = 0;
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
  const item = S.bcast || S.insert;
  const current = item ? Math.max(0, Math.min(now, item.t0 + item.dur) - Math.max(S.t0, item.t0)) : 0;
  const paused = S.pausedAccum + current;
  return (S.pos || 0) + Math.max(0, (now - S.t0 - paused - S.baselineMs) / 1000);
}

function onSession(s) {
  if (!s || s.seq <= S.seq || s.seq <= S.queued) return;
  S.queued = s.seq;
  // 模拟网络抖动：指令随机延迟到达
  const d = S.extraDelay + (s.jitter ? Math.random() * s.jitter : 0);
  if (d > 0.5) setTimeout(() => apply(s), d);
  else apply(s);
}

function apply(s) {
  if (s.seq <= S.seq || s.seq < S.queued) return;
  if (S.bcast?.spoke && s.bcast?.t0 !== S.bcast.t0) {
    try { speechSynthesis.cancel(); } catch {}
  }
  const newRun = s.t0 !== S.run;
  S.pausedAccum = s.pausedMs || 0;
  S.seq = s.seq;
  S.run = s.t0;
  S.aligned = s.aligned;
  S.continuous = s.continuous === true;
  if (!S.continuous || s.status === "idle" || (s.pending && S.prep?.seq !== s.pending.seq) || s.hold)
    closeMovie();
  S.baselineMs = s.aligned ? s.baselineMs || 0 : 0;
  S.waitMs = s.aligned && Object.hasOwn(s.release?.waits || {}, clientId) ? s.release.waits[clientId] : 0;
  S.pos = s.pos || 0;
  S.mode = s.mode;
  S.jitter = s.jitter || 0;

  if (newRun || s.status === "idle" || s.pending || s.hold) {
    frameSamples.length = 0;
    S.firstAt = S.firstPos = S.playCalledAt = null;
    S.launch = null;
    S.learn = false;
    S.late = null;
    S.frozen = S.breakAt = null;
    S.t0 = null;
    video.pause();
    S.status = "idle";
    if (!s.pending) S.prep = null;
    S.pauseStart = null;
    S.insert = S.bcast = null;
    S.mediaTime = S.skew = 0;
    video2.pause();
    video2.classList.remove("show");
  }
  if (s.pending) {
    if (S.prep?.seq !== s.pending.seq || (S.continuous && !movie)) {
      S.prep = { ...s.pending, sent: false, next: 0 };
      S.program = s.program;
      prepareProgram(s.program);
    }
    S.status = "preparing";
    S.prep.ready = s.pending.ready;
    S.prep.members = s.pending.members;
    showPreparation();
    return;
  }
  if (s.status === "idle") {
    ++prefetchToken; ++renderToken;
    if (!S.ready) frameCache.clear();
    S.status = "idle";
    S.t0 = null;
    S.program = null;
    S.insert = null;
    S.bcast = null;
    video.pause();
    video.removeAttribute("src");
    video.load();
    showHint(s.alignmentError || "已停止");
    S.idleShown = true;
    return;
  }

  if (newRun && s.t0 && s.program) {
    S.program = s.program;
    if (S.continuous ? !movie : !S.aligned || video.getAttribute("src") !== s.program.src) prepareProgram(s.program);
    S.t0 = !S.aligned && s.mode === "immediate" && clock.samples.length ? masterNow() : s.t0;
    S.status = "buffering";
    S.launch = null;
    if (s.release && s.notReady?.includes(clientId)) {
      S.late = { ...s.release, next: 0 };
    } else if (S.aligned) planLaunch();
    showHint(s.mode === "immediate" ? "收到就播：立即开始" : "缓冲中，等待统一起播时刻 T0");
  }
  if (!s.bcast) S.bcast = null;
  if (!s.insert) S.insert = null;
  else if (S.insert?.t0 === s.insert.t0) S.insert.dur = s.insert.dur;
  else {
    S.insClipDur = 0;
    if (s.insert.media) {
      video2.pause();
      if (video2.getAttribute("src") !== s.insert.media.src) {
        video2.src = s.insert.media.src;
        video2.load();
      } else if (video2.readyState >= 1) {
        S.insClipDur = video2.duration;
        video2.currentTime = 0;
      }
      video2.muted = !audio.on;
    }
    insIdx = -1;
    S.insert = {
      ...s.insert,
      dir: (S.program && S.program.insertDir) || "/fallback/insert",
      fps: (S.program && S.program.insertFps) || 25,
      count: (S.program && S.program.insertCount) || 200,
      duration: (S.program && S.program.insertDuration) || 8,
    };
  }
  if (s.bcast && s.bcast.t0 !== S.bcast?.t0) {
    S.bcast = s.bcast;
    // 广播指令一到就立刻停掉插播，不等广播真正开始（避免提前量里闪出插播画面）
    S.insert = null;
    video2.pause();
    video2.classList.remove("show");
  }
}

function showPreparation() {
  const p = S.prep;
  showHint("第 " + p.targetLoop + " 轮 · 对齐中（" + p.ready.length + "/" + p.members.length + "）");
}

// 只在目标发生变化时定位一次。浏览器设置 currentTime 后会立刻置 seeking。
function atPosition(job) {
  if (S.continuous && (!movie?.ready || movie.error)) return false;
  const local = movie ? movie.local(job) : job.pos;
  if (document.hidden || clock.samples.length < 3 || !video.paused || video.error ||
      (!movie && !Number.isFinite(video.duration)) || video.duration <= local || video.readyState < 1 || video.seeking) return false;
  if (!job.positioned) {
    job.positioned = true;
    // 恢复时即使读数相同也统一 seek，避免部分设备从旧解码队列继续出帧。
    if (job.reason === "resume" || Math.abs(video.currentTime - local) > .001) {
      video.currentTime = local;
      return false;
    }
  }
  if (video.readyState < 3 || Math.abs(video.currentTime - local) > .04) return false;
  const end = Math.min(local + 1, video.duration);
  for (let i = 0; i < video.buffered.length; i++) {
    if (video.buffered.start(i) <= local + .02 && video.buffered.end(i) >= end - .04) return true;
  }
  return false;
}

async function sendReady(p, ready, late = false) {
  p.sending = true;
  try {
    const r = await fetch("/api/ready", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: clientId, seq: p.seq, programId: p.programId,
        pos: position(), duration: duration(), ready, late, continuous:!!movie,
        compatibility:!!movie?.error, startupMs: startup.estimate(startupKey()) }),
    });
    const result = await r.json();
    if (late) {
      if (S.late === p && result.ok) {
        S.late = null;
        planLaunch();
      }
      return;
    }
    if (p !== S.prep) return;
    p.sent = result.ok && ready;
    onSession(result.session);
  } catch {
    p.sent = false;
  } finally {
    p.sending = false;
    p.next = performance.now() + 200;
    if (document.hidden && p.sent && p === S.prep) sendReady(p, false);
  }
}
function checkReady() {
  const p = S.prep;
  if (!p || p.sending || performance.now() < p.next) return;
  if (movie?.error) return sendReady(p, false);
  const ready = atPosition(p);
  if (ready !== p.sent) sendReady(p, ready);
}

// 迟到者选择同一时间轴上稍后的点，暂停定位后等到对应时刻，不从 0 试播。
function planLaunch() {
  const now = masterNow();
  if (!clock.samples.length || !S.t0 || document.hidden) return;
  const seekBudget = Math.max(850, (V.seekEnd - V.seekStart || 0) + 250);
  const planned = S.t0 + S.waitMs;
  const late = now > planned + (movie ? 18 : 40);
  const at = late ? now + seekBudget : planned;
  const job = S.launch = { at, late, pos: late ? progTime(at) : S.pos };
  // 先排程音轨，用预计声卡输出延迟提前启动，让扬声器与 T0 同步。
  if (movie) movie.soundAt(now, job.at, job.pos, audio.on && !document.hidden);
  // 独立定时，避免等待各设备不同相位的下一帧刷新。旧任务通过对象身份失效。
  const wake = () => {
    if (S.launch !== job || S.status !== "buffering" || !S.aligned || document.hidden) return;
    const t = masterNow();
    if (t < job.at) return setTimeout(wake, Math.ceil(job.at - t));
    checkLaunch(t);
  };
  setTimeout(wake, Math.max(0, Math.ceil(at - now)));
}
function checkLaunch(now) {
  if (!S.t0 || document.hidden || S.pauseStart != null) return;
  const item = S.bcast || S.insert;
  if (item && now >= item.t0) return;
  if (S.late) {
    if (!S.late.sending && performance.now() >= S.late.next && atPosition(S.late)) {
      sendReady(S.late, true, true);
    }
    return;
  }
  if (!S.launch) planLaunch();
  const job = S.launch;
  if (!job) return;
  if (!movie && Number.isFinite(video.duration) && job.pos >= video.duration) return;
  if (now > job.at + 40) {
    if (!video.seeking && video.readyState >= 2) {
      traceEvent("replan", now - job.at);
      planLaunch();
    }
    return;
  }
  if (!atPosition(job)) return;
  movie?.soundAt(now, job.at, job.pos, audio.on);
  if (now < job.at) return;
  S.status = "playing";
  S.launch = null;
  S.playCalledAt = masterNow();
  S.learn = !movie && !job.late && !document.hidden;
  startup.begin(startupKey());
  V.decide = PlaybackControl.continuousController();
  V.lastRate = video.playbackRate = 1;
  startMedia(video);
  hideHint();
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) { S.learn = false; movie?.stopSound(); if (movie) video.pause(); }
  else if (movie) {
    if (audio.on && audio.ctx?.state === "suspended") audio.ctx.resume().catch(() => {});
    syncOnce();
  }
  if (S.prep) {
    S.prep.next = 0;
    checkReady();
  }
  if (!document.hidden && S.aligned && S.status === "playing" &&
      (video.paused || Math.abs(position() - progTime(masterNow())) > .04)) {
    video.pause();
    S.status = "buffering";
    planLaunch();
  }
});

video.addEventListener("playing", () => {
  if (!S.aligned || S.firstAt != null || S.status !== "playing") return;
  const run = S.run;
  const mark = (at, pos) => {
    if (S.run !== run || S.firstAt != null || S.status !== "playing") return;
    S.firstAt = at;
    S.firstPos = pos;
  };
  if (video.requestVideoFrameCallback) {
    video.requestVideoFrameCallback((_, frame) => mark(masterAt(frame.expectedDisplayTime), frame.mediaTime + (movie?.offset || 0)));
  } else mark(masterNow(), video.currentTime);
});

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

// 刚发生过一次定位时，用本机的解码耗时估计下一次相邻定位的开销。
// 原生 loop 定位到 0，不把它当作手动回拨。跨圈、缓冲过长或旧样本均不用。
video.addEventListener("seeking", () => {
  V.seekStart = performance.now();
  V.seekFrom = video.currentTime;
  V.seekCost = 0;
});
video.addEventListener("seeked", () => {
  V.seekEnd = performance.now();
  const cost = V.seekEnd - V.seekStart;
  if (V.seekFrom > 0 && cost > 0 && cost < 350) V.seekCost = cost;
});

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
  const token = ++renderToken;
  const key = dir + idx;
  const url = frameUrl(dir, idx);
  if (!frameCache.has(key)) {
    frameCache.add(key);
    await new Promise((r) => { const im = new Image(); im.onload = r; im.onerror = r; im.src = url; });
  }
  if (token !== renderToken) return;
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
  ++renderToken;
  if (p.kind === "file") {
    imgA.classList.remove("show");
    imgB.classList.remove("show");
    video.classList.add("show");
    video.pause();
    V.nextAt = V.lastSeek = V.seekCost = 0;
    V.lastRate = video.playbackRate = 1;
    video.preload = "auto";
    video.loop = !S.aligned;
    video.muted = !!movie || !audio.on;
    if (S.continuous) {
      video.loop = false;
      video.muted = true;
      video.playbackRate = 1;
      try { audio.ctx ||= new (window.AudioContext || window.webkitAudioContext)(); } catch {}
      movie = new ContinuousMovie(video, p.loopAsset, audio.ctx, err => {
        traceEvent("cacheError");
        console.warn("连续缓存失败", err);
        if (!S.prep) showHint("连续缓存失败，请重新统一起播以切换兼容模式");
      });
      if (audio.on && audio.ctx && audio.ctx.state !== "running") {
        needsSound = true;
        setSound(false);
        $("sound").textContent = "🔇 点一下开启声音";
      }
    } else if (video.getAttribute("src") !== p.src) video.src = p.src;
    else if (!S.aligned && video.readyState >= 1) video.currentTime = 0;
  } else {
    video.classList.remove("show");
    video.pause();
    imgA.src = "/fallback/program/0030.jpg";
    imgA.classList.add("show");
  }
  curIdx = -1;
  curDir = "";
  if (p.kind === "frames") {
    if (!S.ready || frameCache.size < p.count) prefetchAll(p); // 已有缓存则不重复下载
  } else {
    ++prefetchToken; S.ready = false; frameCache.clear();
  }
}

/* ------------------------- 4. 音频 ------------------------- */
const audio = { ctx: null, on: true, lastBeep: -1, lastTick: -1, duck: false }; // 默认开启声音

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
  video.muted = !!movie || !audio.on;
  video2.muted = !audio.on;
  if (!audio.on) {
    movie?.stopSound();
    try { speechSynthesis.cancel(); } catch {}
  }
  const btn = $("sound");
  btn.textContent = audio.on ? "🔊 声音" : "🔇 已静音";
  btn.classList.toggle("on", audio.on);
  btn.setAttribute("aria-pressed", String(audio.on));
}

// 每个媒体只允许一个待决 play。浏览器拒绝有声播放时，立即静音再试一次。
const pending = new Set();
let needsSound = false, needsGesture = false;
function startMedia(el) {
  if (!el.paused || pending.has(el) || needsGesture || el.error) return;
  if (el === video && S.aligned && (document.hidden || el.ended || S.status !== "playing" || S.pauseStart != null)) return;
  const src = el.getAttribute("src");
  const current = () => el.getAttribute("src") === src && (el === video
    ? S.status === "playing" && S.pauseStart == null : !!S.insert);
  pending.add(el);
  el.play().catch(async error => {
    if (error.name !== "NotAllowedError" || !current()) return;
    if (!el.muted) {
      needsSound = true;
      setSound(false);
      $("sound").textContent = "🔇 已静音 · 点一下屏幕或喇叭开启声音";
      try { await el.play(); return; }
      catch (e) { if (e.name !== "NotAllowedError" || !current()) return; }
    }
    needsGesture = true;
    showHint("请点按画面继续播放");
  }).finally(() => pending.delete(el));
}

addEventListener("click", e => {
  ensureAudioCtx().catch(() => {});
  if (needsSound || e.target.closest("#sound")) setSound(needsSound || !audio.on);
  needsSound = false;
  if (needsGesture && S.aligned && S.status === "playing") {
    S.status = "buffering";
    planLaunch();
  }
  if (needsGesture) hideHint();
  needsGesture = false;
  if (S.status === "playing" && S.program?.kind === "file") startMedia(video);
  if (S.status === "insert" && S.insert?.media) startMedia(video2);
});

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
  if (!audio.on || !audio.ctx || S.t0 == null) return;
  const p = S.program;
  if (!p || p.kind !== "frames") return;
  const now = masterNow();
  if (S.status !== "playing") return;
  const t = progTime(now);
  const origin = now - t * 1000;
  const beepEvery = p.beepEverySec || 5;
  const k = Math.floor(t / beepEvery);
  if (k !== audio.lastBeep && t - k * beepEvery < 0.4) {
    audio.lastBeep = k;
    tone(toAudioTime(origin + k * beepEvery * 1000), 1000, 0.12, audio.duck ? 0.08 : 0.28);
  }
  const sec = Math.floor(t);
  if (sec !== audio.lastTick) {
    audio.lastTick = sec;
    tone(toAudioTime(origin + (sec + 1) * 1000), 1600, 0.03, 0.05);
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
  if (lastPaint != null) maxPaintGap = Math.max(maxPaintGap, ts - lastPaint);
  lastPaint = ts;
  const now = masterNow();
  const p = S.program;

  // 到点起播
  if (S.status === "preparing") checkReady();
  if (S.status === "buffering" && S.aligned) checkLaunch(now);
  if (!S.aligned && S.status === "buffering" && S.t0 != null && now >= S.t0) {
    S.status = "playing";
    hideHint();
  }

  // 插播 / 广播 判定
  const ins = S.insert;
  const bc = S.bcast;
  const bcastActive = bc && now >= bc.t0 && now < bc.t0 + bc.dur;

  const insertActive = !bcastActive && ins && now >= ins.t0 && now < ins.t0 + ins.dur;

  // 广播优先级最高：广播一开始就彻底作废插播（不续播、不排队、不残留画面）
  if (bcastActive && !S.wasBcast) {
    if (ins) {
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
    movie?.stopSound();
    if (!video.paused) video.pause();
    if (S.aligned && S.status === "playing") {
      S.frozen = progressInClip();
      S.breakAt = (bcastActive ? bc : ins).t0;
    }
  } else if (!busy && S.pauseStart != null) {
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
    if (S.aligned) {
      S.status = "waiting";
      showHint("对齐中，等待统一恢复");
    } else {
      S.status = S.t0 != null && S.program ? (now < S.t0 ? "buffering" : "playing") : "idle";
      if (S.status === "playing") hideHint();
    }
  }

  // 广播覆盖层
  const bcEl = $("bcast");
  if (bcastActive) {
    bcEl.classList.add("show");
    $("bcastText").textContent = bc.text;
    drawBars(now);
    if (!bc.spoke && audio.on) { bc.spoke = true; speak(bc.text); }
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
    idle: "待机", preparing: "准备中", waiting: "对齐中", buffering: "缓冲中", playing: "同步播放中", insert: "安全插播", broadcast: "广播中",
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
    const dur = duration();
    if (movie) {
      if (movie.error) return;
      movie.soundAt(now, S.t0, S.pos, audio.on && !document.hidden);
    }
    if (!movie && S.aligned && (video.ended || t >= dur + .35)) {
      video.pause();
      S.status = "waiting";
      showHint("对齐中，等待下一轮");
      return;
    }
    startMedia(video);
    if (!Number.isFinite(dur) || dur <= 0 || video.readyState < 2 ||
        video.paused || video.seeking || pending.has(video)) return;

    const target = S.aligned ? t : t % dur;
    const cur = position();
    let err = (cur - target) * 1000; // 正=超前，负=落后
    if (!S.aligned && err > dur * 500) err -= dur * 1000;
    if (!S.aligned && err < -dur * 500) err += dur * 1000;

    if (S.aligned) {
      const elapsed = now - S.playCalledAt;
      if (S.learn) {
        const learned = startup.observe(startupKey(), elapsed, (cur - S.pos) * 1000,
          video.playbackRate === 1 && video.readyState >= 3 && !document.hidden);
        if (learned != null) traceEvent("startupMs", learned);
        if (elapsed > 750 || learned != null) S.learn = false;
      }
      const action = V.decide({ now, elapsed, error: err, left: (dur - target) * 1000,
        recentSeek: V.seekCost > 0 && performance.now() - V.seekEnd < 350,
        ready: video.readyState >= 3 && !document.hidden });
      if (action?.seek) {
        traceEvent("correctSeek", err);
        video.playbackRate = V.lastRate = 1;
        const lead = PlaybackControl.seekLead(V.seekCost, performance.now() - V.seekEnd, err);
        traceEvent("seekLeadMs", lead);
        if (movie) {
          video.pause();
          movie.stopSound();
          S.status = "buffering";
          planLaunch();
        } else video.currentTime = target + lead / 1000;
      } else if (action?.rate != null) {
        if (action.rate !== 1) traceEvent("correctRate", err);
        video.playbackRate = V.lastRate = action.rate;
      }
    } else if (now >= (V.nextAt || 0)) {
      V.nextAt = now + 250;
      const absErr = Math.abs(err);
      if (absErr > 350 && now - (V.lastSeek || 0) > 1500) {
        // 偏差较大：直接跳到正确位置（1.5 秒内最多一次）
        V.lastSeek = now;
        traceEvent("correctSeek", err);
        const recent = performance.now() - V.seekEnd <= 250;
        const cost = recent && cur < target && target - cur < dur / 2 ? V.seekCost / 1000 : 0;
        video.currentTime = target + cost < dur ? target + cost : target;
        video.playbackRate = 1;
        V.lastRate = 1;
      } else if (absErr > (S.aligned && !V.lastSeek ? 80 : 60)) {
        // 逐轮起播时各端都存在解码延迟。实测约 60 ms 处首次微调会让
        // 播放头短暂停留，三端差值从 20 增至 42 ms。大幅定位后保留原阈值。
        // 正常播放仍使用原比例和 ±5%。仅主动定位后的解码耗时可能
        // 再造成约 165 ms 落后；给检测、上报各留一拍，用一秒追回。
        let rate = 1 - Math.max(-0.05, Math.min(0.05, err * 0.00025));
        const remaining = V.lastSeek + 1000 - now;
        if (V.lastSeek && remaining > 0 && err < -60) {
          const needed = (absErr - 60) / Math.max(250, remaining);
          rate = Math.max(rate, 1 + Math.min(0.17, needed));
        }
        if (Math.abs(rate - (V.lastRate || 1)) > 0.004) {
          traceEvent("correctRate", err);
          video.playbackRate = rate;
          V.lastRate = rate;
        }
      } else if ((V.lastRate || 1) !== 1) {
        video.playbackRate = 1;
        V.lastRate = 1;
      }
    }
    if (!video.classList.contains("show")) video.classList.add("show");
    S.mediaTime = movie ? cur % dur : cur;
    S.skew = -err;
  }
}

function renderInsertVideo(now, ins) {
  if (!ins.started && video2.readyState >= 1) {
    ins.started = true;
    const at = (now - ins.t0) / 1000;
    if (at > 0.5 && at < video2.duration) video2.currentTime = at;
  }
  if (!video2.ended) startMedia(video2);
  video2.classList.add("show");
  video.classList.remove("show");
  if (!video.paused) video.pause();
  S.status = "insert";
  S.mediaTime = video2.currentTime;
  S.skew = 0;
  $("hint").style.display = "none";
}

let insIdx = -1, insDir = "";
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

// 帧序列只在实际选用时预取，避免抢占主视频和校时连接。
/* ------------------------- 6. 事件与上报 ------------------------- */
const STATIC = qs.get("static") === "1";
if (STATIC) { fetch("/api/state").then((r) => r.json()).then(updateEps); }
const es = STATIC ? { addEventListener() {} } : new EventSource("/api/events?id=" + encodeURIComponent(clientId));
es.addEventListener("hello", (e) => {
  const d = JSON.parse(e.data);
  if (d.session.seq < S.seq || (d.session.seq === S.seq && d.session.t0 !== S.run)) {
    S.seq = -1;
    S.prep = null;
    closeMovie();
  }
  if (S.prep) S.prep.sent = false;
  if (d.session.aligned && d.session.t0 && S.run === d.session.t0 &&
      !d.session.insert && !d.session.bcast && (video.paused || Math.abs(position() - progTime(masterNow())) > .04)) {
    S.seq = -1;
    S.run = null;
  }
  S.queued = d.session.seq;
  apply(d.session);
  updateEps(d);
});
es.addEventListener("command", (e) => onSession(JSON.parse(e.data).session));
es.addEventListener("delay", (e) => {
  const d = JSON.parse(e.data);
  if (d.id === clientId) S.extraDelay = d.delay || 0;
});
es.addEventListener("stats", (e) => updateEps(JSON.parse(e.data)));

function updateEps(snap) {
  if (!STATIC && snap.session?.seq > S.seq) onSession(snap.session);
  if (S.prep && snap.session?.pending?.seq === S.prep.seq) {
    S.prep.ready = snap.session.pending.ready;
    S.prep.members = snap.session.pending.members;
    showPreparation();
  }
  const me = (snap.clients || []).find((c) => c.id === clientId);
  if (me) S.delay = me.delay || 0;
  const eps = snap.eps || 0;
  const el = $("eps");
  el.textContent = snap.eps != null ? eps.toFixed(1) + " ms" + (snap.complete ? "" : " · 部分") : "–";
  el.className = eps >= 30 ? "bad" : eps > 20 ? "warn" : "good";
}

// 诊断复用原有上报，帧回调只更新最近一帧，不存画面和声音。
let lastPaint, maxPaintGap = 0, lastReport, frameAt, framePos, frameRun, longestTask;
const traceEvents = [];
const frameSamples = [];
function traceEvent(type, value) {
  if (traceEvents.length >= 24) traceEvents.shift();
  traceEvents.push([type, Math.round(masterNow()), value == null ? null : Math.round(value), S.seq]);
}
for (const type of ["waiting", "stalled", "playing", "pause", "seeking", "seeked", "ratechange", "error", "ended"]) {
  video.addEventListener(type, () => traceEvent(type, type === "seeked" ? V.seekEnd - V.seekStart :
    type === "error" ? video.error?.code : type === "ratechange" ? video.playbackRate * 1000 : null));
}
document.addEventListener("visibilitychange", () => traceEvent(document.hidden ? "hidden" : "visible"));
if (video.requestVideoFrameCallback) {
  const observeFrame = (_, frame) => {
    frameAt = masterAt(frame.expectedDisplayTime);
    framePos = frame.mediaTime + (movie?.offset || 0);
    if (movie && S.status === "playing" && !video.paused && !video.seeking && !document.hidden &&
        S.playCalledAt != null && frameAt >= S.playCalledAt) {
      if (frameSamples.length >= 32) frameSamples.shift();
      frameSamples.push([Math.round(framePos * 1000), Math.round((frameAt - S.run) * 10) / 10]);
    }
    frameRun = S.run;
    video.requestVideoFrameCallback(observeFrame);
  };
  video.requestVideoFrameCallback(observeFrame);
}
if (window.PerformanceObserver?.supportedEntryTypes?.includes("longtask")) {
  const observer = new PerformanceObserver(list => {
    for (const e of list.getEntries()) longestTask = Math.max(longestTask || 0, e.duration);
  });
  observer.observe({ entryTypes: ["longtask"] });
  longestTask = 0;
}
function readDiagnostics() {
  const now = performance.now();
  const d = {
    seq: S.seq, perf: Math.round(now), reportGap: lastReport == null ? null : Math.round(now - lastReport),
    paintGap: Math.round(maxPaintGap), longTask: longestTask, driftPpm: Math.round(clock.drift * 1e6),
    clockResidual: clock.theta - (masterAt(now) - now), playCalledAt: S.playCalledAt,
    frames: frameSamples.splice(0),
    audioRunning: movie ? !!movie.source && audio.ctx?.state === "running" && audio.ctx.currentTime >= movie.sourceAt : undefined,
    audioErrorMs: movie?.audioErrorMs, audioScheduleErrorMs: movie?.audioScheduleErrorMs,
    frameAPI: !!video.requestVideoFrameCallback, events: traceEvents.splice(0)
  };
  lastReport = now;
  maxPaintGap = 0;
  if (longestTask != null) longestTask = 0;
  if (frameRun === S.run && frameAt >= S.playCalledAt && S.playCalledAt != null) {
    d.frameAt = frameAt;
    d.framePos = framePos;
  }
  try {
    const q = video.getVideoPlaybackQuality?.();
    d.total = q?.totalVideoFrames;
    d.dropped = q?.droppedVideoFrames;
    const ranges = video.buffered, pos = video.currentTime;
    d.bufferMs = 0;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= pos && pos <= ranges.end(i)) d.bufferMs = Math.round((ranges.end(i) - pos) * 1000);
    }
  } catch { /* 媒体切换中仍上报其他字段 */ }
  return d;
}
let previousSample;
function report() {
  const at = masterNow();
  // 同一主时钟的 250 ms 刻度上取样。各端若按开页时间上报，跨圈时旧读数
  // 会被错误地按 1x 外推过浏览器的重启间隙。错过刻度时不补发历史报告。
  const next = Math.round(at / 250) * 250 + 250;
  setTimeout(report, clock.samples.length ? Math.ceil(next - at) : 250);
  const file = S.program?.kind === "file";
  const main = file && S.status === "playing";
  const absoluteTime = movie && main ? movie.time : undefined;
  const mediaTime = main || S.prep ? progressInClip() : S.mediaTime;
  let status = S.status;
  if (S.prep?.sent) status = "ready";
  if (S.aligned && S.status === "buffering" && S.t0 && at < S.t0 &&
      S.launch && S.launch.positioned && !video.seeking && video.readyState >= 3 && !document.hidden) status = "ready";
  if (main) {
    if (video.paused) status = "paused";
    else if (video.seeking || video.readyState < 2) status = "buffering";
    else if (previousSample === mediaTime) status = "stalled";
  } else if (status === "playing" && !S.ready) status = "buffering";
  previousSample = main ? mediaTime : null;
  fetch("/api/report", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: clientId,
      theta: clock.theta0 != null && Math.abs(clock.theta - clock.theta0) <= 500 ? clock.theta - clock.theta0 : 0,
      diagnostic: readDiagnostics(),
      rtt: clock.rtt,
      skew: S.skew,
      start: S.t0,
      absoluteTime, mediaTime, at, run: S.run, programId: S.program?.id,
      firstAt: S.firstAt, firstPos: S.firstPos, frozen: S.frozen, breakAt: S.breakAt,
      insertAt: S.insert?.t0, insertDuration: S.insert ? S.insClipDur : undefined,
      duration: file ? duration() : S.program?.duration,
      rate: file ? video.playbackRate : 1,
      paused: file && video.paused, seeking: file && video.seeking,
      readyState: file ? video.readyState : undefined, hidden: document.hidden,
      mode: S.mode,
      delay: S.extraDelay,
      audio: audio.on, autoplayBlocked: needsSound || needsGesture,
      status,
      ua: navigator.platform,
    }),
  }).catch(() => {});
}
setTimeout(report, 250);


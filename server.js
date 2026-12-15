/**
 * 客舱无线音视频同步播放系统 · 原型服务端
 * Node 内置模块实现，无第三方依赖。
 *
 * 职责：
 *   1) 提供全系统唯一时间基准（单调时钟）与四时间戳同步接口
 *   2) 媒体库管理（内置测试信号 / 本地 MP4）、HTTP Range 分发
 *   3) 控制面（SSE 推送）：统一起播、停止、安全插播、语音广播、模式切换
 *   4) 终端状态汇聚、终端间误差 ε 计算、实测报告导出
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const ROOT = path.join(__dirname);
const PUBLIC = path.join(ROOT, "public");
const MEDIA = path.join(ROOT, "media");
const FALLBACK = path.join(ROOT, "fallback");
const LOGS = path.join(ROOT, "logs");

/* ----------------------------- 配置 ----------------------------- */
const DEFAULTS = {
  host: "0.0.0.0", // 监听所有网卡：局域网内其他设备可访问
  port: 8123,
  accessCode: "", // 非空则启用接入码（终端首次访问需输入）
  maxTerminals: 120,
  sessionName: "客舱音视频同步播放",
};
let cfg = { ...DEFAULTS };
const cfgFile = path.join(ROOT, "config.json");
try {
  if (fs.existsSync(cfgFile)) {
    const txt = fs.readFileSync(cfgFile, "utf8").replace(/^\uFEFF/, ""); // 去掉 BOM
    Object.assign(cfg, JSON.parse(txt));
  }
} catch (e) {
  console.error("config.json 解析失败，使用默认配置：", e.message);
}

const PORT = Number(process.env.PORT || cfg.port || 8123);
const HOST = process.env.HOST || cfg.host || "0.0.0.0";

if (!fs.existsSync(LOGS)) fs.mkdirSync(LOGS, { recursive: true });

/* ----------------------------- 事件日志 ----------------------------- */
function logEvent(type, data) {
  const line = JSON.stringify({ t: new Date().toISOString(), type, ...data }) + "\n";
  try {
    fs.appendFileSync(path.join(LOGS, "events.jsonl"), line, "utf8");
  } catch {}
}

/* ----------------------------- 接入控制 ----------------------------- */
const tokenOf = (code) => crypto.createHash("sha256").update("sync-demo:" + code).digest("hex").slice(0, 32);
function cookieOf(req, name) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const [k, v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v || "");
  }
  return "";
}
function isAuthed(req) {
  if (!cfg.accessCode) return true;
  return cookieOf(req, "sync_token") === tokenOf(cfg.accessCode);
}


/* ----------------------------- 时间基准 ----------------------------- */
const T0_HR = process.hrtime.bigint();
const T0_EPOCH = Date.now();
const nowMs = () => T0_EPOCH + Number(process.hrtime.bigint() - T0_HR) / 1e6;

/* ----------------------------- 媒体库 ----------------------------- */
let library = []; // [{id,title,kind,src,fps,count,duration,size}]
let builtin = null;

function loadBuiltin() {
  const mf = path.join(FALLBACK, "manifest.json");
  if (!fs.existsSync(mf)) return null;
  const m = JSON.parse(fs.readFileSync(mf, "utf8"));
  return {
    id: "builtin",
    title: "内置同步测试信号（24 s 循环）",
    kind: "frames",
    fps: m.program.fps,
    count: m.program.count,
    duration: m.program.duration,
    dir: m.program.dir,
    insertDir: m.insert.dir,
    insertFps: m.insert.fps,
    insertCount: m.insert.count,
    insertDuration: m.insert.duration,
    beepEverySec: m.beepEverySec || 5,
    size: 0,
  };
}

const PROG_DIRS = [MEDIA, path.join(MEDIA, "programs")];   // 节目：media 根目录 + media\programs
const INSERT_DIR = path.join(MEDIA, "inserts");            // 插播：media\inserts

let insertLibrary = [];

function listVideos(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /\.(mp4|webm|m4v)$/i.test(f))
    .sort();
}

function scanMedia() {
  builtin = loadBuiltin();
  library = [];
  insertLibrary = [];

  // 节目视频：media\ 根目录 + media\programs（子目录放同一个文件夹下，避免互相干扰）
  for (const dir of PROG_DIRS) {
    for (const f of listVideos(dir)) {
      const rel = path.relative(MEDIA, path.join(dir, f)).split(path.sep).join("/");
      const st = fs.statSync(path.join(dir, f));
      library.push({
        id: "f_" + Buffer.from(rel).toString("hex").slice(0, 10),
        title: f.replace(/\.[^.]+$/, ""),
        kind: "file",
        src: "/media/" + rel.split("/").map(encodeURIComponent).join("/"),
        duration: 0, // 由客户端首帧上报
        size: st.size,
      });
    }
  }

  // 插播视频：media\inserts
  for (const f of listVideos(INSERT_DIR)) {
    const st = fs.statSync(path.join(INSERT_DIR, f));
    insertLibrary.push({
      id: "i_" + Buffer.from(f).toString("hex").slice(0, 10),
      title: f.replace(/\.[^.]+$/, ""),
      kind: "file",
      src: "/media/inserts/" + encodeURIComponent(f),
      size: st.size,
    });
  }

  if (builtin) library.push(builtin); // 兜底：没有节目视频时才用内置信号
  return library;
}
scanMedia();

/* ----------------------------- 会话状态 ----------------------------- */
const sess = {
  seq: 0,
  status: "idle", // idle | playing | insert | broadcast
  mode: "scheduled", // scheduled | immediate
  programId: null,
  program: null,
  t0: 0,
  lead: 3000,
  jitter: 0,
  insert: null, // {t0,dur}
  bcast: null, // {t0,dur,text}
  startedAt: 0,
};

const clients = new Map();
const sse = new Set();
const history = []; // {t, eps}
const samples = []; // 原始样本，用于报告

/* ----------------------------- 工具 ----------------------------- */
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".md": "text/markdown; charset=utf-8",
};

function sendJSON(res, obj, code = 200) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": b.length, "Cache-Control": "no-store" });
  res.end(b);
}

function readBody(req) {
  return new Promise((resolve) => {
    let d = "";
    req.on("data", (c) => (d += c));
    req.on("end", () => {
      try {
        resolve(d ? JSON.parse(d) : {});
      } catch {
        resolve({});
      }
    });
  });
}

// Only serve files that stay inside the intended directory. This blocks URL
// paths such as ../server.js from escaping the public or media folders.
function safeResolve(base, requested) {
  let decoded;
  try {
    decoded = decodeURIComponent(requested);
  } catch {
    return null;
  }
  const root = path.resolve(base);
  const file = path.resolve(root, decoded.replace(/^[/\\]+/, ""));
  return file === root || file.startsWith(root + path.sep) ? file : null;
}

function emit(name, payload) {
  const chunk = `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const r of sse) {
    try {
      r.write(chunk);
    } catch {
      sse.delete(r);
    }
  }
}

function serveFile(req, res, file, opts = {}) {
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Not Found");
  }
  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext] || "application/octet-stream";
  const stat = fs.statSync(file);

  // Range 支持（<video> 拖动与分段加载必需）
  const range = req.headers.range;
  if (range && /^bytes=/.test(range)) {
    const [s, e] = range.replace(/bytes=/, "").split("-");
    const start = Number(s) || 0;
    const end = e ? Math.min(Number(e), stat.size - 1) : stat.size - 1;
    if (start >= stat.size) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
      return res.end();
    }
    res.writeHead(206, {
      "Content-Type": type,
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      "Cache-Control": "public, max-age=3600",
    });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }

  res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": stat.size,
    "Accept-Ranges": "bytes",
    "Cache-Control": opts.cache || "no-cache",
  });
  fs.createReadStream(file).pipe(res);
}

/* ----------------------------- 统计 ----------------------------- */
function snapshot() {
  const list = [];
  for (const c of clients.values()) {
    list.push({
      id: c.id,
      theta: c.theta,
      rtt: c.rtt,
      skew: c.skew,
      start: c.start,
      mediaTime: c.mediaTime,
      at: c.at ?? null,
      mode: c.mode,
      delay: c.delay || 0,
      audio: !!c.audio,
      status: c.status || "playing",
      age: Math.round(nowMs() - c.last),
      ua: c.ua || "",
      ip: c.ip || "",
    });
  }
  list.sort((a, b) => a.id.localeCompare(b.id));

  const now = nowMs();
  // 广播 / 插播结束后把会话状态归位（只是展示用，客户端各自按绝对时刻计算）
  if (sess.bcast && now >= sess.bcast.t0 + sess.bcast.dur && sess.status === "broadcast") {
    sess.status = sess.t0 ? "playing" : "idle";
  }
  if (sess.insert && !sess.insert.media && now >= sess.insert.t0 + sess.insert.dur && sess.status === "insert") {
    sess.status = sess.t0 ? "playing" : "idle";
  }
  const live = list.filter((c) => c.age < 3000 && typeof c.mediaTime === "number");
  // 空闲终端的 mediaTime 是冻结的，不能参与同步误差计算（否则会把 ε 算成几千毫秒）
  const active = live.filter((c) => c.status !== "idle");
  const sameState = active.length > 1 && active.every((c) => c.status === active[0].status);
  // 终端间误差 ε：以“同一时刻各终端显示的媒体时间”为准。
  // 各终端上报时刻不同，先按“媒体时间随墙上时间 1:1 前进”外推到当前时刻。
  const dur = (sess.program && sess.program.duration) || 0;
  let eps = 0;
  if (sameState) {
    const proj = active.map((c) => c.mediaTime + (c.at ? (now - c.at) / 1000 : 0));
    const base = proj[0];
    const vals = proj.map((v) => {
      if (!dur) return v - base;
      let d = (((v - base) % dur) + dur) % dur; // 处理循环回绕
      if (d > dur / 2) d -= dur;
      return d;
    });
    eps = (Math.max(...vals) - Math.min(...vals)) * 1000;
    history.push({ t: now, eps });
    while (history.length > 300) history.shift();
  }
  return {
    serverNow: nowMs(),
    session: sess,
    library,
    insertLibrary,
    clients: list,
    eps,
    activeCount: live.length,
    history: history.slice(-150),
  };
}

/* ----------------------------- 报告 ----------------------------- */
function buildReport() {
  const snap = snapshot();
  const act = snap.clients.filter((c) => c.age < 3000 && typeof c.start === "number");
  const skews = act.map((c) => c.start + c.skew - Math.min(...act.map((x) => x.start + x.skew)));
  const epsHist = history.map((h) => h.eps);
  const pct = (arr, p) => {
    if (!arr.length) return 0;
    const a = [...arr].sort((x, y) => x - y);
    return a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))];
  };
  const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const epsMax = epsHist.length ? Math.max(...epsHist) : 0;
  const epsP95 = pct(epsHist, 95);
  const epsAvg = mean(epsHist);
  const verdict = epsP95 <= 20 ? "通过（P95 ≤ 20 ms）" : epsP95 <= 50 ? "临界（20 < P95 ≤ 50 ms）" : "不通过";

  const lines = [];
  lines.push("# 多终端同步播放 · 实测报告");
  lines.push("");
  lines.push(`- 生成时间：${new Date().toLocaleString("zh-CN")}`);
  lines.push(`- 节目：${sess.program ? sess.program.title : "—"}`);
  lines.push(`- 调度模式：${sess.mode === "scheduled" ? "到点才播（绝对时刻）" : "收到就播"}`);
  lines.push(`- 起播提前量：${sess.lead} ms；模拟网络抖动：${sess.jitter} ms`);
  lines.push(`- 在线终端：${act.length} 台`);
  lines.push("");
  lines.push("## 1. 终端间同步误差 ε");
  lines.push("");
  lines.push("| 统计量 | 数值 |");
  lines.push("|---|---|");
  lines.push(`| 平均 | ${epsAvg.toFixed(1)} ms |`);
  lines.push(`| P95 | ${epsP95.toFixed(1)} ms |`);
  lines.push(`| 最大 | ${epsMax.toFixed(1)} ms |`);
  lines.push(`| 样本数 | ${epsHist.length} |`);
  lines.push("");
  lines.push(`**判定：${verdict}**（判据：P95 ≤ 20 ms 为通过）`);
  lines.push("");
  lines.push("## 2. 各终端状态");
  lines.push("");
  lines.push("| 终端 | 时钟偏差 θ | 往返时延 | 呈现偏差 | 有效起播差 | 模式 |");
  lines.push("|---|---|---|---|---|---|");
  const minEff = act.length ? Math.min(...act.map((c) => (c.start || 0) + (Number(c.skew) || 0))) : 0;
  const f2 = (v) => (typeof v === "number" && isFinite(v) ? v.toFixed(2) : "—");
  const f1 = (v) => (typeof v === "number" && isFinite(v) ? v.toFixed(1) : "—");
  act.forEach((c) => {
    lines.push(
      `| #${c.id} | ${f2(c.theta)} ms | ${f2(c.rtt)} ms | ${f1(Number(c.skew))} ms | ${f1(
        (c.start || 0) + (Number(c.skew) || 0) - minEff
      )} ms | ${c.mode === "scheduled" ? "到点才播" : "收到就播"} |`
    );
  });
  lines.push("");
  lines.push("## 3. 说明");
  lines.push("");
  lines.push("- 呈现偏差 = 实际呈现时刻 − 理想呈现时刻，包含刷新周期相位（0 ~ 40 ms @25 fps）。");
  lines.push("- 终端间误差 ε = 各终端有效起播时刻（起播时刻 + 呈现偏差）的极差。");
  lines.push("- 测量方式：终端每 250 ms 上报一次，服务端在 1 Hz 的快照上统计。");
  lines.push("");
  return lines.join("\n");
}

/* ----------------------------- 路由 ----------------------------- */
let accessCount = 0;
function logAccess(req, url) {
  // 帧图片请求量大，只做计数，不逐条落盘
  if (url.startsWith("/fallback/") || url.startsWith("/media/")) {
    accessCount++;
    if (accessCount % 500 !== 0) return;
    url = url + " (x" + accessCount + ")";
  }
  const ip = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  const line = new Date().toISOString() + " " + ip + " " + (req.method || "") + " " + url + "\n";
  try {
    fs.appendFileSync(path.join(LOGS, "access.log"), line, "utf8");
  } catch {}
}

async function handle(req, res) {
  const u = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
  const p = u.pathname;
  logAccess(req, p + (u.search || ""));

  /* ---- 接入控制：未登录只能访问登录页与健康检查 ---- */
  // The login page needs its stylesheet before a visitor is authenticated.
  const openPaths = ["/login.html", "/style.css", "/api/login", "/api/health", "/favicon.ico"];
  if (!isAuthed(req) && !openPaths.includes(p)) {
    if (p.startsWith("/api/")) return sendJSON(res, { ok: false, error: "unauthorized" }, 401);
    res.writeHead(302, { Location: "/login.html" });
    return res.end();
  }

  /* ---- 登录 ---- */
  if (p === "/api/login" && req.method === "POST") {
    const b = await readBody(req);
    if (String(b.code || "") === String(cfg.accessCode)) {
      logEvent("login", { ip: req.socket.remoteAddress, ua: req.headers["user-agent"] });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": `sync_token=${tokenOf(cfg.accessCode)}; Path=/; Max-Age=86400; SameSite=Lax`,
      });
      return res.end(JSON.stringify({ ok: true }));
    }
    logEvent("login_failed", { ip: req.socket.remoteAddress });
    return sendJSON(res, { ok: false, error: "接入码错误" }, 401);
  }

  /* ---- 健康检查 / 运行指标 ---- */
  if (p === "/api/health") {
    return sendJSON(res, {
      ok: true,
      uptimeSec: Math.round(process.uptime()),
      clients: clients.size,
      session: sess.status,
      host: HOST,
      port: PORT,
      accessCode: !!cfg.accessCode,
    });
  }
  if (p === "/api/metrics") {
    const snap = snapshot();
    const mem = process.memoryUsage();
    const body = [
      "# HELP sync_eps_ms 终端间同步误差（ms）",
      "# TYPE sync_eps_ms gauge",
      `sync_eps_ms ${snap.eps.toFixed(2)}`,
      "# HELP sync_clients_active 在线终端数",
      "# TYPE sync_clients_active gauge",
      `sync_clients_active ${snap.activeCount}`,
      "# HELP sync_clients_total 已注册终端数",
      "# TYPE sync_clients_total gauge",
      `sync_clients_total ${snap.clients.length}`,
      "# HELP sync_uptime_seconds 进程运行时长",
      "# TYPE sync_uptime_seconds gauge",
      `sync_uptime_seconds ${Math.round(process.uptime())}`,
      "# HELP sync_rss_bytes 常驻内存",
      "# TYPE sync_rss_bytes gauge",
      `sync_rss_bytes ${mem.rss}`,
      "",
    ].join("\n");
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end(body);
  }

  /* ---- 时钟同步 ---- */
  if (p === "/api/sync") {
    const t2 = nowMs();
    const t1 = Number(u.searchParams.get("t1")) || 0;
    const t3 = nowMs();
    return sendJSON(res, { t1, t2, t3 });
  }

  /* ---- 状态快照 ---- */
  if (p === "/api/state") return sendJSON(res, snapshot());

  /* ---- 事件流 ---- */
  if (p === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 1000\n\n");
    sse.add(res);
    res.write(`event: hello\ndata: ${JSON.stringify(snapshot())}\n\n`);
    const timer = setInterval(() => {
      try {
        res.write(`event: stats\ndata: ${JSON.stringify(snapshot())}\n\n`);
      } catch {}
    }, 500);
    req.on("close", () => {
      clearInterval(timer);
      sse.delete(res);
    });
    return;
  }

  /* ---- 终端上报 ---- */
  if (p === "/api/report" && req.method === "POST") {
    const b = await readBody(req);
    const id = String(b.id || "");
    // IDs are rendered in the admin page and logged, so accept only a short,
    // ordinary identifier rather than arbitrary client-provided HTML/text.
    if (/^[A-Za-z0-9_-]{1,32}$/.test(id)) {
      const prev = clients.get(id) || { id, joined: nowMs() };
      clients.set(id, {
        ...prev,
        theta: b.theta,
        rtt: b.rtt,
        skew: b.skew,
        start: b.start,
        mediaTime: b.mediaTime,
        at: b.at ?? null,
        mode: b.mode,
        delay: b.delay || 0,
        audio: !!b.audio,
        status: b.status || "playing",
        ua: b.ua || prev.ua || "",
        ip: (req.socket.remoteAddress || "").replace(/^::ffff:/, ""),
        last: nowMs(),
      });
      if (history.length) samples.push({ t: nowMs(), id, skew: b.skew, start: b.start });
      if (samples.length > 20000) samples.splice(0, 5000);
      // 视频真实时长由客户端上报（服务端读不到 MP4 元数据）；有了时长，ε 才能在循环点正确回绕
      if (b.duration > 0 && sess.program && sess.program.kind === "file" && !(sess.program.duration > 0)) {
        sess.program.duration = Number(b.duration);
        const m = library.find((x) => x.id === sess.programId);
        if (m) m.duration = Number(b.duration);
      }
    }
    return sendJSON(res, { ok: true });
  }

  /* ---- 控制指令 ---- */
  if (p === "/api/command" && req.method === "POST") {
    const b = await readBody(req);
    const t = b.type;
    sess.seq += 1;

    if (t === "select") {
      const m = library.find((x) => x.id === b.programId);
      if (m) {
        sess.programId = m.id;
        sess.program = m;
        sess.status = "idle";
        sess.t0 = 0;
      }
    } else if (t === "play") {
      const m = library.find((x) => x.id === (b.programId || sess.programId)) || library[0];
      sess.programId = m ? m.id : null;
      sess.program = m || null;
      sess.t0 = nowMs() + sess.lead;
      sess.status = "playing";
      sess.startedAt = nowMs();
      sess.insert = null; // 清掉残留插播，避免之后误触发
      sess.bcast = null;
      history.length = 0;
      samples.length = 0;
    } else if (t === "stop") {
      sess.status = "idle";
      sess.t0 = 0;
      sess.insert = null;
      sess.bcast = null;
    } else if (t === "insert") {
      // 广播进行中不接受插播：直接忽略，绝不排队到广播之后
      if (sess.bcast && nowMs() < sess.bcast.t0 + sess.bcast.dur) {
        return sendJSON(res, { ok: false, error: "语音广播进行中，插播已忽略" }, 409);
      }
      const clip = insertLibrary.find((x) => x.id === b.clipId) || insertLibrary[0] || null;
      // 有插播视频就用视频（时长由客户端按视频实际长度决定）；没有则回退到内置 8 秒画面
      sess.insert = {
        t0: nowMs() + 1500,
        dur: Number(b.dur || 8000),
        media: clip ? { kind: "file", src: clip.src, title: clip.title, id: clip.id } : null,
        clipId: clip ? clip.id : null,
      };
      sess.status = "insert";
    } else if (t === "broadcast") {
      sess.insert = null; // 广播指令到达即作废插播，避免广播前闪出插播画面
      const dur = Number(b.dur || 6000);
      sess.bcast = {
        t0: nowMs() + 800,
        dur,
        text: b.text || "各位乘客请注意，本次为客舱广播演示，请保持安静。",
      };
      sess.status = "broadcast";
    } else if (t === "resume") {
      sess.insert = null;
      sess.bcast = null;
      sess.status = sess.t0 ? "playing" : "idle";
    } else if (t === "mode") {
      sess.mode = b.mode === "immediate" ? "immediate" : "scheduled";
    } else if (t === "jitter") {
      sess.jitter = Math.max(0, Math.min(2000, Number(b.jitter || 0)));
    } else if (t === "delay") {
      const c = clients.get(String(b.id));
      if (c) c.delay = Math.max(0, Math.min(2000, Number(b.delay || 0)));
      emit("delay", { id: String(b.id), delay: Number(b.delay || 0) });
      return sendJSON(res, { ok: true });
    }

    logEvent("command", {
      type: t,
      seq: sess.seq,
      mode: sess.mode,
      programId: sess.programId,
      t0: sess.t0,
      insert: sess.insert,
      bcast: sess.bcast && { t0: sess.bcast.t0, dur: sess.bcast.dur },
      ip: req.socket.remoteAddress,
    });
    emit("command", { session: sess, serverNow: nowMs() });
    return sendJSON(res, { ok: true, session: sess });
  }

  /* ---- 报告 ---- */
  if (p === "/api/report.md") {
    const md = buildReport();
    const name = `report-${new Date().toISOString().replace(/[:.]/g, "-")}.md`;
    if (!fs.existsSync(LOGS)) fs.mkdirSync(LOGS, { recursive: true });
    fs.writeFileSync(path.join(LOGS, name), md, "utf8");
    res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": `attachment; filename="report.md"` });
    return res.end(md);
  }
  if (p === "/api/report.csv") {
    const head = "t,id,start,skew\n";
    const body = samples.map((s) => `${s.t.toFixed(1)},${s.id},${(s.start ?? "").toFixed?.(1) ?? s.start},${s.skew ?? ""}`).join("\n");
    res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="samples.csv"' });
    return res.end(head + body);
  }

  /* ---- 媒体库 ---- */
  if (p === "/api/scan") {
    scanMedia();
    return sendJSON(res, { library });
  }

  /* ---- 静态资源 ---- */
  if (p === "/") return serveFile(req, res, path.join(PUBLIC, "player.html"));
  if (p === "/admin") return serveFile(req, res, path.join(PUBLIC, "admin.html"));
  if (p.startsWith("/fallback/")) {
    const file = safeResolve(FALLBACK, p.slice("/fallback/".length));
    return file ? serveFile(req, res, file, { cache: "public, max-age=86400, immutable" }) : sendJSON(res, { ok: false, error: "not found" }, 404);
  }
  if (p.startsWith("/media/")) {
    const file = safeResolve(MEDIA, p.slice("/media/".length));
    return file ? serveFile(req, res, file, { cache: "public, max-age=3600" }) : sendJSON(res, { ok: false, error: "not found" }, 404);
  }
  const file = safeResolve(PUBLIC, p);
  return file ? serveFile(req, res, file) : sendJSON(res, { ok: false, error: "not found" }, 404);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error("请求处理失败：", req.method, req.url, e && e.message);
    try {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("server error");
    } catch {}
  });
});

// 后台每秒采样一次，保证即使没打开控制台也能积累历史样本
setInterval(() => {
  if (sess.status === "playing") snapshot();
}, 1000);

server.on("clientError", (err, socket) => {
  try { socket.destroy(); } catch {}
});

function lanAddresses() {
  const out = [];
  const ifs = os.networkInterfaces();
  const VIRTUAL = /vEthernet|Hyper-V|VMware|VirtualBox|Loopback|Bluetooth|WSL|Tailscale|ZeroTier|VPN/i;
  for (const name of Object.keys(ifs)) {
    for (const ni of ifs[name] || []) {
      if (ni.family !== "IPv4" || ni.internal) continue;
      if (/^169\.254\./.test(ni.address)) continue; // 没连上网络时的自动地址
      out.push({
        name,
        address: ni.address,
        virtual: VIRTUAL.test(name),
        wifi: /WLAN|Wi-?Fi|无线/i.test(name),
      });
    }
  }
  // 真实网卡优先，Wi-Fi 优先
  out.sort((a, b) => a.virtual - b.virtual || b.wifi - a.wifi);
  return out;
}

server.on("error", (e) => {
  if (e && e.code === "EADDRINUSE") {
    console.error("");
    console.error("端口 " + PORT + " 已被占用：可能已经有一个实例在运行。");
    console.error("查看占用进程：netstat -ano | findstr :" + PORT);
    process.exit(2);
  }
  console.error("服务启动失败：", e && e.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log("=".repeat(64));
  console.log(cfg.sessionName + " · 服务已启动");
  console.log("=".repeat(64));
  console.log("  本机控制台：http://127.0.0.1:" + PORT + "/admin");
  console.log("");
  const lan = lanAddresses();
  const real = lan.filter((a) => !a.virtual);
  if (HOST === "0.0.0.0" && real.length) {
    const hotspot = real.find((a) => a.address === "192.168.137.1" || /^本地连接\*|^Local Area Connection\*/.test(a.name));
    if (hotspot) {
      console.log("  【平板 / 手机访问用】http://" + hotspot.address + ":" + PORT + "/");
      console.log("     （笔记本自带热点；平板先连这个热点，不是原来的 Wi-Fi）");
    }
    const lanOnly = real.filter((a) => a !== hotspot);
    if (lanOnly.length) {
      console.log("  【同一 Wi-Fi 时用】  " + lanOnly.map((a) => "http://" + a.address + ":" + PORT + "/").join("  "));
      console.log("     （" + lanOnly.map((a) => a.name).join("、") + "；校园网/热点可能隔离设备，连不上属正常）");
    }
    if (!hotspot) {
      console.log("  （没有检测到笔记本热点；平板要和笔记本连同一个路由器才行）");
    }
    const virt = lan.filter((a) => a.virtual);
    if (virt.length) {
      console.log("    注意：" + virt.map((a) => a.address).join("、") + " 是虚拟网卡地址，其他设备用不了。");
    }
  } else if (HOST === "0.0.0.0") {
    console.log("  ⚠ 没有检测到可用的 Wi-Fi / 有线网卡地址。");
    console.log("    笔记本可能没有连上热点或 Wi-Fi，其他设备无法访问。");
    console.log("    先连上同一网络，再重新启动本服务。");
  } else {
    console.log("  ⚠ 当前只监听 " + HOST + "，其他设备无法访问。");
    console.log("    把 config.json 的 host 改成 0.0.0.0 后重启。");
  }
  console.log("");
  console.log("  平板打不开？先双击「放行防火墙.bat」（只放行 TCP " + PORT + "）。");
  console.log("  接入码：    " + (cfg.accessCode ? cfg.accessCode + "（终端首次访问需输入）" : "未启用（config.json 里设置 accessCode）"));
  console.log("  媒体库：    " + library.length + " 项（" + library.map((x) => x.title).join("，") + "）");
  console.log("  健康检查：  /api/health    运行指标：/api/metrics");
  console.log("=".repeat(64));
});

// 优雅退出：记录一条关闭事件
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    logEvent("shutdown", { signal: sig, clients: clients.size });
    console.log("\n已停止。");
    process.exit(0);
  });
}

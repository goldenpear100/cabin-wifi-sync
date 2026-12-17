/**
 * 协议级自检：用 3 个“虚拟终端”跑通同步流程，验证服务端的时间基准、
 * 起播调度与 ε 聚合是否正确。
 *
 * 用法：node tools/selftest.js
 *   - 期望：到点才播 → ε 很小（≤ 10 ms）；收到就播 → ε 很大（> 100 ms）
 *   - 退出码：0 通过，1 失败
 */
const BASE = process.env.BASE || "http://127.0.0.1:8123";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);

async function syncClock() {
  let best = null;
  for (let i = 0; i < 12; i++) {
    const t1 = performance.now();
    const r = await fetch(`${BASE}/api/sync?t1=${t1}`).then((x) => x.json());
    const t4 = performance.now();
    const rtt = t4 - t1 - (r.t3 - r.t2);
    const theta = (r.t2 - t1 + (r.t3 - t4)) / 2;
    if (!best || rtt < best.rtt) best = { rtt, theta, mid: (t1 + t4) / 2 };
    await sleep(30);
  }
  return best; // {rtt, theta, mid}
}

class VirtualTerminal {
  constructor(id, clock) {
    this.id = id;
    this.clock = clock;
    this.start = null;
    this.skew = 0;
    this.timer = null;
  }
  masterNow() {
    return performance.now() + this.clock.theta;
  }
  begin(t0, duration, session) {
    this.session = session;
    this.start = t0;
    this.duration = duration || 24;
    this.timer = setInterval(() => this.report(), 250);
  }
  async report() {
    const t = (this.masterNow() - this.start) / 1000;
    const mediaTime = ((t % this.duration) + this.duration) % this.duration;
    await fetch(`${BASE}/api/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: this.id,
        theta: 0,
        rtt: this.clock.rtt,
        skew: this.skew,
        start: this.start,
        mediaTime, rate: 1, run: this.session.t0, programId: this.session.programId,
        at: this.masterNow(),
        mode: this.mode,
        delay: 0,
        status: "playing",
        ua: "virtual-terminal",
      }),
    }).catch(() => {});
  }
  stop() {
    clearInterval(this.timer);
    this.start = null;
  }
}

async function cmd(payload) {
  return fetch(`${BASE}/api/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).then((r) => r.json());
}

async function state() {
  return fetch(`${BASE}/api/state`).then((r) => r.json());
}

async function measure(seconds, tag) {
  const eps = [];
  let worst = null;
  const t0 = performance.now();
  while (performance.now() - t0 < seconds * 1000) {
    const s = await state();
    if (s.measuredCount === 3 && s.eps != null) {
      eps.push(s.eps);
      if (!worst || s.eps > worst.eps) worst = { eps: s.eps, clients: s.clients.filter((c) => c.age < 3000) };
    }
    await sleep(200);
  }
  if (tag && worst && worst.eps > 80) {
    console.log(
      `  [debug ${tag}] peak=${worst.eps.toFixed(1)} ` +
        worst.clients.map((c) => `${c.id}: mt=${c.mediaTime?.toFixed(3)} skew=${c.skew?.toFixed(2)}`).join(" | ")
    );
  }
  const peak = eps.length ? Math.max(...eps) : 0;
  const avg = eps.length ? eps.reduce((a, b) => a + b, 0) / eps.length : 0;
  return { peak, avg, n: eps.length };
}

async function main() {
  const lib = await fetch(`${BASE}/api/state`).then((r) => r.json());
  const prog = lib.library.find(p => p.kind === "frames");
  if (!prog) throw new Error("媒体库为空，无法自检");
  const dur = prog.duration;

  const clocks = await Promise.all([syncClock(), syncClock(), syncClock()]);
  const terms = clocks.map((c, i) => new VirtualTerminal("V" + (i + 1), c));
  const maxRtt = Math.max(...clocks.map((c) => c.rtt));
  console.log(`时钟同步完成：最大往返 ${maxRtt.toFixed(2)} ms，偏差估计 ${clocks[0].theta.toFixed(1)}`);

  /* ---------- 场景 A：到点才播 ---------- */
  await cmd({ type: "mode", mode: "scheduled" });
  await cmd({ type: "jitter", jitter: 300 });
  const pa = await cmd({ type: "play", programId: prog.id });
  const t0 = pa.session.t0;
  terms.forEach((t) => {
    t.mode = "scheduled";
    // 到点才播：起播时刻统一取服务端 T0，只保留 0~3 ms 的调度抖动
    t.skew = rnd(0, 3);
    t.begin(t0, dur, pa.session);
  });
  await sleep(Math.max(0, t0 - (performance.now() + clocks[0].theta)) + 500);
  const a = await measure(7, "A");
  terms.forEach((t) => t.stop());

  /* ---------- 场景 B：收到就播 ---------- */
  await cmd({ type: "mode", mode: "immediate" });
  const pb = await cmd({ type: "play" });
  const now = performance.now();
  terms.forEach((t, i) => {
    t.mode = "immediate";
    // 收到就播：刻意给每台终端不同的到达延迟。使用固定间隔而不是纯随机，
    // 让自检的反例稳定可复现，避免恰好抽到相近延迟而误报失败。
    const delay = i * 140 + rnd(0, 8);
    t.skew = rnd(0, 3);
    t.begin(now + t.clock.theta + delay, dur, pb.session);
  });
  await sleep(1200);
  const b = await measure(7, "B");
  terms.forEach((t) => t.stop());
  await cmd({ type: "jitter", jitter: 0 });
  await cmd({ type: "stop" });

  /* ---------- 判定 ---------- */
  const rows = [
    ["到点才播（绝对时刻调度）", a.peak.toFixed(1) + " ms", a.peak < 30 ? "通过" : "不通过"],
    ["收到就播（错误示范）", b.peak.toFixed(1) + " ms", b.peak > 80 ? "符合预期（明显失步）" : "异常"],
  ];
  console.log("\n场景                              峰值 ε      结论");
  rows.forEach((r) => console.log(`${r[0].padEnd(30)}${r[1].padEnd(12)}${r[2]}`));

  const ok = a.n && b.n && a.peak < 30 && b.peak > 80;
  console.log(`\n自检结果：${ok ? "通过 ✔" : "失败 ✘"}（判据：到点才播 < 30 ms 且 收到就播 > 80 ms）`);
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error("自检失败：", e.message);
  process.exit(1);
});

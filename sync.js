// 正式播放页以主时钟每 250 ms 采样，允许同一刻度内的定时器抖动。
const MAX_SAMPLE_SKEW_MS = 65;

function measure(clients, session, now) {
  const duration = session.program?.duration;
  const online = clients.filter(c => c.age < 3000);
  const result = { activeCount: online.length, measuredCount: 0, measuredIds: [],
    eps: null, complete: false, spreadMs: null };
  if (!session.t0 || !Number.isFinite(duration) || duration <= 0) return result;
  const linear = session.continuous === true || session.aligned === true;
  // 旧接口未指定调度模式时沿用异步原生循环。当前网页两种模式都用统一刻度。
  const commonTicks = linear || session.mode != null;
  const candidates = [];
  let earliest = Infinity, latest = -Infinity;
  for (const c of online) {
    const position = session.continuous === true ? c.absoluteTime : c.mediaTime;
    if (c.status !== "playing" || c.run !== session.t0 || c.programId !== session.program.id ||
        !Number.isFinite(c.start) || !Number.isFinite(c.at) || c.at < c.start ||
        !Number.isFinite(position) || c.age > 500 || Math.abs(now - c.at) > 500 ||
        !Number.isFinite(c.rate) || c.rate <= 0 || c.rate > 2 ||
        c.paused || c.seeking || c.hidden || c.readyState < 2) continue;
    earliest = Math.min(earliest, c.at);
    latest = Math.max(latest, c.at);
    candidates.push({ c, position });
  }
  // 留下筛选前的采样跨度，便于追溯跨刻度缺样。只对齐到最新实测时刻，
  // 避免按旧倍速继续外推到服务器收到报告或刷新管理台的时刻。
  if (candidates.length >= 2) result.spreadMs = latest - earliest;
  const times = [];
  for (const { c, position } of candidates) {
    if (commonTicks && latest - c.at > MAX_SAMPLE_SKEW_MS) continue;
    const pos = position + (latest - c.at) * c.rate / 1000;
    result.measuredIds.push(c.id);
    times.push(linear ? pos : ((pos % duration) + duration) % duration);
  }
  result.measuredCount = times.length;
  if (times.length < 2) return result;
  const ids = new Set(result.measuredIds);
  result.complete = ids.size === online.length && result.measuredIds.every(id => typeof id === "string" && id.length) &&
    (session.release?.members || []).every(id => ids.has(id));
  times.sort((a,b) => a-b);
  // 连续时间轴保留整圈落后。逐轮放行的旧模式也不能把片头与片尾当作同一点。
  if (linear) {
    // 保留到纳秒，避免 2.03 - 2 的浮点尾数把恰好 30 ms 判为达标。
    result.eps = Math.round((times.at(-1) - times[0]) * 1e9) / 1e6;
    return result;
  }
  // 原生回绕和帧序列只提供圈内位置，按最短覆盖弧比较。
  let gap = duration + times[0] - times.at(-1);
  for (let i = 1; i < times.length; i++) gap = Math.max(gap, times[i] - times[i-1]);
  result.eps = Math.round(Math.max(0, duration - gap) * 1e9) / 1e6;
  return result;
}
module.exports = { measure };

// 有界内存记录。只收集白名单字段，避免带出 IP、访问凭据、媒体路径和广播内容。
function recorder(limit = 24000) {
  const rows = [];
  let count = 0, until = 0;
  function push(row) {
    rows[count++ % limit] = JSON.stringify(row);
  }
  function state(t, s, command) {
    until = s.status === "idle" ? t + 1500 : Infinity;
    const p = s.pending || s.release;
    push({ t, type: "state", command, seq: s.seq, status: s.status, loop: s.loop, run: s.t0,
      mode: s.mode, continuous: s.continuous, jitter: s.jitter, pos: s.pos, programId: s.programId, duration: s.program?.duration,
      baselineMs: s.baselineMs, waits: s.release?.waits, hold: s.hold,
      reason: p?.reason, since: p?.since, deadline: p?.deadline, ready: p?.ready,
      members: p?.members, missing: s.notReady, error: s.alignmentError });
  }
  function report(t, b, previous, ignored) {
    if (t > until) return;
    const row = { t, type: "report", id: b.id, ignored, receiveGap: previous == null ? null : t - previous,
      platform: String(b.ua || "").slice(0, 32), status: String(b.status || "").slice(0, 24) };
    const copy = (obj, keys) => {
      for (const k of keys.split(" ")) {
        const v = obj?.[k];
        if (Number.isFinite(v) || typeof v === "boolean") row[k] = v;
      }
    };
    copy(b, "run at absoluteTime mediaTime duration skew firstAt firstPos rate paused readyState seeking hidden autoplayBlocked rtt theta audio delay");
    const d = b.diagnostic;
    copy(d, "seq perf reportGap paintGap longTask driftPpm clockResidual playCalledAt frameAPI frameAt framePos total dropped bufferMs audioRunning audioErrorMs audioScheduleErrorMs");
    if (Array.isArray(d?.frames) && d.frames.length) row.frames = d.frames.slice(0,32)
      .filter(f => Array.isArray(f) && Number.isFinite(f[0]) && Number.isFinite(f[1])).map(f => [f[0], f[1]]);
    if (Array.isArray(d?.events) && d.events.length) row.events = d.events.slice(0, 24)
      .filter(Array.isArray).map(e => [String(e[0]).slice(0, 24), ...e.slice(1, 4).map(n => Number.isFinite(n) ? n : null)]);
    push(row);
  }
  function download(res, now) {
    const date = new Date(now).toISOString();
    const meta = {
      format: "wifi-diagnostics-v1", policy: "continuous-1", exportedAt: date, overwritten: Math.max(0, count - limit),
      units: "时间及间隔为毫秒，absoluteTime（连续播放头）、mediaTime、duration、pos、firstPos、framePos 为秒。t 为服务端时间，at 为终端估算的主时钟时间。perf 为页面单调时钟。",
      notes: "eps 为空表示样本不足。frameAt 为最近视频帧预计显示时刻。frames 为 [累计帧时间戳毫秒, 预计显示时刻相对 run 的毫秒数]。total、dropped 为浏览器累计值。paintGap 是动画回调最大间隔。缺失字段表示不可用。events 为 [事件,主时钟,值,序号]，纠偏值为进度误差毫秒，seeked 为耗时，ratechange 为倍速乘1000。"
    };
    const start = count % limit;
    const ordered = count > limit ? rows.slice(start).concat(rows.slice(0, start)) : rows;
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
      "Content-Disposition": 'attachment; filename="wifi-diagnostics-' + date.replace(/[:.]/g, "-") + '.json"' });
    res.end('{"meta":' + JSON.stringify(meta) + ',"records":[\n' + ordered.join(",\n") + '\n]}');
  }
  return { state, report, push, download, size: () => rows.length };
}
module.exports = { recorder };

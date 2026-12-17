// 单次准备只对应一个目标。时钟、在线名单及发布函数由服务端注入。
function coordinator(s, online, publish) {
  const rounds = [];
  let last;
  const estimates = new Map();
  function reset() {
    Object.assign(s, { aligned: false, continuous: false, pending: null, pos: 0, loop: 0, notReady: [],
      alignmentError: "", release: null, pausedMs: 0, lead: 3000, baselineMs: 0 });
    rounds.length = 0;
    last = null;
  }
  function prepare(reason, pos, now) {
    estimates.clear();
    s.baselineMs = 0;
    const loop = reason === "loop";
    if (loop) s.loop++;
    s.t0 = 0;
    s.pausedMs = 0;
    s.pos = pos;
    s.status = loop ? "looping" : "preparing";
    s.lead = loop ? 450 : reason === "resume" ? Math.max(600, (s.jitter || 0) + 200) : 1800;
    s.pending = {
      seq: s.seq, programId: s.program.id, targetLoop: s.loop, reason, pos,
      members: online(now), ready: [], since: now,
      deadline: now + (loop ? 1300 : 8000),
    };
    s.release = null;
  }
  function acknowledge(b, now) {
    const p = s.pending;
    // 超时端只能补交当前放行批次的回执。保留原始缺席名单，不修改 T0。
    if (!p && b.late === true) {
      if (s.continuous && !b.continuous) return false;
      return !!s.release && s.status === "playing" && b.seq === s.release.seq &&
        b.programId === s.programId && s.notReady.includes(b.id) && online(now).includes(b.id) &&
        b.ready === true && Number.isFinite(b.duration) && Math.abs(b.duration - s.program.duration) <= .04 &&
        Number.isFinite(b.pos) && Math.abs(b.pos - s.pos) <= .04;
    }
    if (!p || b.seq !== p.seq || (b.programId != null && b.programId !== p.programId) || now >= p.deadline ||
        !online(now).includes(b.id)) return false;
    if (!p.members.includes(b.id)) p.members.push(b.id);
    // 首轮有不支持连续播放的终端，整组切到兼容协议并重新收齐回执。
    if (s.continuous && b.compatibility === true) {
      s.continuous = false;
      s.program.duration = 0;
      s.seq++;
      prepare(p.reason, p.pos, now);
      publish();
      return true;
    }
    if (s.continuous && b.ready && b.continuous !== true) return false;
    if (!b.ready) {
      estimates.delete(b.id);
      p.ready = p.ready.filter(id => id !== b.id);
      return true;
    }
    if (b.ready !== true || !Number.isFinite(b.pos) || Math.abs(b.pos - p.pos) > .04 ||
        !Number.isFinite(b.duration) || b.duration <= p.pos ||
        (s.program.duration && Math.abs(s.program.duration - b.duration) > .04)) return false;
    if (!s.program.duration) s.program.duration = b.duration;
    if (!s.continuous && Number.isFinite(b.startupMs) && b.startupMs >= 0 && b.startupMs <= 280)
      estimates.set(b.id, Math.round(b.startupMs));
    else estimates.delete(b.id);
    if (!p.ready.includes(b.id)) p.ready.push(b.id);
    return true;
  }
  function tick(now) {
    if (!s.aligned) return;
    const p = s.pending;
    if (p) {
      for (const id of online(now)) if (!p.members.includes(id)) p.members.push(id);
      const missing = p.members.filter(id => !p.ready.includes(id));
      if (now < p.deadline && (missing.length || !p.ready.length)) return;
      s.pending = null;
      s.notReady = missing;
      s.seq++;
      if (!p.ready.length) {
        s.status = "idle";
        s.aligned = false;
        s.alignmentError = "没有终端就绪，本次起播已取消";
      } else {
        s.t0 = now + s.lead;
        s.status = "playing";
        // T0 前不播。仅按本轮就绪设备的有效估计延迟快端，避免单个异常值主导。
        const known = p.ready.filter(id => estimates.has(id)).map(id => estimates.get(id)).sort((a,b) => a-b);
        if (known.length) {
          const reference = known[Math.ceil(known.length * .9) - 1];
          s.baselineMs = reference < 35 ? 0 : reference;
        }
        const waits = Object.fromEntries(p.ready.map(id => {
          const diff = s.baselineMs - (estimates.get(id) ?? s.baselineMs);
          return [id, diff < 20 ? 0 : Math.min(120, diff)];
        }));
        s.release = { ...p, notReady: missing, t0: s.t0, releasedAt: now, waits, baselineMs: s.baselineMs };
        last = { ...s.release, first: [], peak: null, count: 0 };
        rounds.push(last);
        if (rounds.length > 40) rounds.shift();
      }
      publish();
    } else if (s.t0 && s.continuous && s.program.duration > 0) {
      // 换轮只记账。T0、seq 和解码器贯穿整个连续播放时段。
      const stop = (s.bcast || s.insert)?.t0 ?? now;
      const elapsed = Math.max(0, Math.min(stop,now) - s.t0) / 1000;
      const count = Math.floor((s.pos + elapsed) / s.program.duration);
      const loop = s.release.targetLoop + count;
      if (loop > s.loop) {
        s.loop = loop;
        const at = s.t0 + (count * s.program.duration - s.pos) * 1000;
        last = { ...s.release, t0:at, since:at, pos:0, targetLoop:loop, reason:"continuous",
          first:[], peak:null, count:0 };
        rounds.push(last);
        if (rounds.length > 40) rounds.shift();
      }
    } else if (s.t0 && !s.bcast && !s.insert && s.program.duration > 0 &&
               now >= s.t0 + s.baselineMs + (s.program.duration - s.pos) * 1000 + (last?.tailMs || 0)) {
      s.seq++;
      prepare("loop", 0, now);
      publish();
    }
  }
  function record(c) {
    if (!last || !s.t0 || (!s.continuous && last.t0 !== s.t0) || c.run !== s.t0 || c.programId !== s.programId) return;
    if (c.status === "playing" && !c.paused && !c.hidden) {
      // 片尾仅按近期有效上报留出余量，不等待断线设备。
      const left = (s.program.duration - c.mediaTime) * 1000;
      if (!s.continuous && Number.isFinite(c.mediaTime) && !c.seeking && c.readyState >= 2 &&
          Number.isFinite(c.at) && Math.abs(c.last - c.at) < 500 && left > 0 && left < 1200) {
        const lag = c.at - s.t0 - s.baselineMs - (c.mediaTime - s.pos) * 1000;
        if (lag > 25) last.tailMs = Math.max(last.tailMs || 0, Math.min(350, Math.ceil(lag)));
      }
      if (s.notReady.includes(c.id)) s.notReady = s.notReady.filter(id => id !== c.id);
      if (last.t0 === s.t0 && Number.isFinite(c.firstAt) && !last.first.some(x => x.id === c.id)) {
        last.first.push({ id: c.id, at: c.firstAt, pos: c.firstPos });
      }
    }
  }
  function sample(stats) {
    if (last && (s.continuous || s.t0 === last.t0) && stats.complete !== false && stats.eps != null && last.members.every(id => stats.measuredIds.includes(id))) {
      last.peak = Math.max(last.peak || 0, stats.eps);
      last.count++;
    }
  }
  reset();
  return { reset, prepare, acknowledge, tick, record, sample, rounds };
}
module.exports = { coordinator };

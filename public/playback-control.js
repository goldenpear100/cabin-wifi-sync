// 单位均为毫秒。每个播放页独立学习，不跨节目或声音模式共享。
const PlaybackControl = (() => {
  function median(values) {
    const a = [...values].sort((a,b) => a-b);
    return (a[Math.floor((a.length-1)/2)] + a[Math.floor(a.length/2)]) / 2;
  }
  function learner() {
    const history = new Map();
    let key, points, finished;
    return {
      estimate(k) {
        const a = history.get(k);
        return a?.length ? Math.round(median(a)) : null;
      },
      begin(k) {
        key = k;
        points = [];
        finished = false;
      },
      observe(k, elapsed, progress, valid) {
        if (finished || !points) return;
        if (!valid || key !== k || elapsed > 750) { finished = true; return; }
        if (elapsed < 300) return;
        const lag = elapsed - progress;
        if (lag < -10 || lag > 280) { finished = true; return; }
        points.push(Math.max(0, lag));
        if (elapsed < 600) return;
        finished = true;
        if (points.length < 4 || Math.max(...points) - Math.min(...points) > 55) return;
        const a = history.get(key) || [];
        const value = Math.round(median(points));
        history.set(key, [...a.slice(-4), value]);
        return value;
      }
    };
  }

  function controller() {
    let lastError = 0, next = 0, hold = 0, rate = 1, lastSeek = -Infinity;
    return function decide({ now, elapsed, error, left, ready, recentSeek }) {
      if (now < next) return;
      next = now + 250;
      const size = Math.abs(error);
      const previous = lastError;
      lastError = error;
      const steady = Math.sign(previous) === Math.sign(error);
      const tail = left <= 1800;
      const setRate = value => {
        if (value === rate) return;
        rate = value;
        hold = now + 750;
        return { rate };
      };
      if (!ready || tail) {
        lastError = 0;
        return setRate(1);
      }
      if (elapsed < 700) return;
      if (size > 350 && now - lastSeek > 2000) {
        // 已收到明确的定位完成事件且误差超过半秒，不再多等一轮采样。
        if (!(recentSeek && size > 500) && (!steady || Math.abs(previous) <= 350)) return;
        lastSeek = now;
        next = now + 450;
        lastError = 0;
        rate = 1;
        return { seek: true };
      }
      if (size <= 28 || (rate !== 1 && Math.sign(rate - 1) === Math.sign(error))) return setRate(1);
      if (now < hold) return;
      if (now - lastSeek < 1700 && error < -35) return setRate(size > 105 ? 1.09 : size > 60 ? 1.05 : 1.025);
      if (!steady) return;
      // 滞回和离散档位避免在阈值附近反复重建音频播放管线。
      if (rate === 1 && Math.min(size, Math.abs(previous)) < 60) return;
      const step = size >= 140 ? .05 : size >= 70 ? .03 : .015;
      return setRate(1 - Math.sign(error) * step);
    };
  }
  function seekLead(cost, age, error) {
    if (error >= 0 || !(age >= 0 && age <= 1000 && cost > 0)) return 0;
    return Math.min(200, cost + 40);
  }
  // 纯视频轨避免了重设音轨倍速引发的停顿。短时离群点不触发调速。
  function continuousController() {
    let next = 0, previous = 0, rate = 1;
    return function decide({ now, elapsed, error, ready }) {
      if (now < next) return;
      next = now + 110;
      const prior = previous;
      previous = ready ? error : 0;
      let desired = 1;
      if (ready && elapsed >= 130 && Math.sign(prior) === Math.sign(error)) {
        const size = Math.min(Math.abs(error), Math.abs(prior));
        if (size > 250) return { seek:true };
        if (size >= (rate === 1 ? 9 : 3)) {
          const step = size > 65 ? .07 : size > 24 ? .035 : size > 10 ? .012 : .005;
          desired -= step * Math.sign(error);
        }
      }
      if (desired !== rate) {
        rate = desired;
        return { rate };
      }
    };
  }
  return { learner, controller, seekLead, continuousController };
})();
if (typeof module !== "undefined") module.exports = PlaybackControl;

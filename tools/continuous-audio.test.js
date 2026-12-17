const test = require("node:test");
const assert = require("node:assert/strict");
const { ContinuousMovie } = require("../public/continuous");

function movieAtResume() {
  const scheduled = [];
  const ctx = {
    state: "running", currentTime: 10, baseLatency: .01, outputLatency: .01,
    destination: {},
    createBufferSource() {
      return {
        playbackRate: { setValueAtTime() {} },
        connect() {},
        start(at, offset) { scheduled.push({ at, offset }); },
        stop() {}, disconnect() {}
      };
    }
  };
  const movie = Object.create(ContinuousMovie.prototype);
  Object.assign(movie, { ctx, period: 13, ready: true, closed: false, error: null,
    sound: {}, source: null, originPos: 0 });
  return { movie, scheduled };
}

test("恢复到非零节目位置时，音频排程误差使用本次恢复位置", () => {
  const { movie, scheduled } = movieAtResume();
  movie.soundAt(10000, 10300, 5.5, true);
  assert.equal(movie.audioAt, 10300);
  assert.equal(movie.audioScheduleErrorMs, 0);
  assert.equal(scheduled.length, 1);
  assert.ok(Math.abs(scheduled[0].at - 10.28) < 1e-12);
  assert.equal(scheduled[0].offset, 5.5);
});

test("迟到后重新排程时，排程误差按定位后的目标进度计算", () => {
  const { movie, scheduled } = movieAtResume();
  movie.soundAt(10200, 10000, 5.5, true);
  assert.equal(movie.audioAt, 10230);
  assert.equal(movie.audioScheduleErrorMs, 0);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].at, 10.01);
  assert.ok(Math.abs(scheduled[0].offset - 5.73) < 1e-12);
});

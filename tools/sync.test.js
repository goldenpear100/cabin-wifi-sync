const { test } = require("node:test");
const assert = require("node:assert/strict");
const { measure } = require("../sync");
const session = { t0: 1000, program: { id: "main", duration: 13.072834 } };
const sample = (mediaTime, extra = {}) => ({
  age: 0, at: 15000, start: 1000, run: 1000, programId: "main",
  mediaTime, status: "playing", rate: 1, readyState: 4, ...extra,
});
const compare = (...rows) => measure(rows, session, 15000);
test("按倍速对齐不同采样时刻，跨循环取最短弧", () => {
  const r = compare(sample(13, { at: 14900, rate: 1.05 }), sample(.032166), sample(.02));
  assert.ok(Math.abs(r.eps - 12.166) < .001);
  assert.equal(r.measuredCount, 3);
});
test("真实落后 500 ms 仍须报告", () => {
  assert.ok(Math.abs(compare(sample(2), sample(2.5)).eps - 500) < .001);
});
test("排除失效报告，不混用不同媒体、轮次或播放状态", () => {
  for (const fields of [{ run: 50 }, { programId: "other" }, { age: 700 }, { at: 14000 },
    { paused: true }, { seeking: true }, { hidden: true }, { readyState: 1 }, { rate: 0 },
    ...["buffering","idle","broadcast","insert","stalled"].map(status => ({ status }))]) {
    const r = compare(sample(2), sample(9, fields));
    assert.equal(r.eps, null);
    assert.equal(r.activeCount, 2);
    assert.equal(r.measuredCount, 1);
  }
});
test("未知片长不给假值", () => {
  assert.equal(measure([sample(1),sample(2)], {...session,program:{id:"main", duration:0}},15000).eps,null);
});

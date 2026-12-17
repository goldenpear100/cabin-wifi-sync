const { test } = require("node:test");
const assert = require("node:assert/strict");
const { measure } = require("../sync");
const session = {
  t0: 1000, mode: "scheduled", aligned: true, continuous: true,
  program: { id: "main", duration: 13 }, release: { members: ["A", "B"] },
};
function sample(id, absoluteTime, fields = {}) {
  return { id, absoluteTime, mediaTime: absoluteTime % 13, age: 0, at: 15000,
    start: 1000, run: 1000, programId: "main", rate: 1, status: "playing", readyState: 4, ...fields };
}
const A = sample("A", 14);
const B = sample("B", 14.01);
const compare = (...rows) => measure(rows, session, 15000);

test("连续时间跨边界只差 10 ms，落后一整圈仍记为 13000 ms", () => {
  assert.equal(compare(sample("A", 12.995), sample("B", 13.005)).eps, 10);
  assert.equal(compare(A, sample("B", 1)).eps, 13000);
  assert.equal(compare(A, sample("B", 14.03)).eps, 30);
  assert.equal(compare(A, B).complete, true);
});

test("连续时间缺失不退回圈内位置，老版逐轮放行的片头片尾保留真实距离", () => {
  for (const absoluteTime of [null, undefined, NaN, Infinity]) {
    const r = compare(A, { ...B, absoluteTime });
    assert.equal(r.eps, null);
    assert.equal(r.complete, false);
    assert.deepEqual(r.measuredIds, ["A"]);
  }
  const rows = [sample("A", .01), sample("B", 12.99)];
  assert.equal(measure(rows, { ...session, continuous: false }, 15000).eps, 12980);
  assert.equal(measure(rows, { ...session, aligned: false, continuous: false }, 15000).eps, 20);
});

test("异步到达的相邻上报不能互相外推，丢失的刻度留下采样跨度", () => {
  const stale = sample("B", 13.95, { at: 14750 });
  for (const gap of [65.01, 241, 250]) {
    const r = compare(A, { ...stale, at: 15000 - gap });
    assert.equal(r.eps, null);
    assert.ok(Math.abs(r.spreadMs - gap) < 1e-6);
    assert.equal(r.complete, false);
    assert.deepEqual(r.measuredIds, ["A"]);
  }
  const subset = compare(stale, sample("C", 14.05), A);
  assert.equal(subset.eps, 50);
  assert.equal(subset.spreadMs, 250);
  assert.equal(subset.complete, false);
  assert.deepEqual(subset.measuredIds, ["C", "A"]);
});

test("按最新实测时刻对齐同刻度的不同倍速，刷新时间不改变实测结果", () => {
  const rows = [sample("A", 13.9085, { at: 14935, rate: 1.1 }), sample("B", 14)];
  for (const now of [15000, 15350]) {
    const r = measure(rows, session, now);
    assert.equal(r.eps, 20);
    assert.equal(r.spreadMs, 65);
    assert.equal(r.complete, true);
  }
});

test("全员覆盖须核对当轮名单和在线成员，漏报、隐藏、设备替换不可抵消", () => {
  const C = sample("C", 14);
  assert.equal(compare(A, C).complete, false);
  assert.equal(compare(A, B, { ...C, hidden: true }).complete, false);
  assert.equal(compare(A, { ...B, age: 3000 }, C).complete, false); // 后加入的 C 不替代离线参测端 B
  assert.equal(compare(A, B, C).complete, true);
  assert.equal(compare(A, B, { ...C, age: 3000 }).complete, true);
  assert.equal(compare(A).complete, false);
  assert.equal(compare().spreadMs, null);
});


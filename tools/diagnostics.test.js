const test = require("node:test");
const assert = require("node:assert/strict");
const { recorder } = require("../diagnostics");

function read(log) {
  let result;
  log.download({
    writeHead(code, headers) {
      assert.equal(code, 200);
      assert.match(headers["Content-Disposition"], /attachment.*\.json/);
    },
    end(text) { result = JSON.parse(text); }
  }, 10000);
  return result;
}

test("停止后保留数据，重播不会清空记录，闲置上报不挤占容量", () => {
  const log = recorder();
  log.state(1, { status: "playing" }, "play");
  log.report(930, { id: "A", diagnostic: { reportGap: 251, dropped: 0, events: [["waiting", 900]] },
    ip: "omitted", token: "omitted" }, 0);
  log.state(1000, { status: "idle" }, "stop");
  log.report(3000, { id: "A" }, 930);
  log.state(4000, { status: "playing" }, "play");
  const { records } = read(log);
  assert.equal(records.length, 4);
  assert.equal(records[1].receiveGap, 930);
  assert.equal(records[1].reportGap, 251);
  assert.equal(records[1].dropped, 0);
  assert.equal(records[1].events[0][0], "waiting");
  assert(!JSON.stringify(records).includes("omitted"));
});

test("容量满后按顺序导出最近记录并注明覆盖数量", () => {
  const log = recorder(3);
  for (let t = 1; t <= 8; t++) log.push({ t, eps: null });
  const { records, meta } = read(log);
  assert.equal(meta.overwritten, 5);
  assert.deepEqual(records.map(r => r.t), [6, 7, 8]);
  assert.equal(records[0].eps, null);
});

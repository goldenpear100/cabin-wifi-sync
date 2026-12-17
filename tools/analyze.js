// 使用 node tools/analyze.js 诊断.json。按 run 区分每次启动或恢复。
const fs = require("node:fs");
function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a,b)=>a-b);
  const round = x => Number.isFinite(x) ? Math.round(x*1000)/1000 : null;
  return { n:sorted.length, p95:round(sorted[Math.ceil(.95*sorted.length)-1]),
    peak:round(sorted.at(-1)), over:sorted.filter(x=>x>=30).length };
}
function analyze(input) {
  const {meta,records} = input.diag || input;
  const starts = new Map();
  for (const x of records) if(x.type==="state" && x.status==="playing" && x.run && !starts.has(x.run))
    starts.set(x.run,x);
  const rows=[];
  for (const [run,s] of starts) {
    const ids = s.members || [], frames = new Map(), events={}, reportIds=new Set();
    const points=[], boundary=[], early=[], audioSchedule=[], audioTracking=[];
    let missing=0;
    for (const r of records) {
      if (r.run!==run || r.ignored) continue;
      if (r.type==="sample") {
        const t=(r.slot ?? r.t)-run;
        if (t<0) continue;
        if (r.eps==null || r.complete===false || !ids.every(id=>r.measuredIds?.includes(id))) {
          missing++;
          continue;
        }
        points.push(r.eps);
        if (r.boundary) boundary.push(r.eps);
        if (t<3000) early.push(r.eps);
      }
      if (r.type!=="report") continue;
      if (Number.isFinite(r.audioScheduleErrorMs) && r.status==="playing") audioSchedule.push(Math.abs(r.audioScheduleErrorMs));
      if (Number.isFinite(r.audioErrorMs) && r.status==="playing") audioTracking.push(Math.abs(r.audioErrorMs));
      for(const [e] of r.events||[]) events[e]=(events[e]||0)+1;
      if (r.status==="playing") reportIds.add(r.id);
      for(const [pts,at] of r.frames||[]) {
        if (!frames.has(pts)) frames.set(pts,new Map());
        // 重复定位时保留各端首次呈现。
        if (!frames.get(pts).has(r.id)) frames.get(pts).set(r.id,at);
      }
    }
    const expected=[...new Set([...ids,...reportIds])];
    const matched=[], edge=[];
    for (const [pos,group] of frames) {
      if (expected.length<2 || !expected.every(id=>group.has(id))) continue;
      const values=[...group.values()];
      const spread=Math.max(...values)-Math.min(...values);
      matched.push(spread);
      const period=s.duration*1000;
      if(pos>=period-1000 && Math.abs(pos-period*Math.round(pos/period))<=1000) edge.push(spread);
    }
    rows.push({run,loop:s.loop, reason:s.reason, expected, continuous:!!s.continuous,
      heads:stats(points), early:stats(early),boundary:stats(boundary),missing,
      frames:stats(matched),unmatched:frames.size-matched.length,edgeFrames:stats(edge),
      audioSchedule:stats(audioSchedule),audioTracking:stats(audioTracking),events});
  }
  return {policy:meta.policy||"original",overwritten:meta.overwritten,
    note:"单位 ms。over 为 ≥30 ms。早期取开始后 3 秒。帧为同一媒体时间戳的预计显示差。audioTracking 是浏览器音轨位置模型相对主时钟的误差，不是扬声器测量值。缺样包括中断。无回调、无匹配或记录已覆盖时不能判定全程。",rows};
}
if (require.main === module) {
  if (process.argv.length<3) throw Error("请传入诊断 JSON 文件路径");
  for (const file of process.argv.slice(2)) console.log(JSON.stringify(analyze(JSON.parse(fs.readFileSync(file,"utf8"))),null,2));
}
module.exports={analyze};

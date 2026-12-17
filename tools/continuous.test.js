const test = require("node:test");
const assert = require("node:assert/strict");
const {coordinator} = require("../alignment");
const {continuousController} = require("../public/playback-control");
const {analyze} = require("./analyze");

function setup() {
  const s = {seq:1, program:{id:"p",duration:13},programId:"p"};
  const a=coordinator(s,()=>["A","B"],()=>{});
  Object.assign(s,{aligned:true,continuous:true,loop:1});
  a.prepare("start",0,100);
  const ready=(id,extra={})=>a.acknowledge({id,seq:s.seq,programId:"p",pos:s.pos,duration:13,
    ready:true,continuous:true,startupMs:id==="A"?100:220,...extra},150);
  return {s,a,ready};
}
test("循环不重复放行，不重置时间，不混入旧版冷启动数据",()=>{
  const {a,s,ready}=setup();
  ready("A");ready("B");a.tick(200);
  assert.equal(s.t0,2000);
  assert.equal(s.baselineMs,0);
  assert.deepEqual(s.release.waits,{A:0,B:0});
  for(let i=1;i<=75;i++){
    a.tick(2000+13000*i);
    assert.equal(s.seq,2);
    assert.equal(s.t0,2000);
    assert.equal(s.loop,i+1);
    assert.equal(s.pending,null);
    assert.equal(a.rounds.at(-1).t0,2000+i*13000);
  }
  assert.equal(a.rounds.length,40);
  a.sample({complete:true,eps:35,measuredIds:["A","B"]});
  assert.equal(a.rounds.at(-1).peak,35);
});
test("提前发出的插播在下一圈生效，只在打断时冻结",()=>{
  const {a,s,ready}=setup();
  ready("A");ready("B");a.tick(200);
  s.insert={t0:15100,dur:15000};
  a.tick(15000);assert.equal(s.loop,2);
  a.tick(29000);assert.equal(s.loop,2);
});
test("撤销、重新准备和整组回退均需有效回执",()=>{
  const {a,s,ready}=setup();
  ready("A");ready("A",{ready:false,continuous:undefined});
  ready("B");a.tick(200);
  assert.equal(s.t0,0);
  ready("A",{compatibility:true,ready:false});
  assert.equal(s.continuous,false);
  assert.deepEqual(s.pending.ready,[]);
  assert(!ready("B",{seq:1}));
  ready("A",{continuous:false});ready("B",{continuous:false});
  a.tick(300);assert.equal(s.t0,2100);
});
test("连续播放控制器在片尾仍纠偏，孤立误差不触发定位",()=>{
  const decide=continuousController();
  const step=(now,error)=>decide({now,elapsed:now,error,left:100,ready:true});
  assert.equal(step(200,-500),undefined);
  assert.equal(step(340,5),undefined);
  step(480,-19);
  assert.deepEqual(step(620,-18),{rate:1.012});
  assert.deepEqual(step(750,-2),{rate:1});
  step(900,510);assert.deepEqual(step(1040,540),{seek:true});
});
test("预计显示差按同一帧匹配，缺失帧单列",()=>{
  const r=analyze({meta:{},records:[
    {type:"state",status:"playing",run:2000,duration:13,members:["A","B"]},
    {type:"report",id:"A",run:2000,status:"playing",audioErrorMs:-8,audioScheduleErrorMs:0,frames:[[13000,13005],[13042,13045]]},
    {type:"report",id:"B",run:2000,frames:[[13000,13035]]}
  ]}).rows[0];
  assert.equal(r.frames.over,1);
  assert.equal(r.edgeFrames.peak,30);
  assert.equal(r.unmatched,1);
  assert.equal(r.audioTracking.peak,8);
  assert.equal(r.audioSchedule.peak,0);
});

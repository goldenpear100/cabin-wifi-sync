const test = require("node:test");
const assert = require("node:assert/strict");
const { learner, controller, seekLead } = require("../public/playback-control");
const { coordinator } = require("../alignment");

test("每轮仅学习一次，拒绝隐藏、换音频模式、异常耗时及不稳定的进度", () => {
  const l = learner();
  function round(delay, key="p", valid=true) {
    l.begin("p");
    for (let t=300;t<=700;t+=25) l.observe(key,t,t-delay,valid);
  }
  round(160); round(150); round(255);
  round(310); round(55,"muted"); round(40,"p",false);
  l.begin("p");
  for (let t=300;t<=600;t+=25) l.observe("p",t,t-(t<450?80:200),true);
  assert.equal(l.estimate("p"),160);
  assert.equal(l.estimate("muted"),null);
});

test("恢复时快端限幅，慢端不提前，片尾等待有上限", () => {
  const s = { seq:1,program:{id:"p",duration:13},programId:"p" };
  const a = coordinator(s,()=>["A","B"],()=>{});
  s.aligned=true;
  a.prepare("resume",11.7,100);
  for(const [id,startupMs] of [["A",80],["B",260]]) {
    assert(a.acknowledge({id,startupMs,ready:true,seq:1,pos:11.7,duration:13},150));
  }
  a.tick(200);
  assert.deepEqual(s.release.waits,{A:120,B:0});
  assert.equal(s.baselineMs,260);
  a.record({id:"A",run:s.t0,programId:"p",status:"playing",readyState:4,
    at:s.t0+1400,last:s.t0+1410,mediaTime:12.3});
  a.tick(2709);
  assert.equal(s.status,"playing");
  a.tick(2711);
  assert.equal(s.status,"looping");
  assert.equal(s.baselineMs,0);
});

test("定位补偿仅使用近期耗时，限幅且不放大超前误差", () => {
  assert.equal(seekLead(100,600,-500),140);
  assert.equal(seekLead(300,100,-500),200);
  assert.equal(seekLead(100,1200,-500),0);
  assert.equal(seekLead(100,100,500),0);
});

test("已确认大幅回拨时直接纠偏，短片尾与未缓冲时仍不跳转", () => {
  const decide = controller();
  const sample = { elapsed: 2000, error: -550, recentSeek: true, ready: true, left: 5000 };
  assert.equal(decide({...sample,now:2000,left:1360}),undefined);
  assert.equal(decide({...sample,now:2250,ready:false}),undefined);
  assert.deepEqual(decide({...sample,now:2500}),{seek:true});
});

test("瞬时尖峰不跳转，持续偏差分档，恢复后回到原速", () => {
  const decide=controller();
  const step=(now,error,left=5000)=>decide({now,elapsed:now,error,left,ready:true});
  assert.equal(step(450,-420),undefined);
  assert.equal(step(750,-5),undefined);
  assert.equal(step(1000,-100),undefined);
  assert.deepEqual(step(1250,-90),{rate:1.03});
  assert.equal(step(1500,-80),undefined);
  assert.deepEqual(step(1750,-25),{rate:1});
  assert.equal(step(2000,-510),undefined);
  assert.deepEqual(step(2250,-520),{seek:true});
  assert.equal(step(2500,-500),undefined);
  for(let now=3000;now<4400;now+=250)assert.equal(step(now,-490,1500),undefined);
});

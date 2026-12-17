// 独立回环地址、独立 Chrome 进程。仅开发测试用，需 playwright 和 Chrome。
const {chromium} = require("playwright");
const {spawn} = require("node:child_process");
const {once} = require("node:events");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const sleep = ms => new Promise(r=>setTimeout(r,ms));
const mode = process.argv[2] || "long";
const port = Number(process.env.TEST_PORT || 18932);
const root = "http://127.0.0.1:" + port;
const cwd = path.resolve(__dirname,"..");
async function api(url,payload) {
  const r = await fetch(root+"/api/"+url,payload?{method:"POST",body:JSON.stringify(payload)}:{});
  return r.json();
}
const command = (type,extra) => api("command",{type,...extra});
async function until(check,ms=12000) {
  const end = Date.now()+ms;
  let s;
  while (Date.now()<end) {
    s = await api("state");
    if (check(s)) return s;
    await sleep(125);
  }
  console.log(s.session, s.clients);
  throw Error("timeout: " + String(check));
}
async function run() {
  const proc = spawn(process.execPath,["server.js"],{cwd,windowsHide:true,stdio:["ignore","pipe","inherit"],
    env:{...process.env,HOST:"127.0.0.1",PORT:String(port)}});
  const browsers=[],pages=[],errors=[];
  try {
    await Promise.race([once(proc.stdout,"data"),once(proc,"exit").then(()=>{throw Error("failed to start")})]);
    for(const id of ["A","B","C"]) {
      const b = await chromium.launch({channel:"chrome",headless:true});
      browsers.push(b);
      const touch = mode==="mobile" || mode==="visibility";
      const p = await b.newPage(touch ? { ...require("playwright").devices["Pixel 7"] } : {});
      if (touch) {
        // 桌面 Chrome 触屏配置，按终端给请求和响应各增加 3 / 9 / 15 ms。
        const delay={A:3,B:9,C:15}[id];
        await p.addInitScript(ms=>{
          const original = window.fetch.bind(window);
          const wait = () => new Promise(r=>setTimeout(r,ms));
          window.fetch=async (...args)=>{
            await wait();
            const r=await original(...args);
            await wait();
            return r;
          };
          if (ms===15) {
            let hidden=false;
            Object.defineProperty(document,"hidden",{get:()=>hidden});
            window.simulateHide=v=>{hidden=v;document.dispatchEvent(new Event("visibilitychange"));};
          }
        },delay);
        if (id==="C") await p.route("**/media/loops/*.mp4",async route=>{await sleep(1300);await route.continue()});
      }
      pages.push(p);
      p.on("pageerror",e=>{console.error(e);errors.push(e.message)});
      p.on("console",m=>{ if (["error","warning"].includes(m.type())) console.log(id,m.text()); });
      if (mode==="fallback" && id==="C") await p.addInitScript(()=>{ window.MediaSource=undefined; });
      await p.goto(root+"/?id="+id);
      if(touch) {
        if(id!=="C" || mode==="mobile") await p.locator(".stage").tap();
      } else await p.locator(".stage").click();
      await p.evaluate(()=>{
        window.framesSeen=[];
        const tick=(_,f)=>{
          if(S.status==="playing") framesSeen.push([S.run, masterAt(f.expectedDisplayTime), f.mediaTime, f.presentedFrames]);
          video.requestVideoFrameCallback(tick);
        };
        video.requestVideoFrameCallback(tick);
      });
    }
    const admin = await browsers[0].newPage();
    admin.on("pageerror",e=>errors.push(e.message));
    await admin.goto(root+"/admin");
    await until(s=>s.activeCount===3);
    await admin.locator("#btnPlay").click();
    await sleep(1500);
    const details = () => Promise.all(pages.map(p=>p.evaluate(()=>({state:S.status, audio:audio.ctx?.state,
      time:video.currentTime, duration:video.duration, paused:video.paused, error:video.error?.message, sound:!!movie?.source,
      scheduleError:movie?.audioScheduleErrorMs, ready:movie?.ready, events:traceEvents,
      ranges:Array.from({length:video.buffered.length},(_,i)=>[video.buffered.start(i),video.buffered.end(i)])}))));
    const measuredDetails=await details();
    console.log(measuredDetails);
    const first = await until(s=>s.complete);
    const t0 = first.session.t0, period = first.session.program.duration;
    console.log("start", t0, period, first.session.continuous, first.eps);
    assert.equal(first.session.continuous,mode!=="fallback");
    if (mode==="visibility") {
      await pages[2].locator(".stage").tap();
      await sleep(600);
      assert(await pages[2].evaluate(()=>!!movie.source && audio.ctx.state==="running"));
      await pages[2].evaluate(()=>{ simulateHide(true);video.pause(); });
      await sleep(1800);
      assert.equal((await api("state")).complete,false);
      await pages[2].evaluate(()=>simulateHide(false));
      await sleep(2400);
      const restored=await until(s=>s.complete && s.eps<30);
      assert.equal(restored.session.t0,t0);
      assert(await pages[2].evaluate(()=>!!movie.source));
      console.log("restored",restored.eps);
    } else if (mode==="breaks") {
      await sleep(1800);
      await command("insert");
      await until(s=>s.clients.every(c=>c.status==="insert"));
      await sleep(700);
      assert((await Promise.all(pages.map(p=>p.evaluate(()=>!!movie?.source)))).every(x=>!x),"program audio stops during insert");
      await command("resume");
      const resumed = await until(s=>s.session.release?.reason==="resume");
      await command("broadcast",{dur:1400});
      assert.equal((await command("insert")).ok,false);
      await until(s=>s.clients.every(c=>c.status==="broadcast"));
      assert((await Promise.all(pages.map(p=>p.evaluate(()=>!!movie?.source)))).every(x=>!x),"program audio stops during broadcast");
      const next = await until(s=>s.complete && s.session.t0>resumed.session.t0);
      assert.equal(next.session.pos,resumed.session.pos);
      assert((await Promise.all(pages.map(p=>p.evaluate(()=>!!movie?.source)))).every(Boolean),"program audio is rescheduled after broadcast");
      console.log("resumed",next.session.pos,next.eps);
      await until(s=>s.session.loop>=2 && s.complete,20000);
      await pages[2].reload();
      await pages[2].locator(".stage").click();
      await sleep(3800);
      const joined=await until(s=>s.complete && s.eps<30);
      assert.equal(joined.session.t0,next.session.t0);
      await pages[1].evaluate(()=>{video.currentTime-=.55});
      await sleep(3200);
      const recovered=await until(s=>s.complete && s.eps<30);
      console.log("recovered",recovered.eps);
      await pages[0].locator("#sound").click();
      await sleep(200);
      assert(!await pages[0].evaluate(()=>!!movie.source));
      await pages[0].locator("#sound").click();
      await sleep(200);
      assert(await pages[0].evaluate(()=>!!movie.source));
    } else {
      const cycles=Number(process.argv[3] || (mode==="long"?9:1));
      for(let i=1;i<=cycles;i++) {
        const s=await until(s=>s.session.loop>i && s.complete && s.serverNow>=t0+i*period*1000+1250,23000);
        console.log("loop", i+1, s.summary);
        if(mode!=="fallback") assert.equal(s.session.t0,t0);
      }
    }
    console.log(await details());
    const s=await api("state");
    const frames=await Promise.all(pages.map(p=>p.evaluate(()=>window.framesSeen||[])));
    await command("stop");
    await sleep(480);
    assert((await details()).every(x=>!x.sound && x.paused));
    const diag=await api("diagnostics.json");
    const r=diag.records;
    const events=r.filter(x=>x.type==="report").flatMap(x=>x.events||[]).filter(e=>e[1]>t0 && e[1]<s.serverNow);
    const count={};
    for (const [k] of events) count[k]=(count[k]||0)+1;
    const a=r.filter(x=>x.type==="sample" && x.complete).map(x=>x.eps).sort((a,b)=>a-b);
    const boundaries=frames.map(rows=>rows.flatMap(([run,at,x],i)=>{
      const prev=rows[i-1];
      if(!prev || prev[0]!==run || Math.floor((x+.0001)/period)===Math.floor((prev[2]+.0001)/period))return [];
      return [[at-t0,x,at-prev[1]]];
    }));
    const result={mode,browser:browsers[0].version(),summary:s.summary,p95:a[Math.ceil(a.length*.95)-1],count,
      frames:frames.map(r=>r.length),boundaries,errors};
    console.log(JSON.stringify(result));
    fs.writeFileSync(path.join(cwd,"docs","browser-"+mode+".json"),JSON.stringify({result,diag,frames}));
    assert.deepEqual(errors,[]);
    if(["long","smoke","mobile"].includes(mode)) {
      assert.equal(s.summary.over,0);
      const slots=r.filter(x=>x.type==="sample").map(x=>x.slot);
      assert.equal(slots.length, new Set(slots).size);
      const played = r.filter(x=>x.type==="report" && x.status==="playing" && x.run===t0 && x.at<=s.serverNow && x.at >= t0+100);
      assert(played.length>10 && played.every(x=>x.audioRunning), "audio source");
      assert(measuredDetails.every(x=>Number.isFinite(x.scheduleError) && Math.abs(x.scheduleError)<1.5),"audio scheduled for T0");
      assert(s.summary.boundaryFull>0);
      for(const e of ["waiting","seeking","pause","ended","correctSeek","stalled"]) assert(!count[e],e);
      assert(boundaries.every(b=>b.length===s.session.loop-1));
    }
  } finally {
    await Promise.all(browsers.map(b=>b.close()));
    proc.kill();
  }
}
run().catch(e=>{console.error(e);process.exitCode=1});

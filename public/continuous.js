// 视频只启动一次。用同一分段的整数倍时间戳扩展缓冲，不在边界切换资源。
class ContinuousMovie {
  constructor(video, asset, ctx, failed) {
    this.video = video;
    this.asset = asset;
    this.ctx = ctx;
    this.period = asset.period;
    this.failed = failed;
    this.abort = new AbortController();
    this.offset = this.count = this.removed = 0;
    this.ready = false;
    this.deadline = setTimeout(() => this.fail(Error("循环素材准备超时")), 6500);
    this.load().catch(e => this.fail(e));
  }
  fail(e) {
    if (this.closed || this.error) return;
    clearTimeout(this.deadline);
    this.error = e;
    this.stopSound();
    this.failed(e);
  }
  async load() {
    const mime = 'video/mp4; codecs="' + this.asset.codec + '"';
    if (!this.ctx || !window.MediaSource?.isTypeSupported(mime)) throw Error("浏览器不支持连续缓存");
    const ms = this.ms = new MediaSource();
    const signal = this.abort.signal;
    const open = new Promise(resolve => ms.addEventListener("sourceopen", resolve, {once:true, signal}));
    this.video.src = this.url = URL.createObjectURL(ms);
    this.video.addEventListener("error", () => this.fail(Error("视频解码失败")), { signal });
    const get = async ext => {
      const r = await fetch(this.asset.base + ext, {signal});
      if (!r.ok) throw Error("循环素材加载失败 " + r.status);
      return r.arrayBuffer();
    };
    const [bytes, sound] = await Promise.all([get(".mp4"),
      get(".flac").then(buf => this.ctx.decodeAudioData(buf)), open]);
    if (this.closed) return;
    if (Math.abs(sound.duration - this.period) > .002) throw Error("音画长度不一致");
    this.sound = sound;
    this.bytes = bytes;
    this.sb = ms.addSourceBuffer(mime);
    this.sb.addEventListener("error", () => this.fail(Error("分段追加失败")), { signal });
    this.sb.addEventListener("updateend", () => this.pump(), {signal});
    this.video.addEventListener("timeupdate", () => this.pump(), {signal});
    this.pump();
  }
  pump() {
    if (this.closed || this.error || !this.sb || this.sb.updating) return;
    const p = this.period, cur = this.video.currentTime;
    try {
      const past = Math.floor(cur / p) - 1;
      if (past > this.removed) {
        this.removed = past;
        this.sb.remove(0, past * p - .001);
        return;
      }
      if (this.count < 2 || this.count * p - cur < Math.max(1.4 * p, 3)) {
        this.sb.timestampOffset = this.count * p;
        this.sb.appendBuffer(this.bytes);
        this.count++;
        return;
      }
      clearTimeout(this.deadline);
      this.ready = true;
    } catch (e) { this.fail(e); }
  }
  // 迟到/重新对齐时，把累计位置映射到已缓冲的等价一圈。
  local(job) {
    if (job.local == null) {
      const p = this.period;
      const phase = ((job.pos % p) + p) % p;
      const cycle = Math.max(0, Math.round((this.video.currentTime - phase) / p));
      job.local = phase + cycle * p;
      this.offset = job.pos - job.local;
    }
    return job.local;
  }
  get time() { return this.video.currentTime + this.offset; }
  stopSound() {
    if (!this.source) return;
    this.source.stop();
    this.source.disconnect();
    this.source = null;
    this.audioErrorMs = null;
    this.audioScheduleErrorMs = null;
  }
  // 以主时钟为基准在 Web Audio 渲染线程调度，整段循环不重复创建音源。
  soundAt(now, t0, pos, enabled) {
    const ctx = this.ctx;
    if (!enabled || ctx?.state !== "running" || !this.ready || this.closed || this.error) {
      this.stopSound();
      return;
    }
    if (this.source && now < this.nextCheck) return;
    const latency = Math.min(.4, (ctx.baseLatency || 0) + (ctx.outputLatency || 0));
    const desired = pos + (now - t0) / 1000 + latency;
    const t = ctx.currentTime;
    if (this.source) {
      this.position += (t - this.contextAt) * this.rate;
      this.contextAt = t;
      this.audioErrorMs = (this.position - desired) * 1000;
      if (Math.abs(this.audioErrorMs) < 14) {
        this.rate = 1 - Math.max(-.003, Math.min(.0012, this.audioErrorMs / 5000));
        this.source.playbackRate.setValueAtTime(this.rate, t);
        this.nextCheck = now + 500;
        return;
      }
      this.stopSound();
    }
    const wait = Math.max(.01, pos - desired);
    const node = this.source = ctx.createBufferSource();
    node.buffer = this.sound;
    node.loop = true;
    node.connect(ctx.destination);
    this.sourceAt = this.contextAt = t + wait;
    this.audioAt = now + wait * 1000 + latency * 1000;
    this.position = desired + wait;
    // 每次恢复或重新定位都会建立新的排程基准。用本次目标位置 pos
    // 计算之后的累计播放时间，不能沿用首次构造 movie 时的 originPos。
    this.audioScheduleErrorMs = this.audioAt - (t0 + (this.position - pos) * 1000);
    this.rate = 1;
    this.nextCheck = now + wait * 1000 + 500;
    node.start(this.contextAt, this.position % this.period);
  }
  close() {
    this.closed = true;
    clearTimeout(this.deadline);
    this.stopSound();
    this.abort.abort();
    if (this.url) URL.revokeObjectURL(this.url);
  }
}
if (typeof module !== "undefined") module.exports = { ContinuousMovie };

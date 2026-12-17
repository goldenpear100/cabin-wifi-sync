// 仅制作新素材时使用 FFmpeg。运行服务器与播放已准备的节目不依赖 FFmpeg。
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const root = path.resolve(__dirname, "..", "media");
const cache = path.join(root, "loops");
const ffmpeg = process.env.FFMPEG || "ffmpeg";
const run = args => execFileSync(ffmpeg, ["-nostdin", "-hide_banner", "-loglevel", "error", ...args], {
  maxBuffer: 32 * 1024 * 1024, windowsHide: true
});
function prepare(file) {
  const src = path.resolve(file);
  if (![root, path.join(root, "programs")].includes(path.dirname(src))) throw Error("请选择 media 或 media/programs 下的视频");
  if (fs.statSync(src).size > 16 * 1024 * 1024) throw Error("连续缓存仅用于不超过 16 MiB 的短片");
  const key = crypto.createHash("sha256").update(fs.readFileSync(src)).digest("hex");
  fs.mkdirSync(cache, { recursive: true });
  const base = path.join(cache, key);
  // 读取解码后的帧时间戳，要求片头为 0。以视频最后一帧的结束时刻为统一循环周期。
  const info = run(["-i", src, "-map", "0:v:0", "-c", "copy", "-f", "framecrc", "-"]).toString();
  const [, n, d] = info.match(/#tb 0:\s*(\d+)\/(\d+)/) || [];
  const samples = info.split("\n").filter(x => x.startsWith("0,")).map(x => x.split(",").slice(2,4).map(Number));
  const period = Math.max(...samples.map(([p,l]) => p+l)) * n / d;
  if (!/codec_id 0: h264/.test(info) || !samples.length || Math.min(...samples.map(x => x[0])) !== 0 ||
      !Number.isFinite(period) || period < 1 || period > 60) throw Error("需要从零开始、时长 1–60 秒的 H.264 短片");
  // 音轨只解码一次，按视频时长补齐静音。拒绝裁掉有声的尾部。
  const pcm = run(["-i", src, "-map", "0:a:0", "-ar", "48000", "-ac", "2", "-f", "s16le", "-"]);
  const bytes = Math.round(period * 48000) * 4;
  for (let i = bytes; i+1 < pcm.length; i+=2) {
    if (Math.abs(pcm.readInt16LE(i)) > 16) throw Error("音轨有声部分超过画面时长，请先对齐片尾");
  }
  run(["-y", "-i", src, "-map", "0:v:0", "-c", "copy", "-movflags", "+frag_keyframe+delay_moov+default_base_moof+skip_trailer", base + ".mp4"]);
  const buf = fs.readFileSync(base + ".mp4");
  const config = buf.indexOf("avcC");
  if (config < 0 || buf.indexOf("moof") < 0) throw Error("找不到 H.264 配置或视频分段");
  const codec = "avc1." + buf.subarray(config + 5, config + 8).toString("hex");
  run(["-y", "-i", src, "-map", "0:a:0", "-af", "aresample=48000,apad,atrim=end_sample=" + bytes/4,
    "-ac", "2", "-sample_fmt", "s16", "-c:a", "flac", base + ".flac"]);
  const manifest = { period, codec, frames:samples.length, sampleRate:48000, samples:bytes/4 };
  fs.writeFileSync(base + ".json", JSON.stringify(manifest, null, 2) + "\n");
  console.log(path.basename(src), key, manifest);
}
if (require.main === module) {
  if (process.argv.length < 3) throw Error("用法 node tools/prepare-loop.js media/programs/文件.mp4");
  for (const file of process.argv.slice(2)) prepare(file);
}

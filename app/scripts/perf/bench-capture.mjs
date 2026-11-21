// 采集主线程每帧的几段开销：原生助手回传的解析（JSON + base64）→ pHash 去重 → 存帧（编码 + sha256 + 写文件 + 写库）。
// 去重用引擎的 FrameDeduper，存帧用引擎的 Store.saveFrame（编码设置取 CaptureRules 的默认值），都对着临时数据目录。
// 原生助手 PNG 模式截到的是 PNG（带 alpha），这里把样本帧转成 RGBA PNG 来模拟；raw 模式（引擎现在用的）助手把 RGBA 像素写进
// 临时文件，这里同样把样本写成 raw 文件、按引擎的读法读回来，再走同样的去重 / 存帧。--alt 另外测几种备选编码（只用 sharp）。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  TUNE_SHARP_LABELS, applyTuneSharp, args, cpuSeconds, distDir, importDist, intArg, listFrames, machine, makeTemp, mb,
  peakRssMb, removeTemp, round,
} from "./lib.mjs";

const usage = `
用法：node scripts/perf/bench-capture.mjs --frames <样本帧目录> [选项]

  --frames <dir>     样本帧目录。必填
  --limit <n>        只用前 n 帧（默认 20）
  --reps <n>         每段重复几遍（默认 1）
  --threshold <n>    pHash 去重阈值（默认取 SM_PHASH_THRESHOLD 或 12，和引擎一样）
  --untuned          不调 tuneSharp()（引擎采集主线程启动时会调：关 libvips 缓存、单线程），用来对比
  --alt              另外测几种备选编码（webp 无损 effort 0–2、有损 q82、jpeg q82）
  --dist <dir>       编译产物目录（默认 app/dist-desktop）
`;

const { values } = args({
  frames: { type: "string" }, limit: { type: "string" }, reps: { type: "string" }, threshold: { type: "string" },
  untuned: { type: "boolean" }, alt: { type: "boolean" }, dist: { type: "string" },
}, usage);

const dist = distDir(values.dist);
const files = listFrames(values.frames).slice(0, intArg(values.limit, 20, "limit") || undefined);
const reps = Math.max(1, intArg(values.reps, 1, "reps"));
const threshold = intArg(values.threshold, Number(process.env.SM_PHASH_THRESHOLD ?? 12), "threshold");

const { tuneSharp } = await importDist(dist, "engine/ocr.js");
const { FrameDeduper } = await importDist(dist, "engine/dedupe.js");
const { Store } = await importDist(dist, "engine/store.js");
const { CaptureRules } = await importDist(dist, "engine/config.js");
const { nativeModule } = await importDist(dist, "shared/runtime.js");
const tuning = applyTuneSharp(tuneSharp, { skip: values.untuned }); // 旧版本的编译产物里没有 tuneSharp，如实记 unavailable
const sharp = nativeModule("sharp");

const temp = makeTemp("capture");
try {
  const pngs = [];
  for (const file of files) pngs.push(await sharp(file).ensureAlpha().png({ compressionLevel: 6 }).toBuffer());
  const lines = pngs.map((png) => JSON.stringify({ id: 1, result: { bytes: png.toString("base64"), width: 1920, height: 1080 } }));
  const settings = new CaptureRules(temp).encodeFor(null);
  const store = new Store(temp);
  // raw 模式：同样的像素写成 raw 文件（引擎读的那种），响应只有尺寸
  const native = await importDist(dist, "shared/native.js").catch(() => ({}));
  const rawPath = join(temp, "frame.raw");
  const raws = [];
  for (const png of pngs) {
    const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    raws.push({ data, response: { format: "rgba", path: rawPath, width: info.width, height: info.height, stride: info.width * 4, ppmX: 3779, ppmY: 3779 } });
  }
  // 每帧先替助手把像素写进文件（真实场景里这是助手进程的开销，这里一并算在引擎上，偏保守），再按引擎的读法读回来（读完即删）
  const readRaw = (i) => {
    writeFileSync(rawPath, raws[i].data);
    return native.readRawCapture({ ...raws[i].response }, rawPath);
  };

  async function measure(stage, fn) {
    await fn(0); // 热身
    const cpu = cpuSeconds();
    const wall = performance.now();
    let bytes = 0;
    for (let r = 0; r < reps; r++) for (let i = 0; i < pngs.length; i++) bytes += (await fn(i)) ?? 0;
    const n = pngs.length * reps;
    const row = { stage, "cpu ms/帧": round((cpuSeconds() - cpu) * 1000 / n, 1), "墙钟 ms/帧": round((performance.now() - wall) / n, 1) };
    if (bytes) row["输出 KB/帧"] = Math.round(bytes / n / 1024);
    return row;
  }

  const rows = [];
  rows.push(await measure("助手回传：JSON.parse + base64 解码", (i) => {
    const parsed = JSON.parse(lines[i]);
    Buffer.from(parsed.result.bytes, "base64");
  }));
  const deduper = new FrameDeduper(threshold);
  rows.push(await measure("去重：FrameDeduper.changed（PNG 解码 + 17x16 缩放）", async (i) => { await deduper.changed(pngs[i]); }));
  if (native.readRawCapture) {
    rows.push(await measure("raw：写 + 读 + 删 raw 文件（readRawCapture）", (i) => { readRaw(i); }));
    const rawDeduper = new FrameDeduper(threshold);
    rows.push(await measure("raw：写 + 读 + 删 + FrameDeduper.changed（raw 输入 + 17x16 缩放）", async (i) => { await rawDeduper.changed(readRaw(i)); }));
  }
  // 存帧：每次换一个时间戳；同一张图第二遍会按 content_hash 判重不再写，但编码照样做（和引擎一样）
  let clock = Date.now();
  rows.push(await measure(`存帧：Store.saveFrame（${settings.useTargetSize ? `目标 ${settings.targetSizeKb} KB` : settings.format}）`, async (i) => {
    await store.saveFrame(pngs[i], clock++, "perf.bench", null, settings);
  }));
  if (native.readRawCapture) {
    rows.push(await measure(`raw：写 + 读 + 删 + Store.saveFrame（${settings.useTargetSize ? `目标 ${settings.targetSizeKb} KB` : settings.format}）`, async (i) => {
      await store.saveFrame(readRaw(i), clock++, "perf.bench", null, settings);
    }));
  }
  const saved = store.frameCount();
  store.close();
  if (values.alt) {
    const encode = (label, options) => measure(label, async (i) => (await sharp(pngs[i]).removeAlpha().toColourspace("srgb").webp(options).toBuffer()).length);
    for (const effort of [0, 1, 2]) rows.push(await encode(`备选：webp 无损 effort ${effort}`, { lossless: true, effort }));
    rows.push(await encode("备选：webp 有损 q82", { quality: 82 }));
    rows.push(await measure("备选：jpeg q82", async (i) => (await sharp(pngs[i]).removeAlpha().jpeg({ quality: 82 }).toBuffer()).length));
  }
  console.table(rows);
  console.log(JSON.stringify({
    frames: pngs.length, reps, savedRows: saved, avgPngKB: Math.round(pngs.reduce((a, b) => a + b.length, 0) / pngs.length / 1024),
    tuneSharp: tuning, mode: TUNE_SHARP_LABELS[tuning], rssMB: mb(process.memoryUsage().rss), peakRssMB: peakRssMb(),
    sharp: { concurrency: sharp.concurrency(), cache: sharp.cache() }, machine: machine(),
  }));
} finally {
  removeTemp(temp);
}

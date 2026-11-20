// 采集循环（不含 OCR）的进程内存：模拟引擎主线程一轮轮地 回传解析 → FrameDeduper 去重 → Store.saveFrame 存帧，
// 跑完看常驻内存和峰值。引擎主线程启动时会调 tuneSharp()（关 libvips 缓存、单线程），这里默认也调；--untuned 不调，用来对比。
// 旧版本的编译产物没有 tuneSharp，结果里按实际情况标注（不会标成引擎设置）。存帧落在临时数据目录里，跑完删掉。
import {
  TUNE_SHARP_LABELS, applyTuneSharp, args, cpuSeconds, distDir, importDist, intArg, listFrames, machine, makeTemp, mb,
  peakRssMb, removeTemp, round,
} from "./lib.mjs";

const usage = `
用法：node scripts/perf/bench-loop.mjs --frames <样本帧目录> [选项]

  --frames <dir>     样本帧目录。必填
  --passes <n>       整组跑几遍（默认 2）
  --untuned          不调 tuneSharp()
  --dist <dir>       编译产物目录（默认 app/dist-desktop）
`;

const { values } = args({
  frames: { type: "string" }, passes: { type: "string" }, untuned: { type: "boolean" }, dist: { type: "string" },
}, usage);

const dist = distDir(values.dist);
const files = listFrames(values.frames);
const passes = Math.max(1, intArg(values.passes, 2, "passes"));
const rssStart = process.memoryUsage().rss;
const { tuneSharp } = await importDist(dist, "engine/ocr.js");
const { FrameDeduper } = await importDist(dist, "engine/dedupe.js");
const { Store } = await importDist(dist, "engine/store.js");
const { CaptureRules } = await importDist(dist, "engine/config.js");
const { nativeModule } = await importDist(dist, "shared/runtime.js");
const tuning = applyTuneSharp(tuneSharp, { skip: values.untuned });
const sharp = nativeModule("sharp");

const temp = makeTemp("loop");
try {
  const settings = new CaptureRules(temp).encodeFor(null);
  const store = new Store(temp);
  const deduper = new FrameDeduper(Number(process.env.SM_PHASH_THRESHOLD ?? 12));
  const cpu = cpuSeconds();
  let clock = Date.now();
  let saved = 0;
  for (let pass = 0; pass < passes; pass += 1) {
    for (const file of files) {
      // 原生助手回传的是一行 JSON 里的 base64 PNG（带 alpha），这里现做一张再走一遍解析
      const png = await sharp(file).ensureAlpha().png({ compressionLevel: 1 }).toBuffer();
      const bytes = Buffer.from(JSON.parse(JSON.stringify({ bytes: png.toString("base64") })).bytes, "base64");
      if (await deduper.changed(bytes) && await store.saveFrame(bytes, clock++, "perf.bench", null, settings) !== null) saved += 1;
    }
  }
  store.close();
  const memory = process.memoryUsage();
  console.log(JSON.stringify({
    mode: TUNE_SHARP_LABELS[tuning], tuneSharp: tuning,
    frames: files.length, passes, saved,
    rssStartMB: mb(rssStart), rssEndMB: mb(memory.rss), peakRssMB: peakRssMb(), heapUsedMB: mb(memory.heapUsed), externalMB: mb(memory.external),
    cpuSeconds: round(cpuSeconds() - cpu, 1), machine: machine(),
  }, null, 1));
} finally {
  removeTemp(temp);
}

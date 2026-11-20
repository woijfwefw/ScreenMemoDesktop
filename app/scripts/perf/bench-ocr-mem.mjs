// OCR 工作线程的内存走势：空 node → 工作线程里建好 PpOcr（模型加载完、空闲）→ 识别 N 帧后 → close() 释放会话 → 线程退出。
// 和引擎一样在 worker_thread 里跑引擎自己的 PpOcr（编译产物 engine/ocr.js）。用来评估「空闲时卸载模型」能省多少。
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { args, distDir, fail, intArg, listFrames, makeTemp, mb, peakRssMb, realDataDir, removeTemp } from "./lib.mjs";

const usage = `
用法：node scripts/perf/bench-ocr-mem.mjs --frames <样本帧目录> [选项]

  --frames <dir>     样本帧目录。必填
  --limit <n>        识别前 n 帧（默认 12）
  --models <dir>     OCR 模型目录（只读，先拷进临时目录）；默认是应用数据目录下的 models
  --tier <名字>      best（默认）/ medium / mobile
  --dist <dir>       编译产物目录（默认 app/dist-desktop）
`;

const { values } = args({
  frames: { type: "string" }, limit: { type: "string" }, models: { type: "string" }, tier: { type: "string" }, dist: { type: "string" },
}, usage);

const dist = distDir(values.dist);
const files = listFrames(values.frames).slice(0, intArg(values.limit, 12, "limit") || undefined);
const modelSource = resolve(values.models ?? join(realDataDir(), "models"));
if (!existsSync(modelSource)) fail(`模型目录不存在：${modelSource}（用 --models 指定）`);

const snap = (label) => {
  const memory = process.memoryUsage();
  console.log(`${label.padEnd(36)} rss ${String(mb(memory.rss)).padStart(5)} MB   external ${String(mb(memory.external)).padStart(5)} MB   峰值 ${String(peakRssMb()).padStart(5)} MB`);
};

const temp = makeTemp("ocrmem");
try {
  mkdirSync(join(temp, "models"));
  for (const file of readdirSync(modelSource)) if (/\.(onnx|txt)$/i.test(file)) copyFileSync(join(modelSource, file), join(temp, "models", file));
  snap("node 启动");
  const code = `
    import { parentPort, workerData } from 'node:worker_threads';
    const { PpOcr, tuneSharp } = await import(workerData.ocrUrl);
    tuneSharp?.();
    const ocr = await PpOcr.create(workerData.dataDir, workerData.tier);
    parentPort.postMessage('loaded');
    for (const file of workerData.files) await ocr.recognize(file);
    parentPort.postMessage('ran');
    await new Promise((resolve) => parentPort.once('message', resolve));
    await ocr.close();
    parentPort.postMessage('released');
  `;
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(code)}`), {
    workerData: { ocrUrl: pathToFileURL(join(dist, "engine", "ocr.js")).href, dataDir: temp, tier: values.tier ?? "best", files },
    env: { ...process.env, SCREENMEMO_RESOURCES: process.env.SCREENMEMO_RESOURCES },
  });
  await new Promise((resolveDone, reject) => {
    worker.on("error", reject);
    worker.on("message", async (message) => {
      if (message === "loaded") snap("工作线程：模型加载完（空闲）");
      if (message === "ran") {
        snap(`工作线程：识别 ${files.length} 帧后`);
        worker.postMessage("release");
      }
      if (message === "released") {
        snap("工作线程：会话已释放");
        await worker.terminate();
        resolveDone();
      }
    });
  });
  await new Promise((r) => setTimeout(r, 1500));
  snap("工作线程退出 1.5 s 后");
} finally {
  removeTemp(temp);
}

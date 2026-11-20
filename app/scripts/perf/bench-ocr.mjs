// 每帧 OCR 的 CPU / 墙钟 / 峰值内存：用引擎自己的 PpOcr（编译产物 engine/ocr.js）把一组样本帧识别一遍。
// 会话参数、批大小、宽度上限都以当前 ocr.ts 为准；--session 可以临时覆盖会话参数做 A/B（只改本进程里的
// OCR_SESSION_OPTIONS，不改代码）。识别文字写进 --out，供 compare-ocr.mjs 对比。
import { accessSync, constants as fsConstants, copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { constants as osConstants, setPriority } from "node:os";
import {
  args, assertWritable, cpuSeconds, distDir, fail, importDist, intArg, listFrames, machine, makeTemp, mb,
  peakRssMb, realDataDir, removeTemp, round,
} from "./lib.mjs";

const usage = `
用法：node scripts/perf/bench-ocr.mjs --frames <样本帧目录> [选项]

  --frames <dir>     样本帧目录（webp/png/jpg；有 meta.json 时按它的顺序）。必填
  --models <dir>     OCR 模型所在目录，只读；默认是应用数据目录下的 models。
                     模型会先拷进一个临时数据目录再加载，来源目录不会被写
  --tier <名字>      best（默认，small 模型）/ medium / mobile，同设置页的 OCR 模型档位
  --limit <n>        只用前 n 帧（默认全部）
  --passes <n>       整组跑几遍（默认 1；第 1 遍之前另有 1 帧热身，不计入）
  --session <json>   覆盖会话参数，例如 '{"intraOpNumThreads":4,"extra":{}}'（默认用 ocr.ts 的 OCR_SESSION_OPTIONS）
  --below-normal     本进程降到「低于正常」优先级（和引擎采集进程一样）
  --name <标签>      结果里的名字（默认 current）
  --out <file.json>  写出汇总 + 每帧识别文字（给 compare-ocr.mjs 用）。不能写进应用数据目录或仓库；
                     目录不存在会先建好
  --dist <dir>       编译产物目录（默认 app/dist-desktop）
`;

const { values } = args({
  frames: { type: "string" }, models: { type: "string" }, tier: { type: "string" }, limit: { type: "string" },
  passes: { type: "string" }, session: { type: "string" }, "below-normal": { type: "boolean" },
  name: { type: "string" }, out: { type: "string" }, dist: { type: "string" },
}, usage);

const dist = distDir(values.dist);
let files = listFrames(values.frames);
const limit = intArg(values.limit, 0, "limit");
if (limit) files = files.slice(0, limit);
const passes = Math.max(1, intArg(values.passes, 1, "passes"));
const tier = values.tier ?? "best";
const name = values.name ?? "current";
if (values.out) {
  // 开跑前就把目录建好、确认能写：整组识别要跑几分钟，别等到最后写文件时才 ENOENT、把识别文字全丢了
  const out = resolve(values.out);
  assertWritable(out, "--out");
  if (existsSync(out) && statSync(out).isDirectory()) fail(`--out 要是一个文件路径，${out} 是目录`);
  try {
    mkdirSync(dirname(out), { recursive: true });
    accessSync(dirname(out), fsConstants.W_OK);
  } catch (error) {
    fail(`--out 的目录 ${dirname(out)} 建不了或不能写（${error.code ?? error.message}）`);
  }
}
if (values["below-normal"]) setPriority(0, osConstants.priority.PRIORITY_BELOW_NORMAL);

const ocrModule = await importDist(dist, "engine/ocr.js");
const { PpOcr, OCR_SESSION_OPTIONS, tuneSharp } = ocrModule;
if (values.session) {
  // 第一期之前的 ocr.js（84968e3 以前）没有导出会话参数，没法在进程里覆盖
  if (!OCR_SESSION_OPTIONS || typeof OCR_SESSION_OPTIONS !== "object") {
    fail(`这份编译产物（${dist}）没有导出 OCR_SESSION_OPTIONS，不能用 --session`);
  }
  let override;
  try { override = JSON.parse(values.session); } catch { fail(`--session 不是合法 JSON：${values.session}`); }
  Object.assign(OCR_SESSION_OPTIONS, override);
}

// 模型：只读来源拷进临时数据目录。PpOcr.create 会校验哈希，缺文件时会去下载——下载也只落在临时目录里
const modelSource = resolve(values.models ?? join(realDataDir(), "models"));
if (!existsSync(modelSource)) fail(`模型目录不存在：${modelSource}（用 --models 指定；开过一次应用、OCR 跑过就会有）`);
const temp = makeTemp("ocr");
const modelDir = join(temp, "models");
mkdirSync(modelDir, { recursive: true });
let copied = 0;
for (const file of readdirSync(modelSource)) {
  if (!/\.(onnx|txt)$/i.test(file)) continue;
  copyFileSync(join(modelSource, file), join(modelDir, file));
  copied += 1;
}
if (copied === 0) console.warn(`提示：${modelSource} 里没有模型文件，PpOcr 会把模型下载到临时目录（不缓存）`);

try {
  // 引擎的 OCR 工作线程在建 PpOcr 之前调 tuneSharp()（关 libvips 缓存、单线程），这里照做
  tuneSharp?.();
  const rssBeforeLoad = process.memoryUsage().rss;
  const cpuBeforeLoad = cpuSeconds();
  const ocr = await PpOcr.create(temp, tier);
  const loadCpu = cpuSeconds() - cpuBeforeLoad;
  const rssAfterLoad = process.memoryUsage().rss;

  // 在两个模型的 run 上套一层计时（PpOcr 的 detector / recognizer 只是 TS 层面的 private），分出检测 / 识别推理的 CPU，
  // 其余（解码、缩放、归一化、裁切、CTC）算「前后处理」。顺带记识别跑了几次、一共识别了几个文字框（各批的 N 相加，
  // 和批大小无关）、张量最大宽度。旧代码 8 行一批，「跑了几次」就不等于行数了，所以两样分开记
  const stage = { detInfer: 0, recInfer: 0, recRuns: 0, recBoxes: 0, maxRecWidth: 0 };
  const wrap = (session, key) => {
    const run = session.run.bind(session);
    session.run = async (feeds, ...rest) => {
      const started = cpuSeconds();
      try {
        return await run(feeds, ...rest);
      } finally {
        stage[key] += cpuSeconds() - started;
        if (key === "recInfer") {
          stage.recRuns += 1;
          const dims = Object.values(feeds)[0]?.dims;
          if (dims) {
            stage.recBoxes += Number(dims[0]) || 0;
            stage.maxRecWidth = Math.max(stage.maxRecWidth, dims[3]);
          }
        }
      }
    };
  };
  wrap(ocr.detector, "detInfer");
  wrap(ocr.recognizer, "recInfer");

  await ocr.recognize(files[0]); // 热身：第一次推理要建线程池、分配
  for (const key of ["detInfer", "recInfer", "recRuns", "recBoxes"]) stage[key] = 0;

  const texts = [];
  const cpuStart = cpuSeconds();
  const wallStart = performance.now();
  for (let pass = 0; pass < passes; pass += 1) {
    for (const file of files) {
      const frameCpu = cpuSeconds();
      const frameWall = performance.now();
      const result = await ocr.recognize(file);
      if (pass === 0) {
        texts.push({
          file: basename(file), text: result.text, lines: result.text ? result.text.split("\n").length : 0,
          cpu: round(cpuSeconds() - frameCpu), wall: round((performance.now() - frameWall) / 1000),
        });
      }
    }
  }
  const totalCpu = cpuSeconds() - cpuStart;
  const totalWall = (performance.now() - wallStart) / 1000;
  const n = files.length * passes;
  const memory = process.memoryUsage();
  const { REC_BATCH_SIZE, REC_MAX_WIDTH, REC_MIN_WIDTH } = ocrModule;
  const summary = {
    name, engine: ocr.engine, frames: files.length, passes,
    cpuPerFrame: round(totalCpu / n), wallPerFrame: round(totalWall / n),
    stageCpuPerFrame: {
      detInfer: round(stage.detInfer / n), recInfer: round(stage.recInfer / n),
      other: round((totalCpu - stage.detInfer - stage.recInfer) / n),
    },
    // avgLines：输出文字的平均行数（第 1 遍各帧 lines 的平均）；recBoxesPerFrame：每帧送进识别模型的文字框数；
    // recRunsPerFrame：每帧跑了几次识别推理（一行一批时等于文字框数）
    avgLines: round(texts.reduce((sum, t) => sum + t.lines, 0) / Math.max(1, texts.length), 1),
    recBoxesPerFrame: round(stage.recBoxes / n, 1), recRunsPerFrame: round(stage.recRuns / n, 1),
    maxRecTensorWidth: stage.maxRecWidth,
    loadCpu: round(loadCpu, 2),
    rssBeforeLoadMB: mb(rssBeforeLoad), rssAfterLoadMB: mb(rssAfterLoad), rssEndMB: mb(memory.rss), peakRssMB: peakRssMb(),
    externalMB: mb(memory.external), arrayBuffersMB: mb(memory.arrayBuffers),
    settings: { session: OCR_SESSION_OPTIONS, recBatchSize: REC_BATCH_SIZE ?? null, recMinWidth: REC_MIN_WIDTH ?? null, recMaxWidth: REC_MAX_WIDTH ?? null },
    machine: machine(), at: new Date().toISOString(),
  };
  await ocr.close();
  console.log(JSON.stringify(summary, null, 1));
  if (values.out) {
    writeFileSync(resolve(values.out), JSON.stringify({ summary, texts }, null, 1));
    console.log(`识别文字已写到 ${resolve(values.out)}`);
  }
} finally {
  removeTemp(temp);
}

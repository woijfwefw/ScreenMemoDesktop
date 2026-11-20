// A/B 交替跑 bench-ocr.mjs：A B A B …（每个变体各 --rounds 遍），抵消机器负载随时间的漂移。
// 每次都是一个新的 node 进程（峰值内存互不影响）。最后按变体取中位数列一张表。
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appDir, args, fail, intArg, outputDir } from "./lib.mjs";

const usage = `
用法：node scripts/perf/ab-ocr.mjs --frames <样本帧目录> --variant <json> [--variant <json> ...] [选项]

  --variant <json>   一个变体：{"name":"A","dist":"<编译产物目录>","session":{...},"recCache":0}
                     name 必填；dist 不给就用 app/dist-desktop；session 同 bench-ocr.mjs --session；
                     recCache 同 bench-ocr.mjs --rec-cache（0 关掉识别结果缓存，只看别的改动的效果）。
                     改代码前后对比：先把旧版本编译到另一个目录（例如 git worktree 里 build），两个变体各指一个 dist
  --rounds <n>       每个变体跑几遍（默认 2，交替进行）
  --out-dir <dir>    每次运行的结果（含识别文字，属于隐私数据）写到这里；默认新建临时目录
  --frames / --models / --tier / --limit / --passes / --below-normal  原样转给 bench-ocr.mjs
子进程不继承 SCREENMEMO_PERF_SESSION / _DIST / _OUT / _NAME / _REC_CACHE：这几项按变体给，没写就是默认值。
`;

const { values } = args({
  variant: { type: "string", multiple: true }, rounds: { type: "string" }, "out-dir": { type: "string" },
  frames: { type: "string" }, models: { type: "string" }, tier: { type: "string" }, limit: { type: "string" },
  passes: { type: "string" }, "below-normal": { type: "boolean" },
}, usage);

if (!values.variant?.length) fail("至少给一个 --variant（--help 看用法）");
const variants = values.variant.map((text) => {
  let variant;
  try { variant = JSON.parse(text); } catch { fail(`--variant 不是合法 JSON：${text}`); }
  if (!variant.name || /[^\w.-]/.test(variant.name)) fail(`变体要有 name（字母数字 . _ -）：${text}`);
  if (variant.recCache !== undefined && !(Number.isInteger(variant.recCache) && variant.recCache >= 0)) {
    fail(`变体的 recCache 要是非负整数：${text}`);
  }
  return variant;
});
if (new Set(variants.map((v) => v.name)).size !== variants.length) fail("变体的 name 不能重复");
const rounds = Math.max(1, intArg(values.rounds, 2, "rounds"));
const outDir = outputDir(values["out-dir"], "ab");
const bench = fileURLToPath(new URL("./bench-ocr.mjs", import.meta.url));
const forwarded = [];
for (const key of ["frames", "models", "tier", "limit", "passes"]) if (values[key] !== undefined) forwarded.push(`--${key}`, values[key]);
if (values["below-normal"]) forwarded.push("--below-normal");

// 子进程的环境：去掉「按变体不同」的那几个 SCREENMEMO_PERF_*。否则 shell 里留着 SCREENMEMO_PERF_SESSION / _DIST 时，
// 没写 session / dist 的变体（通常就是基线）会悄悄用上它们，A/B 就失真了。变体的 dist 一律显式传
const childEnv = { ...process.env };
for (const key of [
  "SCREENMEMO_PERF_SESSION", "SCREENMEMO_PERF_DIST", "SCREENMEMO_PERF_OUT", "SCREENMEMO_PERF_NAME", "SCREENMEMO_PERF_REC_CACHE",
]) delete childEnv[key];

const results = new Map(variants.map((v) => [v.name, []]));
for (let round = 1; round <= rounds; round += 1) {
  for (const variant of variants) {
    const out = join(outDir, `${variant.name}-${round}.json`);
    const argv = [bench, ...forwarded, "--name", variant.name, "--out", out];
    argv.push("--dist", resolve(variant.dist ?? join(appDir, "dist-desktop")));
    if (variant.session) argv.push("--session", JSON.stringify(variant.session));
    if (variant.recCache !== undefined) argv.push("--rec-cache", String(variant.recCache));
    console.log(`== 第 ${round} 遍 ${variant.name}`);
    const child = spawnSync(process.execPath, argv, { stdio: ["ignore", "ignore", "inherit"], env: childEnv });
    if (child.status !== 0) {
      fail(`${variant.name} 第 ${round} 遍失败（退出码 ${child.status ?? child.error?.message}）。已跑完的结果在 ${outDir}，含识别文字，不用了就删掉`);
    }
    const { summary } = JSON.parse(readFileSync(out, "utf8"));
    results.get(variant.name).push(summary);
    console.log(JSON.stringify({
      cpu: summary.cpuPerFrame, wall: summary.wallPerFrame, peakMB: summary.peakRssMB, det: summary.stageCpuPerFrame.detInfer,
      rec: summary.stageCpuPerFrame.recInfer, recCache: cacheText(summary.recognitionCache),
    }));
  }
}

// 中位数；不是数字的（旧版 bench-ocr 的结果里没有的字段、没有缓存的 null）不算，一个都没有就是 null
const median = (list) => {
  const sorted = list.filter((value) => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : Number(((sorted[middle - 1] + sorted[middle]) / 2).toFixed(3));
};

/**
 * 识别结果缓存的文字：没有缓存的旧产物「无」，关掉了「关」，否则「命中率（命中/未命中，条目数）」。
 * summary.recognitionCache 是 undefined（旧版 bench-ocr 写的结果）时也算「无」
 */
function cacheText(cache) {
  if (!cache) return "无";
  if (!cache.enabled) return "关";
  const rate = cache.hitRate === null ? "—" : `${(cache.hitRate * 100).toFixed(1)}%`;
  return `${rate}（${cache.hits}/${cache.misses}，${cache.entries} 条）`;
}

/** 一个变体几次运行的缓存情况：命中率、命中、未命中、条目数各取中位数；各次有没有缓存、开没开不一致时照实逐次列出来 */
function cacheColumn(list) {
  const caches = list.map((summary) => summary.recognitionCache);
  if (caches.every((cache) => !cache)) return "无";
  if (caches.every((cache) => cache && !cache.enabled)) return "关";
  if (!caches.every((cache) => cache?.enabled)) return caches.map(cacheText).join(" / ");
  const pick = (key) => median(caches.map((cache) => cache[key]));
  return cacheText({ enabled: true, hitRate: pick("hitRate"), hits: pick("hits"), misses: pick("misses"), entries: pick("entries") });
}
console.table(variants.map((variant) => {
  const list = results.get(variant.name);
  return {
    variant: variant.name, runs: list.length,
    "cpu s/帧": median(list.map((s) => s.cpuPerFrame)),
    "墙钟 s/帧": median(list.map((s) => s.wallPerFrame)),
    "峰值 MB": median(list.map((s) => s.peakRssMB)),
    "det s": median(list.map((s) => s.stageCpuPerFrame.detInfer)),
    "rec s": median(list.map((s) => s.stageCpuPerFrame.recInfer)),
    // 识别结果缓存：命中率（命中 / 未命中，条目数），各取中位数。「无」是产物里没有这个缓存，「关」是变体写了 recCache: 0
    "识别缓存": cacheColumn(list),
  };
}));
console.log(`每次的结果在 ${outDir}（含识别文字，用完删掉；可以拿 compare-ocr.mjs 互相比）`);

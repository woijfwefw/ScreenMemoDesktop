// 性能测量脚本共用的小工具：参数解析、定位编译产物、样本帧列表、临时目录、真实数据目录保护、只读快照。
// 这些脚本测的是「当前代码」：一律从编译好的 dist-desktop（或 --dist 指定的目录）import 引擎 / 数据层的真实实现，
// 不在这里复制旧逻辑。用之前先编译：node scripts/build-desktop.mjs（或 npm run build）。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { cpus, homedir, tmpdir, totalmem } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createRequire } from "node:module";

/** 仓库里的 app 目录（本文件在 app/scripts/perf/） */
export const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** 仓库根目录（app 的上一级）：测量输出含截图、OCR 文字，不许写进来，免得一个 git add -A 就提交了 */
export const repoDir = resolve(appDir, "..");

/**
 * 解析命令行。options 同 node:util parseArgs；每个脚本都多一个 --help。
 * 环境变量兜底：选项 foo-bar 没给时读 SCREENMEMO_PERF_FOO_BAR。
 */
export function args(options, usage, { positionals = false } = {}) {
  const parsed = parseArgs({
    options: { ...options, help: { type: "boolean", short: "h" } },
    allowPositionals: positionals,
    strict: true,
  });
  if (parsed.values.help) {
    console.log(usage.trim());
    process.exit(0);
  }
  for (const [name, spec] of Object.entries(options)) {
    if (parsed.values[name] !== undefined) continue;
    const env = process.env[`SCREENMEMO_PERF_${name.replace(/-/g, "_").toUpperCase()}`];
    if (env === undefined || env === "") continue;
    const value = spec.type === "boolean" ? env !== "0" && env !== "false" : env;
    parsed.values[name] = spec.multiple ? [value] : value;
  }
  return parsed;
}

/** 出错就打印一行并退出（不打堆栈：多半是参数问题） */
export function fail(message) {
  console.error(`错误：${message}`);
  process.exit(2);
}

/** 正整数参数（没给用默认值） */
export function intArg(value, fallback, name) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) fail(`--${name} 要是非负整数，收到 ${value}`);
  return n;
}

/**
 * 编译产物目录：--dist / SCREENMEMO_PERF_DIST，默认 app/dist-desktop。
 * 同时把 SCREENMEMO_RESOURCES 指到 app（没设时），nativeModule 才能从 app/node_modules 找到 sharp / onnxruntime-node，
 * 编译产物放在别处（A/B 时拿旧版本的 dist）也一样。
 */
export function distDir(value) {
  const dir = resolve(value ?? join(appDir, "dist-desktop"));
  if (!existsSync(join(dir, "engine", "ocr.js"))) {
    fail(`${dir} 里没有编译产物（engine/ocr.js）。先在 app 下运行 node scripts/build-desktop.mjs，或用 --dist 指定目录`);
  }
  process.env.SCREENMEMO_RESOURCES ??= appDir;
  return dir;
}

/** 从编译产物 import 一个模块（rel 形如 "engine/ocr.js"） */
export function importDist(dist, rel) {
  return import(pathToFileURL(join(dist, rel)).href);
}

/**
 * 照引擎的做法调 tuneSharp()（关 libvips 缓存、单线程），返回实际情况，结果里按它如实标注：
 * "tuned" 调了；"untuned" 按 --untuned 没调；"unavailable" 这份编译产物没导出 tuneSharp（第一期之前的旧版本），
 * sharp 用的是默认设置——和 "untuned" 一样，不能标成引擎设置。
 */
export function applyTuneSharp(tuneSharp, { skip = false } = {}) {
  if (skip) return "untuned";
  if (typeof tuneSharp !== "function") return "unavailable";
  tuneSharp();
  return "tuned";
}

/** applyTuneSharp 返回值的中文说明 */
export const TUNE_SHARP_LABELS = {
  tuned: "引擎设置（tuneSharp）",
  untuned: "untuned（sharp 默认缓存、多线程）",
  unavailable: "旧产物没有 tuneSharp（sharp 默认缓存、多线程）",
};

/**
 * 应用默认的数据目录（和 desktop/shared/paths.ts 的 dataDir() 同一套规则，但不 mkdir、不看 SCREENMEMO_DATA_DIR）。
 * 只用来：①当只读来源的默认值（模型、数据库）；②拒绝往里写。
 */
export function realDataDir() {
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "ScreenMemoDesktop");
  if (process.platform === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "ScreenMemoDesktop");
  return join(homedir(), ".local", "share", "ScreenMemoDesktop");
}

function canonical(path) {
  let current = resolve(path);
  const rest = [];
  // 路径还不存在时，往上找到存在的那一级再拼回去（realpath 只能对存在的路径用）
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    rest.unshift(current.slice(parent.length).replace(/^[\\/]/, ""));
    current = parent;
  }
  let real = current;
  try { real = realpathSync.native(current); } catch { /* 拿不到就用原样 */ }
  const full = rest.length ? join(real, ...rest) : real;
  return process.platform === "win32" || process.platform === "darwin" ? full.toLowerCase() : full;
}

/** path 是否就是 dir 或在它里面 */
export function isInside(path, dir) {
  const rel = relative(canonical(dir), canonical(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * 要写的目录 / 文件不许落在应用真实数据目录里，也不许落在仓库里（输出含截图、OCR 文字等隐私数据，
 * 仓库的 .gitignore 不覆盖这些路径）。所有写操作（--out、--out-dir、--data-dir、快照目录）都先过这一关。
 */
export function assertWritable(path, what) {
  if (isInside(path, realDataDir())) fail(`${what}（${path}）在应用的真实数据目录里，测量脚本不往那里写。换一个临时目录`);
  if (isInside(path, repoDir)) fail(`${what}（${path}）在仓库里，不能写在仓库里（含隐私数据）。换一个仓库外的目录`);
}

/** 新建一个临时目录（系统临时目录下 screenmemo-perf-<tag>-xxxx） */
export function makeTemp(tag) {
  return mkdtempSync(join(tmpdir(), `screenmemo-perf-${tag}-`));
}

/**
 * 脚本退出时（正常结束、fail()、未捕获的异常、Ctrl+C）删掉一个含隐私数据的临时目录。
 * keep() 返回 true 时改成打印路径、保留。返回 dispose：调用后不再管这个目录。
 * fail() 直接 process.exit、Ctrl+C 默认不跑 finally，所以挂在 exit 事件上；SIGINT 转成 process.exit(130) 让它也触发。
 */
export function removeOnExit(dir, { keep = () => false, label = "临时目录" } = {}) {
  let active = true;
  const onExit = () => {
    if (!active) return;
    active = false;
    if (keep()) console.log(`${label}保留在 ${dir}（含你的数据，用完删掉）`);
    else removeTemp(dir);
  };
  const onInterrupt = () => {
    console.error("已中断");
    process.exit(130);
  };
  process.on("exit", onExit);
  process.once("SIGINT", onInterrupt);
  return () => {
    active = false;
    process.off("exit", onExit);
    process.off("SIGINT", onInterrupt);
  };
}

/** 删掉脚本自己建的临时目录（Windows 上 onnxruntime / sqlite 偶尔还占着文件，删不掉就留着并提示） */
export function removeTemp(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.warn(`临时目录没删掉，可以手动删：${dir}（${error.code ?? error.message}）`);
  }
}

/** 输出目录：给了就用（并检查不在真实数据目录里），没给就新建临时目录 */
export function outputDir(value, tag) {
  if (!value) return makeTemp(tag);
  const dir = resolve(value);
  assertWritable(dir, "输出目录");
  mkdirSync(dir, { recursive: true });
  return dir;
}

const IMAGE = /\.(webp|png|jpe?g)$/i;

/**
 * 样本帧列表：目录里的 webp / png / jpg。目录里有 meta.json（[{ file }...]）时按它的顺序（旧样本集的格式），
 * 否则按文件名排序。样本是用户自己的截图，不进仓库。
 */
export function listFrames(value) {
  if (!value) fail("缺少 --frames <样本帧目录>（或环境变量 SCREENMEMO_PERF_FRAMES）。样本是你本机的截图，不进仓库");
  const dir = resolve(value);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) fail(`样本帧目录不存在：${dir}`);
  const meta = join(dir, "meta.json");
  let names;
  if (existsSync(meta)) {
    names = JSON.parse(readFileSync(meta, "utf8").replace(/^﻿/, "")).map((item) => item.file).filter((name) => typeof name === "string" && existsSync(join(dir, name)));
  } else {
    names = readdirSync(dir).filter((name) => IMAGE.test(name)).sort();
  }
  if (names.length === 0) fail(`${dir} 里没有 webp / png / jpg 样本帧`);
  return names.map((name) => join(dir, name));
}

/** 本进程累计 CPU 秒（用户态 + 内核态） */
export function cpuSeconds() {
  const usage = process.cpuUsage();
  return (usage.user + usage.system) / 1e6;
}

export const mb = (bytes) => Math.round(bytes / 1048576);
/** 进程峰值常驻内存（MB）。resourceUsage().maxRSS 的单位是 KB */
export const peakRssMb = () => Math.round(process.resourceUsage().maxRSS / 1024);
export const round = (value, digits = 3) => Number(value.toFixed(digits));

/** 机器信息：结果里记一笔，前后两次测量的机器、负载不一样时好对照 */
export function machine() {
  const list = cpus();
  return {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    cpu: list[0]?.model?.trim() ?? "unknown",
    cores: list.length,
    memGB: Math.round(totalmem() / 1073741824),
  };
}

/**
 * 只读打开数据库，用 VACUUM INTO 拷一份快照到 outDir/screenmemo.db（来源库只读，不迁移、不改）。
 * 返回快照路径。快照之后由调用方随便折腾（迁移、建索引都只动快照）。
 * outDir 里已经有 screenmemo.db 时（可能是用户自己的备份）默认拒绝，force 才覆盖；覆盖时连同 -wal / -shm 一起删，
 * 免得上次没关干净的 WAL 被回放进新快照。
 */
export function snapshotDatabase(source, outDir, { force = false } = {}) {
  const from = resolve(source);
  if (!existsSync(from)) fail(`数据库不存在：${from}`);
  assertWritable(outDir, "快照目录");
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, "screenmemo.db");
  if (canonical(out) === canonical(from)) fail("快照不能覆盖来源库");
  if (existsSync(out) && !force) fail(`${out} 已经存在。换一个目录，或确认可以覆盖后加 --force`);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(out + suffix, { force: true });
  const started = performance.now();
  const db = openReadOnly(from);
  try {
    db.prepare("VACUUM INTO ?").run(out);
  } catch (error) {
    // 拍到一半（磁盘满、被锁）留下的半份快照里也有 OCR 文字：删掉再报错
    for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(out + suffix, { force: true });
    throw error;
  } finally {
    db.close();
  }
  return { path: out, mb: round(statSync(out).size / 1048576, 1), seconds: round((performance.now() - started) / 1000, 1) };
}

/** 只读打开一个 SQLite 库（不迁移、不写）。node:sqlite 按需加载，免得不碰数据库的脚本也打出实验特性警告 */
export function openReadOnly(path) {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

/** 应用默认的数据库路径（只读来源的默认值） */
export function realDatabasePath() {
  return join(realDataDir(), "screenmemo.db");
}

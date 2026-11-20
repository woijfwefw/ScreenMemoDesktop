// 界面轮询的数据命令有多快：用数据层自己的 queryCommands（编译产物 data/queries.js）对着一份数据库快照跑。
// 两种连接方式都测：每条命令开库 + 关库（测试 / 主进程里直接调的走法），和数据 worker 现在用的常驻连接。
// --explain 记下每条命令实际执行的 SQL（包一层 DatabaseSync.prepare），打印 EXPLAIN QUERY PLAN，看有没有走索引；
// 有常驻连接时在常驻连接下记，没有 data/connection.js 的旧产物在「每次开库」下记（去掉开库时的迁移检查语句）。
// 快照：--data-dir 给一个已有快照的目录（里面的 screenmemo.db 会被迁移，只动快照），
// 否则从 --source（默认应用数据库）只读 VACUUM INTO 一份到临时目录，跑完删掉。
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { serialize } from "node:v8";
import {
  args, assertWritable, distDir, fail, importDist, intArg, machine, makeTemp, mb, realDatabasePath, removeOnExit, round,
  snapshotDatabase,
} from "./lib.mjs";

const usage = `
用法：node scripts/perf/bench-queries.mjs [--data-dir <快照目录> | --source <screenmemo.db>] [选项]

  --data-dir <dir>   已有快照的目录（含 screenmemo.db，例如 snapshot-db.mjs 的输出）。会在上面跑迁移，只能是副本
  --source <file>    没给 --data-dir 时，从这个库只读拍快照到临时目录（默认应用数据目录下的 screenmemo.db）
  --keep             保留临时快照（打印路径），下次用 --data-dir 复用
  --day <YYYY-MM-DD> 额外测这一天的 day_frames
  --reps <n>         每项重复几次取平均（默认 5）
  --explain          打印每条命令执行的 SQL 的 EXPLAIN QUERY PLAN
  --dist <dir>       编译产物目录（默认 app/dist-desktop）
`;

const { values } = args({
  "data-dir": { type: "string" }, source: { type: "string" }, keep: { type: "boolean" }, day: { type: "string" },
  reps: { type: "string" }, explain: { type: "boolean" }, dist: { type: "string" },
}, usage);

const dist = distDir(values.dist);
const reps = Math.max(1, intArg(values.reps, 5, "reps"));
let dir;
let enableSharedConnection = null;
if (values["data-dir"]) {
  dir = resolve(values["data-dir"]);
  assertWritable(dir, "--data-dir");
  if (!existsSync(join(dir, "screenmemo.db"))) fail(`${dir} 里没有 screenmemo.db`);
} else {
  dir = makeTemp("queries");
  // 临时快照里是你的全部 OCR 文字：拍到一半出错、跑的过程中出错或按 Ctrl+C，退出时都删掉；
  // 只有快照拍完整了而且给了 --keep 才保留（退出时打印路径）。删之前先关常驻连接，Windows 上库文件才删得掉
  let snapshotDone = false;
  removeOnExit(dir, {
    label: "快照",
    keep: () => {
      enableSharedConnection?.(false);
      return snapshotDone && !!values.keep;
    },
  });
  const snap = snapshotDatabase(resolve(values.source ?? realDatabasePath()), dir);
  snapshotDone = true;
  console.log(`快照 ${snap.mb} MB（${snap.seconds} s）→ ${snap.path}`);
}
process.env.SCREENMEMO_DATA_DIR = dir;

try {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const { openDatabase } = await importDist(dist, "shared/db.js");
  const { queryCommands } = await importDist(dist, "data/queries.js");
  // 常驻连接是第一期加的（data/connection.js）；拿旧版本的编译产物对比时没有它，就只测「每次开库」
  enableSharedConnection = existsSync(join(dist, "data", "connection.js"))
    ? (await importDist(dist, "data/connection.js")).enableSharedConnection
    : null;

  // 记录 SQL：包一层 DatabaseSync.prepare，只在 recording 期间把 prepare 过的语句收进来（别的时候的 prepare 不收）
  let recording = null;
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    if (recording && typeof sql === "string") recording.add(sql.replace(/\s+/g, " ").trim());
    return prepare.call(this, sql, ...rest);
  };
  const record = (fn) => {
    const statements = new Set();
    recording = statements;
    try { fn(); } finally { recording = null; }
    return statements;
  };
  const plans = new Map();
  // --explain 在哪种连接方式下记：有常驻连接时在常驻连接下记（开库、迁移检查只在第一条命令时跑，先空跑一条就不会混进来）；
  // 旧产物没有 data/connection.js，只有「每次开库」，每条命令的 prepare 里都混着开库时迁移检查的语句：
  // 先记下单纯开一次库会 prepare 哪些语句，记命令时减掉（命令自己的 SQL 恰好和迁移检查同一句的话会一起被减掉）
  const explainMode = enableSharedConnection ? "常驻连接" : "每次开库";
  let openStatements = new Set();

  const rows = [];
  function time(label, fn, n = reps) {
    if (values.explain && label.includes(`[${explainMode}]`) && !plans.has(label)) {
      plans.set(label, [...record(fn)].filter((sql) => !openStatements.has(sql)));
    } else {
      fn(); // 热身
    }
    const started = performance.now();
    let result;
    for (let i = 0; i < n; i++) result = fn();
    rows.push({ 项目: label, "ms/次": round((performance.now() - started) / n, 2) });
    return result;
  }

  const firstOpen = performance.now();
  openDatabase().close();
  rows.push({ 项目: "首次开库（含快照上的迁移）", "ms/次": round(performance.now() - firstOpen, 1) });
  time("openDatabase() + close（每条命令单独开库的开销）", () => openDatabase().close(), Math.max(reps, 20));
  // 快照上的迁移在首次开库时已经跑完，这里记到的是之后每次开库都会跑的迁移检查
  if (values.explain && !enableSharedConnection) openStatements = record(() => openDatabase().close());

  const pad = (n) => String(n).padStart(2, "0");
  const now = new Date();
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  let stats;
  const days = [];
  for (const shared of enableSharedConnection ? [false, true] : [false]) {
    enableSharedConnection?.(shared);
    // 常驻连接是第一条命令进 withDatabase 时才打开的（开库时还会跑迁移检查）：先空跑一条把它打开，
    // 否则 home_stats 的计时和 --explain 记下的 SQL 里会混进 PRAGMA user_version、sqlite_master 这些迁移语句
    if (shared) queryCommands.home_stats({});
    const mode = shared ? "常驻连接" : "每次开库";
    stats = time(`home_stats [${mode}]`, () => queryCommands.home_stats({}));
    if (days.length === 0) {
      const biggest = [...stats.days].sort((a, b) => b.count - a.count)[0];
      days.push(["今天 " + today, today]);
      if (biggest && biggest.day !== today) days.push([`最大的一天（${biggest.count} 帧）`, biggest.day]);
      if (values.day) days.push([values.day, values.day]);
    }
    for (const [label, day] of days) {
      time(`day_frames 整天、不带区域 ${label} [${mode}]`, () => queryCommands.day_frames({ day, all: true, regions: false }));
      if (queryCommands.day_ocr_progress) time(`day_ocr_progress ${label} [${mode}]`, () => queryCommands.day_ocr_progress({ day }));
    }
  }
  console.table(rows);

  // 载荷大小：整天帧一次拉回来要搬多少数据到渲染进程
  const payload = [];
  for (const [label, day] of days) {
    const frames = queryCommands.day_frames({ day, all: true, regions: false });
    const started = performance.now();
    const cloneBytes = serialize(frames).length;
    payload.push({
      day: label, rows: frames.length,
      "JSON MB": round(JSON.stringify(frames).length / 1048576, 2),
      "结构化克隆 MB": round(cloneBytes / 1048576, 2), "序列化 ms": round(performance.now() - started, 1),
      "OCR 字数（万）": round(frames.reduce((n, r) => n + (r.ocrText?.length ?? 0), 0) / 1e4, 1),
    });
  }
  console.table(payload);
  enableSharedConnection?.(false);
  console.log(JSON.stringify({ totalFrames: stats.totalCount, todayFrames: stats.todayCount, days: stats.dayCount, rssMB: mb(process.memoryUsage().rss), machine: machine() }));

  if (values.explain) {
    if (!enableSharedConnection) {
      console.log(`\n这份编译产物没有常驻连接（data/connection.js），SQL 是在「每次开库」下记的，已去掉开库时迁移检查的 ${openStatements.size} 条语句`);
    }
    const db = openDatabase();
    try {
      for (const [label, statements] of plans) {
        console.log(`\n== ${label}`);
        if (statements.length === 0) console.log("  （没记到 SQL）");
        for (const sql of statements) {
          let plan;
          try {
            plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(" | ");
          } catch (error) {
            plan = `（拿不到计划：${error.message}）`;
          }
          console.log(`  ${sql.length > 160 ? sql.slice(0, 157) + "..." : sql}\n    → ${plan}`);
        }
      }
    } finally {
      db.close();
    }
  }
} finally {
  // 临时快照由 removeOnExit 在退出时处理（删掉，或 --keep 时打印路径）
  enableSharedConnection?.(false);
}

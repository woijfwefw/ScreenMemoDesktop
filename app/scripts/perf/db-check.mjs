// 在线采样的配套：只读看一眼数据库，最近一段时间存了多少帧、OCR 积压多少、失败多少、帧间隔分布。
// 和 sample-engine.ps1 一起用：采样 N 秒后跑 db-check.mjs --since <N>，拿「引擎 CPU 秒 / 存帧数」得到每帧 CPU。
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { args, fail, intArg, openReadOnly, realDatabasePath } from "./lib.mjs";

const usage = `
用法：node scripts/perf/db-check.mjs [--db <screenmemo.db>] [--since <秒>]

  --db <file>        数据库（只读打开）；默认是应用数据目录下的 screenmemo.db
  --since <秒>       统计最近多少秒存的帧（默认 600）
`;

const { values } = args({ db: { type: "string" }, since: { type: "string" } }, usage);
const path = resolve(values.db ?? realDatabasePath());
if (!existsSync(path)) fail(`数据库不存在：${path}`);
const seconds = intArg(values.since, 600, "since");
const since = Date.now() - seconds * 1000;
const db = openReadOnly(path);
try {
  const one = (sql, ...params) => db.prepare(sql).get(...params);
  const recent = one("SELECT count(*) AS frames, min(captured_at) AS first, max(captured_at) AS last FROM screenshots WHERE captured_at >= ?", since);
  const times = db.prepare("SELECT captured_at FROM screenshots WHERE captured_at >= ? ORDER BY captured_at").all(since).map((r) => Number(r.captured_at));
  const gaps = times.slice(1).map((t, i) => (t - times[i]) / 1000).sort((a, b) => a - b);
  const at = (q) => gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * q))];
  const engines = db.prepare("SELECT coalesce(ocr_engine, '(待 OCR)') AS engine, count(*) AS frames FROM screenshots GROUP BY ocr_engine ORDER BY frames DESC").all();
  const total = one("SELECT count(*) AS frames, coalesce(sum(file_size), 0) AS bytes FROM screenshots");
  console.log(JSON.stringify({
    window: `${seconds} s`,
    savedInWindow: Number(recent.frames),
    windowSpan: recent.first ? `${new Date(Number(recent.first)).toLocaleTimeString()} – ${new Date(Number(recent.last)).toLocaleTimeString()}` : null,
    pendingOcr: Number(one("SELECT count(*) AS n FROM screenshots WHERE ocr_engine IS NULL").n),
    failedOcr: Number(one("SELECT count(*) AS n FROM screenshots WHERE ocr_engine = 'failed'").n),
    gapSeconds: gaps.length ? { median: at(0.5), p10: at(0.1), p90: at(0.9) } : null,
    byEngine: Object.fromEntries(engines.map((r) => [r.engine, Number(r.frames)])),
    totalFrames: Number(total.frames), totalMB: Math.round(Number(total.bytes) / 1048576),
  }, null, 1));
} finally {
  db.close();
}

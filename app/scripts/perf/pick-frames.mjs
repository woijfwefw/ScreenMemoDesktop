// 从自己的截图里挑一组样本帧，拷到本地一个文件夹（只读打开数据库、只读拷文件）。样本是隐私数据，不能放进仓库。
// 挑法：最近 --days 天里帧数最多的前 --apps 个应用，每个应用随机挑 --per-app 帧（OCR 已经做过的），
// 文件名改成「帧 id.扩展名」，这样 compare-ocr.mjs --db 能对上数据库里的 OCR 文字；再写一份 meta.json 记下来源。
// 挑完的这组样本固定下来，改代码前后都用同一组跑。
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { appDir, args, assertWritable, fail, intArg, isInside, openReadOnly, realDatabasePath } from "./lib.mjs";

const usage = `
用法：node scripts/perf/pick-frames.mjs --out <样本目录> [选项]

  --out <dir>        样本放哪（必须是空目录或不存在；不能在仓库里、不能在应用数据目录里）
  --db <file>        数据库（只读）；默认是应用数据目录下的 screenmemo.db。帧文件按库所在目录找
  --days <n>         只从最近 n 天里挑（默认 7）
  --apps <n>         取帧数最多的前 n 个应用（默认 12）
  --per-app <n>      每个应用挑几帧（默认 2）
`;

const { values } = args({
  out: { type: "string" }, db: { type: "string" }, days: { type: "string" }, apps: { type: "string" }, "per-app": { type: "string" },
}, usage);
if (!values.out) fail("缺少 --out <样本目录>");
const out = resolve(values.out);
assertWritable(out, "--out");
if (isInside(out, resolve(appDir, ".."))) fail("样本目录不能放在仓库里（截图是隐私数据）");
if (existsSync(out) && readdirSync(out).length > 0) fail(`${out} 不是空目录`);
const dbPath = resolve(values.db ?? realDatabasePath());
if (!existsSync(dbPath)) fail(`数据库不存在：${dbPath}`);
const root = dirname(dbPath);
const since = Date.now() - intArg(values.days, 7, "days") * 86400e3;

const db = openReadOnly(dbPath);
const picked = [];
try {
  const apps = db.prepare(`SELECT app_id, count(*) AS n FROM screenshots
    WHERE captured_at >= ? AND ocr_engine IS NOT NULL AND ocr_engine <> 'failed'
    GROUP BY app_id ORDER BY n DESC LIMIT ?`).all(since, intArg(values.apps, 12, "apps"));
  const pick = db.prepare(`SELECT id, file_path, app_id, ocr_engine, length(ocr_text) AS ocr_len FROM screenshots
    WHERE app_id IS ? AND captured_at >= ? AND ocr_engine IS NOT NULL AND ocr_engine <> 'failed'
    ORDER BY random() LIMIT ?`);
  for (const app of apps) picked.push(...pick.all(app.app_id, since, intArg(values["per-app"], 2, "per-app")));
} finally {
  db.close();
}
if (picked.length === 0) fail("这段时间里没有 OCR 过的帧可挑");

mkdirSync(out, { recursive: true });
const meta = [];
for (const row of picked) {
  const source = join(root, row.file_path);
  if (!existsSync(source)) continue;
  const file = `${row.id}${extname(row.file_path)}`;
  copyFileSync(source, join(out, file));
  meta.push({ id: Number(row.id), app: row.app_id, file, ocrEngine: row.ocr_engine, ocrLen: Number(row.ocr_len ?? 0) });
}
if (meta.length === 0) fail(`挑中的 ${picked.length} 帧在 ${root} 下都找不到截图文件（--db 要指向截图所在的那个数据目录里的库）`);
writeFileSync(join(out, "meta.json"), JSON.stringify(meta, null, 1));
console.log(`挑了 ${meta.length} 帧（${new Set(meta.map((m) => m.app)).size} 个应用）→ ${out}`);

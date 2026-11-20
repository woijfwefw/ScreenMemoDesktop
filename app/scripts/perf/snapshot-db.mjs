// 给数据库拍一份快照：只读打开来源库，VACUUM INTO 到输出目录的 screenmemo.db。来源库不迁移、不改。
// 快照可以交给 bench-queries.mjs --data-dir 反复用（它会在快照上迁移、建连接，只动快照）。
import { resolve } from "node:path";
import { args, outputDir, realDatabasePath, snapshotDatabase } from "./lib.mjs";

const usage = `
用法：node scripts/perf/snapshot-db.mjs [--source <screenmemo.db>] [--out-dir <目录>]

  --source <file>    来源库（只读）；默认是应用数据目录下的 screenmemo.db
  --out-dir <dir>    快照放哪（不能在应用数据目录里）；默认新建临时目录
快照里是你的全部 OCR 文字等数据，用完删掉，不要提交。
`;

const { values } = args({ source: { type: "string" }, "out-dir": { type: "string" } }, usage);
const dir = outputDir(values["out-dir"], "snapshot");
const result = snapshotDatabase(resolve(values.source ?? realDatabasePath()), dir);
console.log(`快照 ${result.mb} MB，用时 ${result.seconds} s：${result.path}`);

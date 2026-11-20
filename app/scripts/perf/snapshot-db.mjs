// 给数据库拍一份快照：只读打开来源库，VACUUM INTO 到输出目录的 screenmemo.db。来源库不迁移、不改。
// 快照可以交给 bench-queries.mjs --data-dir 反复用（它会在快照上迁移、建连接，只动快照）。
import { resolve } from "node:path";
import { args, outputDir, realDatabasePath, removeOnExit, snapshotDatabase } from "./lib.mjs";

const usage = `
用法：node scripts/perf/snapshot-db.mjs [--source <screenmemo.db>] [--out-dir <目录>] [--force]

  --source <file>    来源库（只读）；默认是应用数据目录下的 screenmemo.db
  --out-dir <dir>    快照放哪（不能在应用数据目录或仓库里）；默认新建临时目录
  --force            --out-dir 里已经有 screenmemo.db 时覆盖它（连同 -wal / -shm）；不加就拒绝
快照里是你的全部 OCR 文字等数据，用完删掉，不要提交。
`;

const { values } = args({ source: { type: "string" }, "out-dir": { type: "string" }, force: { type: "boolean" } }, usage);
const dir = outputDir(values["out-dir"], "snapshot");
// 没给 --out-dir 时目录是脚本自己建的：拍到一半出错或按 Ctrl+C 就整个删掉；拍完了才留下
const dispose = values["out-dir"] ? null : removeOnExit(dir, { label: "快照" });
const result = snapshotDatabase(resolve(values.source ?? realDatabasePath()), dir, { force: !!values.force });
dispose?.();
console.log(`快照 ${result.mb} MB，用时 ${result.seconds} s：${result.path}`);

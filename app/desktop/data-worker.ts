import { parentPort } from "node:worker_threads";
import { enableSharedConnection } from "./data/connection.js";
import { createDispatcher, setTurnYielder } from "./data/dispatch.js";
import { queryCommands } from "./data/queries.js";
import { segmentCommands } from "./data/segments.js";
import { mediaCommands, mediaJobCommands } from "./data/media.js";
import { aiFrameCommands } from "./data/aiFrames.js";
import { storageCommands } from "./data/storage.js";

// queries.ts 的命令（经 withDatabase）复用 worker 里常驻的一条连接：这些命令省掉每次约 10.8 ms 的开库 + 迁移，
// 只读查询也不再为迁移拿写锁、和引擎写帧抢锁。换库 / 删库时怎么处理见 data/connection.ts。
// segments / media / aiFrames / storage 的命令目前仍各自 openDatabase()（每次开库、在 BEGIN IMMEDIATE 里跑迁移），
// 其中时间线热路径上的 day_segments（60 s 轮询）、frame_page（查看器每翻一帧）还没改，留给后续任务换成 withDatabase；
// 会 yieldTurn 的长任务继续用自己的独立连接（常驻连接要求命令是同步的）
enableSharedConnection();

const commands = { ...queryCommands, ...segmentCommands, ...mediaCommands, ...aiFrameCommands, ...storageCommands };
// 命令按顺序一条条跑；删应用、历史维护这类一跑几分钟的命令在两批之间让排着的命令先跑（data/dispatch.ts）
const dispatcher = createDispatcher(commands, mediaJobCommands, (reply) => parentPort?.postMessage(reply));
setTurnYielder(dispatcher.yieldTurn);

parentPort?.on("message", (message) => dispatcher.receive(message));

parentPort?.postMessage({ type: "ready", commands: Object.keys(commands) });

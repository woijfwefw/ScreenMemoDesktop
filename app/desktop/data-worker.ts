import { parentPort } from "node:worker_threads";
import { enableSharedConnection } from "./data/connection.js";
import { createDispatcher, setTurnYielder } from "./data/dispatch.js";
import { queryCommands } from "./data/queries.js";
import { segmentCommands } from "./data/segments.js";
import { mediaCommands, mediaJobCommands } from "./data/media.js";
import { aiFrameCommands } from "./data/aiFrames.js";
import { storageCommands } from "./data/storage.js";

// 同步、短小的命令（经 withDatabase：queries / segments / aiFrames / storage 的全部，media 的缩略图查路径、
// 历史维护预览、排除记号计数）复用 worker 里常驻的一条连接：省掉每次约 10.8 ms 的开库 + 迁移，
// 只读查询也不再为迁移拿写锁、和引擎写帧抢锁。换库 / 删库时怎么处理见 data/connection.ts。
// 还用自己独立连接的：会 await / yieldTurn 的长任务（删应用的帧、历史维护：常驻连接要求命令是同步的），
// 和分批删、批间停顿让锁的删浏览器记录 / 清排除记号（见 data/media.ts）
enableSharedConnection();

const commands = { ...queryCommands, ...segmentCommands, ...mediaCommands, ...aiFrameCommands, ...storageCommands };
// 命令按顺序一条条跑；删应用、历史维护这类一跑几分钟的命令在两批之间让排着的命令先跑（data/dispatch.ts）
const dispatcher = createDispatcher(commands, mediaJobCommands, (reply) => parentPort?.postMessage(reply));
setTurnYielder(dispatcher.yieldTurn);

parentPort?.on("message", (message) => dispatcher.receive(message));

parentPort?.postMessage({ type: "ready", commands: Object.keys(commands) });

import { parentPort } from "node:worker_threads";
import { enableSharedConnection } from "./data/connection.js";
import { createDispatcher, setTurnYielder } from "./data/dispatch.js";
import { queryCommands } from "./data/queries.js";
import { segmentCommands } from "./data/segments.js";
import { mediaCommands, mediaJobCommands } from "./data/media.js";
import { aiFrameCommands } from "./data/aiFrames.js";
import { storageCommands } from "./data/storage.js";

// 整个 worker 只开一次库、只迁移一次，queries 的命令都复用这条连接（每条命令省掉约 10.8 ms 的开库 + 迁移，
// 只读查询也不再拿写锁、和引擎写帧抢锁）。换库 / 删库时怎么处理见 data/connection.ts
enableSharedConnection();

const commands = { ...queryCommands, ...segmentCommands, ...mediaCommands, ...aiFrameCommands, ...storageCommands };
// 命令按顺序一条条跑；删应用、历史维护这类一跑几分钟的命令在两批之间让排着的命令先跑（data/dispatch.ts）
const dispatcher = createDispatcher(commands, mediaJobCommands, (reply) => parentPort?.postMessage(reply));
setTurnYielder(dispatcher.yieldTurn);

parentPort?.on("message", (message) => dispatcher.receive(message));

parentPort?.postMessage({ type: "ready", commands: Object.keys(commands) });

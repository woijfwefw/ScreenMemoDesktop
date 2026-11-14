import { parentPort } from "node:worker_threads";
import { queryCommands } from "./data/queries.js";
import { segmentCommands } from "./data/segments.js";
import { mediaCommands } from "./data/media.js";
import { aiFrameCommands } from "./data/aiFrames.js";

const commands = { ...queryCommands, ...segmentCommands, ...mediaCommands, ...aiFrameCommands };
let work = Promise.resolve();

parentPort?.on("message", (message: { id: string; command: string; args: Record<string, any> }) => {
  work = work.then(async () => {
    try {
      if (!Object.hasOwn(commands, message.command)) throw new Error(`未知桌面命令：${message.command}`);
      const result = await commands[message.command](message.args);
      parentPort?.postMessage({ id: message.id, result });
    } catch (error) {
      parentPort?.postMessage({ id: message.id, error: error instanceof Error ? error.message : String(error) });
    }
  });
});

parentPort?.postMessage({ type: "ready", commands: Object.keys(commands) });

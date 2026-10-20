import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";

type Pending = { resolve(value: unknown): void; reject(error: Error): void };
let worker: Worker | undefined;
let ready: Promise<Set<string>> | undefined;
const requests = new Map<string, Pending>();

export function startDataWorker(): Promise<Set<string>> {
  if (ready) return ready;
  worker = new Worker(new URL("./data-worker.js", import.meta.url));
  const current = worker;
  ready = new Promise((resolve, reject) => {
    current.on("message", (message) => {
      if (message.type === "ready") {
        resolve(new Set(message.commands));
        return;
      }
      const pending = requests.get(message.id);
      if (!pending) return;
      requests.delete(message.id);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.result);
    });
    current.on("error", (error) => {
      reject(error);
      for (const pending of requests.values()) pending.reject(error);
      requests.clear();
    });
    current.on("exit", () => {
      const error = new Error("数据处理进程已退出");
      reject(error);
      for (const pending of requests.values()) pending.reject(error);
      requests.clear();
      if (worker === current) {
        worker = undefined;
        ready = undefined;
      }
    });
  });
  return ready;
}

export async function invokeData(command: string, args: Record<string, any>): Promise<unknown> {
  const names = await startDataWorker();
  if (!names.has(command)) throw new Error(`未知桌面命令：${command}`);
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    requests.set(id, { resolve, reject });
    worker!.postMessage({ id, command, args });
  });
}

export async function stopDataWorker(): Promise<void> {
  const current = worker;
  worker = undefined;
  ready = undefined;
  if (current) await current.terminate();
}

/**
 * 真的起一个 OCR 工作线程（workerData.role === 'ocr'）：esbuild 把 ocr-worker.ts 打成一个包，模型（./ocr.js）换成假的，
 * 库是临时目录里的真库。验证两件只在真线程里看得出来的事：
 * - 主线程 wakeOcrWorker 之后，空闲中的工作线程马上去取新帧（不用等 30 秒兜底轮询）；
 * - 模型加载失败、识别循环出错时，工作线程关掉模型会话、自己退出（主线程收到 exit，才会把 OCR 状态改回未就绪）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../shared/db.js";
import { IDLE_POLL_MS, wakeOcrWorker, type OcrWorkerData } from "./ocr-worker.js";

/** 假的 ./ocr.js：识别结果是文件名；workerData.fake 控制失败方式；close 时告诉主线程 */
const FAKE_OCR = `
import { basename } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
export function tuneSharp() {}
export class PpOcr {
  engine = "fake-engine";
  static async create() {
    if (workerData.fake === "create-fails") throw new Error("下载 OCR 模型失败（测试）");
    return new PpOcr();
  }
  async recognize(path) { return { text: "text of " + basename(path), regions: "", engine: "fake-engine" }; }
  async close() { parentPort.postMessage({ type: "fake-closed" }); }
}
`;

let bundleDir: string;
let bundle: string;
let directory: string;
let db: DatabaseSync;
const workers: Worker[] = [];

beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), "sm-ocr-thread-bundle-"));
  const fake = join(bundleDir, "fake-ocr.mjs");
  writeFileSync(fake, FAKE_OCR);
  bundle = join(bundleDir, "ocr-worker.bundle.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./ocr-worker.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: bundle,
    logLevel: "silent",
    plugins: [{
      name: "fake-ocr",
      setup(context) {
        context.onResolve({ filter: /^\.\/ocr\.js$/ }, (args) => (args.importer.endsWith("ocr-worker.ts") ? { path: fake } : undefined));
      },
    }],
  });
});

afterAll(() => { rmSync(bundleDir, { recursive: true, force: true }); });

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "sm-ocr-thread-"));
  db = openDatabase(join(directory, "screenmemo.db"));
  db.exec("INSERT INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
});

afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.terminate()));
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

interface Started {
  worker: Worker;
  messages: Array<{ type: string; message?: string }>;
  exited: Promise<number>;
  waitFor(type: string, ms?: number): Promise<void>;
}

function start(fake?: string): Started {
  const data: OcrWorkerData & { fake?: string } = { role: "ocr", dataDir: directory, tier: "best", fake };
  // 工作线程的 console.warn 不进测试输出
  const worker = new Worker(bundle, { workerData: data, stdout: true, stderr: true });
  workers.push(worker);
  const messages: Started["messages"] = [];
  const listeners: Array<() => void> = [];
  worker.on("message", (message) => { messages.push(message); for (const listener of listeners.splice(0)) listener(); });
  const exited = new Promise<number>((resolve) => worker.once("exit", resolve));
  const waitFor = (type: string, ms = 5_000) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${ms} ms 内没收到 ${type}：${JSON.stringify(messages)}`)), ms);
    const check = () => {
      if (messages.some((message) => message.type === type)) { clearTimeout(timer); resolve(); }
      else listeners.push(check);
    };
    check();
  });
  return { worker, messages, exited, waitFor };
}

function frame(id: number, capturedAt: number): void {
  db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash) VALUES (?, 'd1', ?, ?, ?)`)
    .run(id, capturedAt, `screenshots/${id}.webp`, `h${id}`);
}

const ocrText = (id: number) => (db.prepare("SELECT ocr_text FROM screenshots WHERE id = ?").get(id) as { ocr_text: string | null }).ocr_text;

async function until(condition: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return condition();
}

/** 退出时间要远小于识别循环的兜底轮询，才说明是自己退出、不是被定时器拖着 */
async function exitsWithin(exited: Promise<number>, ms: number): Promise<boolean> {
  return Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);
}

describe("真的 OCR 工作线程", () => {
  it("存帧后 wake：空闲中的工作线程马上取到新帧；不发 wake 就要等兜底轮询", { timeout: 20_000 }, async () => {
    const ocr = start();
    await ocr.waitFor("ready");
    // 等它取完一次（空的队列）、进入空闲等待
    await new Promise((resolve) => setTimeout(resolve, 300));
    frame(1, 1_000);
    // 没人叫醒：兜底轮询是 30 秒，1.5 秒内不会去取
    expect(IDLE_POLL_MS).toBeGreaterThanOrEqual(10_000);
    expect(await until(() => ocrText(1) !== null, 1_500)).toBe(false);
    // 主线程存完帧后发的那条消息
    wakeOcrWorker(ocr.worker);
    expect(await until(() => ocrText(1) !== null, 3_000)).toBe(true);
    expect(ocrText(1)).toBe("text of 1.webp");
    // 再存一帧、再叫醒：一样马上取到
    frame(2, 2_000);
    wakeOcrWorker(ocr.worker);
    expect(await until(() => ocrText(2) !== null, 3_000)).toBe(true);
  });

  it("模型加载失败：发 error 后工作线程自己退出", { timeout: 20_000 }, async () => {
    const ocr = start("create-fails");
    await ocr.waitFor("error");
    expect(ocr.messages.find((message) => message.type === "error")?.message).toContain("下载 OCR 模型失败");
    expect(await exitsWithin(ocr.exited, 5_000)).toBe(true);
    expect(ocr.messages.some((message) => message.type === "ready")).toBe(false);
  });

  it("就绪后识别循环读库出错：关掉模型会话、发 error，工作线程自己退出", { timeout: 20_000 }, async () => {
    const ocr = start();
    await ocr.waitFor("ready");
    await new Promise((resolve) => setTimeout(resolve, 300));
    // 取帧语句写了 INDEXED BY：索引没了，工作线程下次取帧就报错（代替磁盘 IO 错误、busy 超时之类）
    db.exec("DROP INDEX idx_screenshots_ocr_pick");
    wakeOcrWorker(ocr.worker);
    await ocr.waitFor("error");
    expect(ocr.messages.find((message) => message.type === "error")?.message).toMatch(/idx_screenshots_ocr_pick/);
    expect(ocr.messages.some((message) => message.type === "fake-closed")).toBe(true);
    expect(await exitsWithin(ocr.exited, 5_000)).toBe(true);
  });

  it("开库失败：没加载模型就退出", { timeout: 20_000 }, async () => {
    db.close();
    rmSync(join(directory, "screenmemo.db"), { force: true });
    rmSync(join(directory, "screenmemo.db-wal"), { force: true });
    rmSync(join(directory, "screenmemo.db-shm"), { force: true });
    // 库文件的位置是个目录：openDatabase 一定失败
    mkdirSync(join(directory, "screenmemo.db"));
    db = openDatabase(join(directory, "other.db"));
    const ocr = start();
    await ocr.waitFor("error");
    expect(await exitsWithin(ocr.exited, 5_000)).toBe(true);
    expect(ocr.messages.map((message) => message.type)).toEqual(["error"]);
  });
});

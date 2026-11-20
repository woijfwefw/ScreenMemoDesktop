/**
 * 真的 fork OCR 子进程：esbuild 把 ocr-child.ts 打成一个包，模型（./ocr.js）换成假的，库是临时目录里的真库。
 * 验证只有真进程才看得出来的事：有待办才拉起、空闲后自己退出、退出后新帧再拉起、任何时刻最多一个子进程、
 * 同一帧不识别两次、引擎停止时子进程退出（不按时就被结束）、引擎被强杀（IPC 断开）时子进程自己退出
 * （正在识别的帧放下不写，留给下一个子进程）、wake 真的经 IPC 叫醒空闲的子进程、崩溃 / 模型加载失败 /
 * 就绪后读库出错时按退避重启、内存不足时报退避后退出由主进程到点再拉起。
 */
import { fork, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../shared/db.js";
import {
  IDLE_POLL_MS, MAX_OCR_FAILURES, OCR_CHILD_FLAG, OCR_FAILED, OcrQueue, OcrSupervisor, ocrForkOptions,
  type OcrChildConfig, type OcrChildHandle, type OcrSupervisorOptions,
} from "./ocr-worker.js";

/**
 * 假的 ./ocr.js：识别结果是文件名。每一步都往 FAKE_OCR_LOG 里追加一行（带 pid），测试据此看哪个进程识别了哪帧；
 * FAKE_OCR_MODE 控制失败方式（oom-once / fatal-oom-once 用 FAKE_OCR_MARK 文件记「已经失败过一次」），
 * FAKE_OCR_RECOGNIZE_MS 让识别慢一点，FAKE_OCR_CREATE_MS 让加载模型慢一点。
 */
const FAKE_OCR = `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const mode = process.env.FAKE_OCR_MODE ?? "";
const log = (line) => { if (process.env.FAKE_OCR_LOG) appendFileSync(process.env.FAKE_OCR_LOG, line + " " + process.pid + "\\n"); };
const recognizeMs = Number(process.env.FAKE_OCR_RECOGNIZE_MS ?? 0);
const createMs = Number(process.env.FAKE_OCR_CREATE_MS ?? 0);
export function tuneSharp() {}
export class PpOcr {
  engine = "fake-engine";
  static async create() {
    log("create");
    if (mode === "create-fails") throw new Error("下载 OCR 模型失败（测试）");
    if (createMs) await new Promise((resolve) => setTimeout(resolve, createMs));
    return new PpOcr();
  }
  async recognize(path) {
    const name = basename(path);
    log("recognize " + name);
    // 模拟原生代码崩溃：不走 JS 的错误处理、不发 error 消息
    if (mode === "crash") process.reallyExit(7);
    // 第一次识别时系统内存不足（onnxruntime 的 std::bad_alloc），之后正常
    if (mode === "oom-once" && !existsSync(process.env.FAKE_OCR_MARK)) {
      writeFileSync(process.env.FAKE_OCR_MARK, "");
      throw new Error("bad allocation");
    }
    // 第一次识别时 V8 Fatal OOM（给输出张量分配 ArrayBuffer 失败）：JS 里接不住，node 以 134 退出，来不及发 error
    if (mode === "fatal-oom-once" && !existsSync(process.env.FAKE_OCR_MARK)) {
      writeFileSync(process.env.FAKE_OCR_MARK, "");
      process.reallyExit(134);
    }
    if (recognizeMs) await new Promise((resolve) => setTimeout(resolve, recognizeMs));
    return { text: "text of " + name, regions: "", engine: "fake-engine" };
  }
  async close() { log("close"); }
}
`;

const ENGINE = "fake-engine";
const quiet = { info: () => {}, warn: () => {} };

let bundleDir: string;
let bundle: string;
let directory: string;
let db: DatabaseSync;
let logFile: string;
const supervisors: OcrSupervisor[] = [];
const spawned: ChildProcess[] = [];

beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), "sm-ocr-child-bundle-"));
  const fake = join(bundleDir, "fake-ocr.mjs");
  writeFileSync(fake, FAKE_OCR);
  bundle = join(bundleDir, "ocr-child.bundle.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./ocr-child.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: bundle,
    logLevel: "silent",
    plugins: [{
      name: "fake-ocr",
      setup(context) {
        context.onResolve({ filter: /^\.\/ocr\.js$/ }, (args) => (args.importer.endsWith("ocr-child.ts") ? { path: fake } : undefined));
      },
    }],
  });
}, 60_000);

afterAll(() => { rmSync(bundleDir, { recursive: true, force: true }); });

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "sm-ocr-child-"));
  db = openDatabase(join(directory, "screenmemo.db"));
  db.exec("INSERT INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
  logFile = join(directory, "fake-ocr.log");
});

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map((supervisor) => supervisor.stop()));
  for (const child of spawned.splice(0)) { try { child.kill(); } catch { /* 已经退出 */ } }
  db.close();
  // 刚被结束的进程可能还没放开库文件
  for (let attempt = 0; ; attempt += 1) {
    try { rmSync(directory, { recursive: true, force: true }); break; } catch (error) {
      if (attempt >= 50) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
});

interface Watched {
  supervisor: OcrSupervisor;
  /** 每次 fork 的时间和进程 */
  forks: Array<{ at: number; child: ChildProcess }>;
  /** 同时活着的子进程最多几个（fork 到 close 之间算活着） */
  maxAlive(): number;
  ready: boolean[];
}

function supervise(options: {
  idleExitMs?: number;
  env?: Record<string, string>;
  config?: Partial<OcrChildConfig>;
  extra?: Partial<OcrSupervisorOptions>;
} = {}): Watched {
  const queue = new OcrQueue(db, ENGINE);
  const forks: Watched["forks"] = [];
  const ready: boolean[] = [];
  let alive = 0;
  let maxAlive = 0;
  const supervisor = new OcrSupervisor({
    childPath: bundle,
    config: { dataDir: directory, tier: "best", idleExitMs: options.idleExitMs ?? 60_000, ...options.config },
    hasPending: () => queue.next() !== undefined,
    // 和引擎（main.ts）一样：按主进程给的错误记失败，像是内存不足的崩溃不计次数
    frameCrashed: (id, error) => { queue.fail(id, error); },
    onReady: (value) => ready.push(value),
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: { ...process.env, FAKE_OCR_LOG: logFile, ...options.env },
    fork: (path, args, forkOptions) => {
      const child = fork(path, args, forkOptions);
      forks.push({ at: Date.now(), child });
      alive += 1;
      maxAlive = Math.max(maxAlive, alive);
      child.once("close", () => { alive -= 1; });
      return child as OcrChildHandle;
    },
    log: quiet,
    ...options.extra,
  });
  supervisors.push(supervisor);
  return { supervisor, forks, maxAlive: () => maxAlive, ready };
}

function frame(id: number, capturedAt: number): void {
  db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash) VALUES (?, 'd1', ?, ?, ?)`)
    .run(id, capturedAt, `screenshots/${id}.webp`, `h${id}`);
}

const ocrText = (id: number) => (db.prepare("SELECT ocr_text FROM screenshots WHERE id = ?").get(id) as { ocr_text: string | null }).ocr_text;
const ocrRow = (id: number) => db.prepare("SELECT ocr_engine, ocr_failures FROM screenshots WHERE id = ?").get(id) as { ocr_engine: string | null; ocr_failures: number };
const logLines = (): string[] => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean) : []);

async function until(condition: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return condition();
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

const exitCode = (child: ChildProcess) => new Promise<number | null>((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) resolve(child.exitCode);
  else child.once("exit", (code) => resolve(code));
});

describe("真的 OCR 子进程", () => {
  it("有待办才拉起；空闲 idleExitMs 后自己干净退出；退出后新帧到达再拉起", { timeout: 30_000 }, async () => {
    const watched = supervise({ idleExitMs: 600 });
    watched.supervisor.start();
    watched.supervisor.frameSaved();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(watched.forks).toHaveLength(0);

    frame(1, 1_000);
    watched.supervisor.frameSaved();
    expect(watched.forks).toHaveLength(1);
    expect(await until(() => ocrText(1) !== null, 5_000)).toBe(true);
    expect(ocrText(1)).toBe("text of 1.webp");
    expect(await until(() => watched.ready.includes(true), 2_000)).toBe(true);
    // 识别完空闲 0.6 秒后自己退出，退出码 0、关了模型会话
    const first = watched.forks[0].child;
    expect(await exitCode(first)).toBe(0);
    expect(await until(() => !watched.supervisor.running(), 2_000)).toBe(true);
    expect(logLines()).toContain(`close ${first.pid}`);
    expect(isAlive(first.pid!)).toBe(false);
    // 空闲退出不改就绪状态
    expect(watched.ready).toEqual([true]);

    frame(2, 2_000);
    watched.supervisor.frameSaved();
    expect(watched.forks).toHaveLength(2);
    expect(await until(() => ocrText(2) !== null, 5_000)).toBe(true);
    expect(watched.maxAlive()).toBe(1);
  });

  it("帧在子进程空闲退出前后不停地来：任何时刻最多一个子进程，每帧恰好识别一次，一帧不丢", { timeout: 60_000 }, async () => {
    // 识别完一帧歇 300 ms、再空闲 100 ms 就退出；帧每 0–1000 ms 来一帧：不少帧正好撞在子进程决定退出、
    // 正在退出、刚退出的那一刻
    const watched = supervise({ idleExitMs: 100 });
    watched.supervisor.start();
    let seed = 7;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
    const total = 20;
    for (let id = 1; id <= total; id += 1) {
      frame(id, id * 1_000);
      watched.supervisor.frameSaved();
      await new Promise((resolve) => setTimeout(resolve, Math.floor(random() * 1_000)));
    }
    expect(await until(() => Array.from({ length: total }, (_, index) => ocrText(index + 1)).every((value) => value !== null), 20_000)).toBe(true);
    expect(await until(() => !watched.supervisor.running(), 5_000)).toBe(true);

    const lines = logLines();
    const recognized = lines.filter((line) => line.startsWith("recognize ")).map((line) => line.split(" ")[1]);
    expect(recognized.sort()).toEqual(Array.from({ length: total }, (_, index) => `${index + 1}.webp`).sort());
    // 进程生命周期在日志里不交叠：一个 create 之后到它的 close 之前不会有别的进程 create / recognize
    let current: string | undefined;
    for (const line of lines) {
      const [step, ...rest] = line.split(" ");
      const pid = rest.at(-1);
      if (step === "create") { expect(current).toBeUndefined(); current = pid; }
      else if (step === "recognize") expect(pid).toBe(current);
      else if (step === "close") { expect(pid).toBe(current); current = undefined; }
    }
    expect(watched.maxAlive()).toBe(1);
    // 确实发生过空闲退出、又重新拉起
    expect(watched.forks.length).toBeGreaterThan(1);
  });

  it("引擎停止时正在识别（一帧要 5 秒上下）：放下这帧马上退出，不等它做完、不等满 5 秒被结束；这帧仍待识别、不计失败，下次再识别", { timeout: 30_000 }, async () => {
    frame(1, 1_000);
    const watched = supervise({ env: { FAKE_OCR_RECOGNIZE_MS: "6000" } });
    watched.supervisor.start();
    expect(await until(() => logLines().some((line) => line.startsWith("recognize 1.webp")), 5_000)).toBe(true);
    const child = watched.forks[0].child;
    const started = Date.now();
    await watched.supervisor.stop();
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(child.exitCode).toBe(0);
    expect(isAlive(child.pid!)).toBe(false);
    expect(ocrRow(1)).toEqual({ ocr_engine: null, ocr_failures: 0 });
    // 引擎下次起来：照样识别它
    const next = supervise();
    next.supervisor.start();
    expect(await until(() => ocrText(1) !== null, 5_000)).toBe(true);
    expect(ocrText(1)).toBe("text of 1.webp");
  });

  it("引擎停止时子进程空闲或正在加载模型：空闲的马上正常收尾退出；卡在加载模型里不理睬的，等 stopTimeoutMs 就结束它", { timeout: 30_000 }, async () => {
    frame(1, 1_000);
    const idle = supervise();
    idle.supervisor.start();
    expect(await until(() => ocrText(1) !== null, 5_000)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const idleChild = idle.forks[0].child;
    const idleAt = Date.now();
    await idle.supervisor.stop();
    expect(Date.now() - idleAt).toBeLessThan(2_000);
    expect(idleChild.exitCode).toBe(0);
    expect(logLines()).toContain(`close ${idleChild.pid}`);

    // 加载模型要 60 秒（下载中、机器很卡）：收到 stop 也要等加载完才理睬，超时就结束它
    frame(2, 2_000);
    const stuck = supervise({ env: { FAKE_OCR_CREATE_MS: "60000" }, extra: { stopTimeoutMs: 500 } });
    stuck.supervisor.start();
    expect(await until(() => logLines().filter((line) => line.startsWith("create")).length === 2, 5_000)).toBe(true);
    const stuckChild = stuck.forks[0].child;
    const stopAt = Date.now();
    await stuck.supervisor.stop();
    expect(Date.now() - stopAt).toBeLessThan(3_000);
    expect(stuckChild.exitCode !== 0).toBe(true);
    expect(await until(() => !isAlive(stuckChild.pid!), 3_000)).toBe(true);
  });

  it("引擎被强杀（IPC 断开）：子进程自己发现并退出，不留孤儿", { timeout: 30_000 }, async () => {
    // 假引擎：用和 OcrSupervisor 一样的选项 fork 子进程（Windows 上 detached），子进程就绪后打印它的 pid，然后一直挂着
    const engineScript = join(bundleDir, "fake-engine.mjs");
    writeFileSync(engineScript, `
      import { fork } from "node:child_process";
      const child = fork(process.argv[2], [${JSON.stringify(OCR_CHILD_FLAG)}, process.argv[3]], JSON.parse(process.argv[4]));
      child.on("message", (message) => { if (message.type === "ready") console.log("child " + child.pid); });
      setInterval(() => {}, 1000);
    `);
    const config: OcrChildConfig = { dataDir: directory, tier: "best", idleExitMs: 60_000 };
    const forkOptions = ocrForkOptions(process.platform, ["ignore", "ignore", "ignore", "ipc"]);
    const engine = spawn(process.execPath, [engineScript, bundle, JSON.stringify(config), JSON.stringify(forkOptions)], {
      stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, FAKE_OCR_LOG: logFile },
      windowsHide: true,
    });
    spawned.push(engine);
    let output = "";
    engine.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    expect(await until(() => /child (\d+)/.test(output), 10_000)).toBe(true);
    const childPid = Number(/child (\d+)/.exec(output)![1]);
    expect(isAlive(childPid)).toBe(true);
    // 强杀引擎（Windows 上是 TerminateProcess，引擎来不及做任何事）
    process.kill(engine.pid!, "SIGKILL");
    await exitCode(engine);
    // 子进程空闲（idleExitMs 60 秒），不会因为空闲退出。Windows 上它是 detached 拉起的，不在引擎「随父进程关闭」的
    // 作业对象里，系统不会随引擎结束它：全靠 IPC 断开后自己退出（各平台都一样）
    expect(await until(() => !isAlive(childPid), 8_000)).toBe(true);
    expect(logLines()).toContain(`close ${childPid}`);
  });

  it.runIf(process.platform === "win32")("Windows：没有控制台的引擎拉起的子进程也没有控制台（不多出 conhost.exe）；IPC、继承的输出照常，引擎被强杀后照样退出", { timeout: 30_000 }, async () => {
    const out = join(directory, "child-output.log");
    const engineScript = join(bundleDir, "fake-engine-console.mjs");
    // 假引擎：自己以 DETACHED_PROCESS 拉起（和真引擎一样没有控制台），再按 OcrSupervisor 的选项 fork 子进程（输出继承引擎的，
    // 引擎的输出写进文件）；子进程就绪后打印 pid
    writeFileSync(engineScript, `
      import { fork } from "node:child_process";
      const child = fork(process.argv[2], [${JSON.stringify(OCR_CHILD_FLAG)}, process.argv[3]], JSON.parse(process.argv[4]));
      child.on("message", (message) => { if (message.type === "ready") console.log("child " + child.pid); });
      setInterval(() => {}, 1000);
    `);
    const config: OcrChildConfig = { dataDir: directory, tier: "best", idleExitMs: 60_000 };
    const forkOptions = ocrForkOptions("win32");
    const log = openSync(out, "a");
    const engine = spawn(process.execPath, [engineScript, bundle, JSON.stringify(config), JSON.stringify(forkOptions)], {
      detached: true,
      stdio: ["ignore", log, log],
      env: { ...process.env, FAKE_OCR_LOG: logFile },
      windowsHide: true,
    });
    closeSync(log);
    spawned.push(engine);
    const output = () => (existsSync(out) ? readFileSync(out, "utf8") : "");
    expect(await until(() => /child (\d+)/.test(output()), 10_000)).toBe(true);
    const childPid = Number(/child (\d+)/.exec(output())![1]);
    const listing = spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      `Get-CimInstance Win32_Process -Filter "ParentProcessId=${childPid} or ParentProcessId=${engine.pid}" | ForEach-Object { $_.Name + ' ' + $_.ParentProcessId }`,
    ], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
    const children = listing.stdout.trim().split(/\r?\n/).filter(Boolean);
    expect(children).toContain(`node.exe ${engine.pid}`);
    expect(children.filter((line) => line.startsWith("conhost.exe"))).toEqual([]);
    process.kill(engine.pid!, "SIGKILL");
    await exitCode(engine);
    expect(await until(() => !isAlive(childPid), 8_000)).toBe(true);
    // IPC 断开后子进程正常收尾，日志照样写进引擎的输出
    expect(await until(() => output().includes("和引擎的连接断了"), 2_000)).toBe(true);
  });

  it("IPC 断开：子进程发现后关掉模型会话、自己干净退出", { timeout: 30_000 }, async () => {
    const config: OcrChildConfig = { dataDir: directory, tier: "best", idleExitMs: 60_000 };
    const child = fork(bundle, [OCR_CHILD_FLAG, JSON.stringify(config)], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      execArgv: [],
      env: { ...process.env, FAKE_OCR_LOG: logFile },
    });
    spawned.push(child);
    const ready = new Promise<void>((resolve) => child.on("message", (message: { type?: string }) => { if (message.type === "ready") resolve(); }));
    await ready;
    const started = Date.now();
    child.disconnect();
    expect(await exitCode(child)).toBe(0);
    // 空闲退出要 60 秒，这里是因为 IPC 断了
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(logLines()).toContain(`close ${child.pid}`);
  });

  it("识别中途崩溃：按退避重启，同一帧把进程弄崩 3 次就标失败，不再拉起", { timeout: 30_000 }, async () => {
    frame(1, 1_000);
    const watched = supervise({ env: { FAKE_OCR_MODE: "crash" }, extra: { backoffMs: { min: 300, max: 1_200 } } });
    watched.supervisor.start();
    expect(await until(() => ocrRow(1).ocr_engine === OCR_FAILED, 15_000)).toBe(true);
    expect(MAX_OCR_FAILURES).toBe(3);
    expect(ocrRow(1).ocr_failures).toBe(3);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(watched.forks).toHaveLength(3);
    const gaps = watched.forks.slice(1).map((entry, index) => entry.at - watched.forks[index].at);
    expect(gaps[0]).toBeGreaterThanOrEqual(300);
    expect(gaps[1]).toBeGreaterThanOrEqual(600);
    expect(watched.ready.filter((value) => !value).length).toBe(3);
    expect(watched.maxAlive()).toBe(1);
  });

  it("模型加载失败：退避重启而不是每秒狂拉，也不算到帧头上", { timeout: 30_000 }, async () => {
    frame(1, 1_000);
    const watched = supervise({ env: { FAKE_OCR_MODE: "create-fails" }, extra: { backoffMs: { min: 300, max: 1_200 } } });
    watched.supervisor.start();
    const started = Date.now();
    while (Date.now() - started < 3_000) {
      watched.supervisor.frameSaved();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // 0、0.3、0.9、2.1 秒左右各一次（加上进程启动时间只会更少）
    expect(watched.forks.length).toBeGreaterThanOrEqual(2);
    expect(watched.forks.length).toBeLessThanOrEqual(4);
    expect(watched.ready.every((value) => value === false)).toBe(true);
    expect(ocrRow(1)).toEqual({ ocr_engine: null, ocr_failures: 0 });
    for (const { child } of watched.forks.slice(0, -1)) expect(child.exitCode).toBe(1);
  });

  it("活着的空闲子进程收到 wake 立刻去取新帧：不等 30 秒的兜底轮询，也不重新拉起", { timeout: 30_000 }, async () => {
    frame(1, 1_000);
    // 空闲 60 秒才退出：wake 要是没送到，第二帧要等 IDLE_POLL_MS（30 秒）
    const watched = supervise({ idleExitMs: 60_000 });
    watched.supervisor.start();
    expect(await until(() => ocrText(1) !== null, 5_000)).toBe(true);
    // 识别完一帧歇 BETWEEN_FRAMES_MS，再取不到帧就进入空闲等待
    await new Promise((resolve) => setTimeout(resolve, 800));
    frame(2, 2_000);
    const savedAt = Date.now();
    watched.supervisor.frameSaved();
    expect(await until(() => ocrText(2) !== null, 2_000)).toBe(true);
    expect(Date.now() - savedAt).toBeLessThan(2_000);
    expect(IDLE_POLL_MS).toBeGreaterThanOrEqual(30_000);
    expect(watched.forks).toHaveLength(1);
    expect(watched.supervisor.running()).toBe(true);
    expect(logLines().filter((line) => line.startsWith("create"))).toHaveLength(1);
  });

  it("就绪后识别循环读库出错：关掉模型会话和库、报错、以 1 退出；主进程记未就绪、按退避重启", { timeout: 30_000 }, async () => {
    frame(1, 1_000);
    const watched = supervise({ extra: { backoffMs: { min: 500, max: 500 } } });
    watched.supervisor.start();
    expect(await until(() => ocrText(1) !== null, 5_000)).toBe(true);
    expect(await until(() => watched.ready.length === 1, 2_000)).toBe(true);
    const first = watched.forks[0].child;
    await new Promise((resolve) => setTimeout(resolve, 800));
    // 表改了名：子进程被叫醒去取帧时读库出错（主进程这边查积压也出错，不拉起、不抛）
    db.exec("ALTER TABLE screenshots RENAME TO screenshots_moved");
    watched.supervisor.frameSaved();
    expect(await exitCode(first)).toBe(1);
    const failedAt = Date.now();
    expect(logLines()).toContain(`close ${first.pid}`);
    expect(await until(() => !watched.supervisor.running(), 2_000)).toBe(true);
    expect(watched.ready).toEqual([true, false]);
    // 表恢复、来了新帧：退避（0.5 秒）到点后重新拉起
    db.exec("ALTER TABLE screenshots_moved RENAME TO screenshots");
    frame(2, 2_000);
    watched.supervisor.frameSaved();
    expect(await until(() => ocrText(2) !== null, 5_000)).toBe(true);
    expect(watched.forks).toHaveLength(2);
    expect(watched.forks[1].at - failedAt).toBeGreaterThanOrEqual(400);
    expect(await until(() => watched.ready.length === 3, 2_000)).toBe(true);
    expect(watched.ready).toEqual([true, false, true]);
    expect(watched.maxAlive()).toBe(1);
  });

  it("内存不足：报退避、关掉模型会话和库、干净退出；主进程到点再拉起，不算崩溃退避，就绪状态不变", { timeout: 30_000 }, async () => {
    frame(1, 1_000);
    const watched = supervise({
      env: { FAKE_OCR_MODE: "oom-once", FAKE_OCR_MARK: join(directory, "oom.mark") },
      config: { oomBackoffMs: { min: 1_000, max: 1_000 } },
      // 要是算成崩溃，60 秒后才会再拉起
      extra: { backoffMs: { min: 60_000, max: 60_000 } },
    });
    watched.supervisor.start();
    expect(watched.forks).toHaveLength(1);
    const first = watched.forks[0].child;
    expect(await exitCode(first)).toBe(0);
    const exitedAt = Date.now();
    // 不占着模型会话和库等 1–2 分钟：已经关了、进程已经退了
    expect(logLines()).toContain(`close ${first.pid}`);
    expect(isAlive(first.pid!)).toBe(false);
    // 不计次数：内存压力再久，也不会因为之后一两次别的错误把这帧标失败
    expect(ocrRow(1)).toEqual({ ocr_engine: null, ocr_failures: 0 });
    // 退避期间存帧也不拉起
    frame(2, 2_000);
    while (Date.now() - exitedAt < 500) {
      watched.supervisor.frameSaved();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(watched.forks).toHaveLength(1);
    // 到点再拉起，两帧都识别了
    expect(await until(() => ocrText(1) !== null && ocrText(2) !== null, 5_000)).toBe(true);
    expect(watched.forks).toHaveLength(2);
    expect(watched.forks[1].at - watched.forks[0].at).toBeGreaterThanOrEqual(1_000);
    expect(watched.ready).toEqual([true, true]);
    expect(ocrRow(1)).toEqual({ ocr_engine: ENGINE, ocr_failures: 0 });
    expect(watched.maxAlive()).toBe(1);
  });

  it("识别中途 V8 Fatal OOM（以 134 退出、没来得及报错）：按内存不足退避后再拉起，不算崩溃退避、不改就绪状态，这帧不计失败", { timeout: 30_000 }, async () => {
    frame(1, 1_000);
    const watched = supervise({
      env: { FAKE_OCR_MODE: "fatal-oom-once", FAKE_OCR_MARK: join(directory, "fatal.mark") },
      config: { oomBackoffMs: { min: 1_000, max: 1_000 } },
      // 要是算成崩溃，60 秒后才会再拉起
      extra: { backoffMs: { min: 60_000, max: 60_000 } },
    });
    watched.supervisor.start();
    const first = watched.forks[0].child;
    expect(await exitCode(first)).toBe(134);
    expect(await until(() => !watched.supervisor.running(), 3_000)).toBe(true);
    expect(ocrRow(1)).toEqual({ ocr_engine: null, ocr_failures: 0 });
    // 1 秒（内存不足的退避）后再拉起，这次识别成功
    expect(await until(() => ocrText(1) !== null, 8_000)).toBe(true);
    expect(watched.forks).toHaveLength(2);
    expect(watched.forks[1].at - watched.forks[0].at).toBeGreaterThanOrEqual(1_000);
    expect(ocrRow(1)).toEqual({ ocr_engine: ENGINE, ocr_failures: 0 });
    expect(watched.ready).toEqual([true, true]);
  });

  it("IPC 断开时正在识别：不做完这帧、不写结果，马上退出；这帧留给下一个子进程，不会两个进程同时识别它", { timeout: 30_000 }, async () => {
    frame(1, 1_000);
    const config: OcrChildConfig = { dataDir: directory, tier: "best", idleExitMs: 60_000 };
    const child = fork(bundle, [OCR_CHILD_FLAG, JSON.stringify(config)], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      execArgv: [],
      // 这一帧要识别 5 秒
      env: { ...process.env, FAKE_OCR_LOG: logFile, FAKE_OCR_RECOGNIZE_MS: "5000" },
    });
    spawned.push(child);
    expect(await until(() => logLines().includes(`recognize 1.webp ${child.pid}`), 10_000)).toBe(true);
    const started = Date.now();
    child.disconnect();
    expect(await exitCode(child)).toBe(0);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(isAlive(child.pid!)).toBe(false);
    // 没写结果，仍是待识别、也没记失败
    expect(ocrRow(1)).toEqual({ ocr_engine: null, ocr_failures: 0 });
    // 重启后的引擎拉起的子进程把它识别了；旧进程早已退出，不会和它同时挑中这帧
    const watched = supervise();
    watched.supervisor.start();
    expect(await until(() => ocrText(1) !== null, 10_000)).toBe(true);
    const newPid = watched.forks[0].child.pid;
    expect(logLines().filter((line) => line.startsWith("recognize 1.webp"))).toEqual([`recognize 1.webp ${child.pid}`, `recognize 1.webp ${newPid}`]);
  });

  it("开库失败：报错退出，不加载模型", { timeout: 20_000 }, async () => {
    db.close();
    rmSync(join(directory, "screenmemo.db"), { force: true });
    rmSync(join(directory, "screenmemo.db-wal"), { force: true });
    rmSync(join(directory, "screenmemo.db-shm"), { force: true });
    // 库文件的位置是个目录：子进程的 openDatabase 一定失败；主进程这边查积压用测试自己的另一个库
    mkdirSync(join(directory, "screenmemo.db"));
    db = openDatabase(join(directory, "other.db"));
    db.exec("INSERT INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    frame(1, 1_000);
    const watched = supervise({ extra: { backoffMs: { min: 60_000, max: 60_000 } } });
    watched.supervisor.start();
    expect(watched.forks).toHaveLength(1);
    expect(await exitCode(watched.forks[0].child)).toBe(1);
    expect(watched.ready).toEqual([false]);
    expect(logLines().some((line) => line.startsWith("create"))).toBe(false);
  });
});

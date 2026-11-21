/**
 * 原生助手会话：用假子进程（PassThrough 当 stdin/stdout）和手动推进的时钟，不起真实助手。
 * 覆盖：不带 id 的事件行分发、带 id 的响应、空闲 60 s 释放（A14）、录制图标显示期间不释放、助手崩了重新显示图标。
 */
import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { CaptureRules } from "../engine/config.js";
import {
  captureResult,
  captureWith,
  createNativeClient,
  indicatorTextOnly,
  INDICATOR_RESTART_DELAYS_MS,
  NATIVE_EXIT_GRACE_MS,
  NATIVE_IDLE_RELEASE_MS,
  normalizeFrontmost,
  readRawCapture,
  releaseRawBuffer,
  removeRawFile,
  screenMemoAppId,
  type NativeEvent,
  type RawCapture,
} from "./native.js";

interface Request {
  id: number;
  operation: string;
  args: Record<string, unknown>;
}

class FakeHelper extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout: PassThrough;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly requests: Request[] = [];
  stdinEnded = false;
  killed = false;
  /** false 时不自动回复，由测试调 respond */
  autoRespond = true;
  /** true 时 stdin 关了也不退出（模拟卡住的助手） */
  ignoreEof = false;
  /**
   * 像真助手那样串行：主线程写响应时管道满了就卡在那儿，写完之前读不到下一行、也读不到 stdin 的 EOF。
   * respondBlocking 的写入和 EOF 都排在这个队列里。
   */
  private work: Promise<void> = Promise.resolve();

  /** stdoutHighWaterMark：管道缓冲大小，用来模拟背压（真实管道约 64 KB） */
  constructor(options: { stdoutHighWaterMark?: number } = {}) {
    super();
    this.stdout = new PassThrough(options.stdoutHighWaterMark === undefined ? {} : { highWaterMark: options.stdoutHighWaterMark });
    createInterface({ input: this.stdin }).on("line", (line) => {
      const request = JSON.parse(line) as Request;
      this.requests.push(request);
      if (this.autoRespond) this.respond(request.id, request.operation === "frontmost" ? { appId: "a.exe", windowTitle: null } : true);
    });
    this.stdin.on("finish", () => {
      this.stdinEnded = true;
      if (!this.ignoreEof) this.work = this.work.then(() => this.exit(0, null));
    });
  }

  respond(id: number, result: unknown): void {
    this.stdout.write(`${JSON.stringify({ id, result })}\n`);
  }

  /**
   * 分块写一个（大）响应：块与块之间让出事件循环（真实助手写管道需要时间），某块写满管道就等对面读走（drain）。
   * 第一块同步写出，返回写完的 Promise。
   */
  respondBlocking(id: number, result: unknown, chunkSize = 4096): Promise<void> {
    const text = `${JSON.stringify({ id, result })}\n`;
    const write = async () => {
      for (let offset = 0; offset < text.length; offset += chunkSize) {
        if (offset > 0) await new Promise<void>((resolve) => setImmediate(resolve));
        if (this.exitCode !== null || this.signalCode !== null) return;
        if (!this.stdout.write(text.slice(offset, offset + chunkSize))) await once(this.stdout, "drain");
      }
    };
    const done = write();
    this.work = this.work.then(() => done);
    return done;
  }

  fail(id: number, error: string): void {
    this.stdout.write(`${JSON.stringify({ id, error })}\n`);
  }

  emitEvent(action: string): void {
    this.stdout.write(`${JSON.stringify({ event: "indicator", action })}\n`);
  }

  kill(): boolean {
    this.killed = true;
    this.exit(null, "SIGTERM");
    return true;
  }

  crash(): void {
    this.exit(3, null);
  }

  exit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.emit("exit", code, signal);
  }

  operations(): string[] {
    return this.requests.map((request) => request.operation);
  }
}

/** 手动推进的时钟：setTimeout 只记下来，advance 时按时间顺序触发。 */
class FakeClock {
  time = 0;
  private nextId = 0;
  private timers = new Map<number, { at: number; callback: () => void }>();

  setTimeout = (callback: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = ++this.nextId;
    this.timers.set(id, { at: this.time + ms, callback });
    return { id, unref() {} } as unknown as ReturnType<typeof setTimeout>;
  };

  clearTimeout = (timer: ReturnType<typeof setTimeout>): void => {
    this.timers.delete((timer as unknown as { id: number }).id);
  };

  now = (): number => this.time;

  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.time = due[1].at;
      due[1].callback();
      await settle();
    }
    this.time = target;
    await settle();
  }

  pending(): number {
    return this.timers.size;
  }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

function setup(helperOptions: { stdoutHighWaterMark?: number } = {}) {
  const clock = new FakeClock();
  const helpers: FakeHelper[] = [];
  const warnings: string[] = [];
  const client = createNativeClient({
    spawnHelper: () => {
      const helper = new FakeHelper(helperOptions);
      helpers.push(helper);
      return helper as unknown as ChildProcess;
    },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
    warn: (message) => warnings.push(message),
  });
  return { clock, helpers, warnings, client, last: () => helpers[helpers.length - 1] };
}

const ARGS = { tooltip: "ScreenMemo 正在录制", openLabel: "打开 ScreenMemo", stopLabel: "停止录制" };

describe("原生助手会话", () => {
  it("带 id 的响应照常交给对应请求；不带 id 的事件行分发给所有监听者，取消订阅后不再收到", async () => {
    const { client, last } = setup();
    const events: NativeEvent[] = [];
    const other: NativeEvent[] = [];
    const unsubscribe = client.onEvent((event) => events.push(event));
    client.onEvent((event) => other.push(event));

    await expect(client.call("frontmost")).resolves.toEqual({ appId: "a.exe", windowTitle: null });
    last().emitEvent("stop");
    await settle();
    expect(events).toEqual([{ event: "indicator", action: "stop" }]);
    expect(other).toEqual([{ event: "indicator", action: "stop" }]);

    // 事件行和响应交替到达也不串
    last().autoRespond = false;
    const pending = client.call<boolean>("screenPermissionGranted");
    await settle();
    last().emitEvent("open");
    last().respond(last().requests[1].id, false);
    await expect(pending).resolves.toBe(false);
    expect(events.map((event) => event.action)).toEqual(["stop", "open"]);

    unsubscribe();
    last().emitEvent("stop");
    await settle();
    expect(events).toHaveLength(2);
    expect(other).toHaveLength(3);
  });

  it("监听者抛错不影响其他监听者和后续响应", async () => {
    const { client, last, warnings } = setup();
    const seen: string[] = [];
    client.onEvent(() => {
      throw new Error("boom");
    });
    client.onEvent((event) => seen.push(event.action ?? ""));
    await client.call("frontmost");
    last().emitEvent("open");
    await settle();
    expect(seen).toEqual(["open"]);
    expect(warnings).toContain("原生助手事件处理失败");
    await expect(client.call("frontmost")).resolves.toBeTruthy();
  });

  it("错误响应 reject 对应请求；坏行让挂起的请求全部失败并结束助手", async () => {
    const { client, last } = setup();
    await client.call("frontmost");
    last().autoRespond = false;
    const failing = client.call("appIcon", { id: "x", path: "y" });
    await settle();
    last().fail(last().requests[1].id, "no icon");
    await expect(failing).rejects.toThrow("no icon");

    const broken = client.call("frontmost");
    await settle();
    last().stdout.write("not json\n");
    await expect(broken).rejects.toThrow("invalid response");
    expect(last().killed).toBe(true);
    expect(client.running()).toBe(false);
  });

  it("空闲 60 s（没有挂起请求）就结束助手：先关 stdin 让它自己退出；下次请求重新拉起", async () => {
    const { client, clock, helpers } = setup();
    await client.call("frontmost");
    expect(client.running()).toBe(true);

    await clock.advance(NATIVE_IDLE_RELEASE_MS - 1);
    expect(helpers[0].stdinEnded).toBe(false);
    expect(client.running()).toBe(true);

    await clock.advance(1);
    expect(helpers[0].stdinEnded).toBe(true);
    expect(helpers[0].killed).toBe(false);
    expect(client.running()).toBe(false);

    await client.call("frontmost");
    expect(helpers).toHaveLength(2);
    expect(client.running()).toBe(true);
  });

  it("每来一个请求空闲计时就从头算", async () => {
    const { client, clock, helpers } = setup();
    await client.call("frontmost");
    await clock.advance(NATIVE_IDLE_RELEASE_MS - 1_000);
    await client.call("frontmost");
    await clock.advance(NATIVE_IDLE_RELEASE_MS - 1_000);
    expect(helpers[0].stdinEnded).toBe(false);
    await clock.advance(1_000);
    expect(helpers[0].stdinEnded).toBe(true);
  });

  it("有挂起的请求时不释放；请求完成后才开始计时", async () => {
    const { client, clock, helpers } = setup();
    await client.call("listInstalledApps");
    // 换成手动回复，模拟一个很慢的请求
    helpers[0].autoRespond = false;
    const slow = client.call("listInstalledApps");
    await settle();
    await clock.advance(NATIVE_IDLE_RELEASE_MS * 3);
    expect(helpers[0].stdinEnded).toBe(false);
    expect(client.running()).toBe(true);

    helpers[0].respond(helpers[0].requests[1].id, []);
    await expect(slow).resolves.toEqual([]);
    await clock.advance(NATIVE_IDLE_RELEASE_MS - 1);
    expect(helpers[0].stdinEnded).toBe(false);
    await clock.advance(1);
    expect(helpers[0].stdinEnded).toBe(true);
  });

  it("显示录制图标期间绝不释放；隐藏后照常空闲释放", async () => {
    const { client, clock, helpers } = setup();
    await expect(client.showIndicator(ARGS)).resolves.toBe(true);
    expect(helpers[0].requests[0]).toMatchObject({ operation: "showIndicator", args: ARGS });

    await clock.advance(NATIVE_IDLE_RELEASE_MS * 30);
    // 期间还有其他请求来来去去，也不能因此开始空闲计时
    await client.call("frontmost");
    await clock.advance(NATIVE_IDLE_RELEASE_MS * 30);
    expect(helpers[0].stdinEnded).toBe(false);
    expect(client.running()).toBe(true);

    await expect(client.hideIndicator()).resolves.toBe(true);
    expect(helpers[0].operations()).toEqual(["showIndicator", "frontmost", "hideIndicator"]);
    await clock.advance(NATIVE_IDLE_RELEASE_MS);
    expect(helpers[0].stdinEnded).toBe(true);
    expect(client.running()).toBe(false);
  });

  it("没有助手进程时隐藏图标不会为此拉起一个", async () => {
    const { client, helpers } = setup();
    await expect(client.hideIndicator()).resolves.toBe(true);
    expect(helpers).toHaveLength(0);
  });

  it("显示图标期间助手崩了：退避后重新拉起并重新显示同样的图标", async () => {
    const { client, clock, helpers, warnings } = setup();
    await client.showIndicator(ARGS);
    helpers[0].crash();
    await settle();
    expect(client.running()).toBe(false);
    expect(warnings.some((message) => message.includes("意外退出"))).toBe(true);

    await clock.advance(INDICATOR_RESTART_DELAYS_MS[0] - 1);
    expect(helpers).toHaveLength(1);
    await clock.advance(1);
    expect(helpers).toHaveLength(2);
    expect(helpers[1].requests).toEqual([expect.objectContaining({ operation: "showIndicator", args: ARGS })]);

    // 马上又崩：下一次等更久
    helpers[1].crash();
    await settle();
    await clock.advance(INDICATOR_RESTART_DELAYS_MS[1] - 1);
    expect(helpers).toHaveLength(2);
    await clock.advance(1);
    expect(helpers).toHaveLength(3);
    expect(helpers[2].operations()).toEqual(["showIndicator"]);

    // 重新显示后照样不做空闲释放
    await clock.advance(NATIVE_IDLE_RELEASE_MS * 5);
    expect(helpers[2].stdinEnded).toBe(false);
  });

  it("崩溃时正挂着的请求照常失败；如果重启前已有别的请求拉起了新助手，就在它上面重新显示", async () => {
    const { client, clock, helpers } = setup();
    await client.showIndicator(ARGS);
    helpers[0].autoRespond = false;
    const capture = client.call("capture");
    await settle();
    helpers[0].crash();
    await expect(capture).rejects.toThrow("exited");

    await client.call("frontmost");
    expect(helpers).toHaveLength(2);
    await clock.advance(INDICATOR_RESTART_DELAYS_MS[0]);
    expect(helpers).toHaveLength(2);
    expect(helpers[1].operations()).toEqual(["frontmost", "showIndicator"]);
  });

  it("隐藏或 dispose 之后助手退出，不再重新显示", async () => {
    const { client, clock, helpers } = setup();
    await client.showIndicator(ARGS);
    await client.hideIndicator();
    helpers[0].crash();
    await clock.advance(INDICATOR_RESTART_DELAYS_MS[INDICATOR_RESTART_DELAYS_MS.length - 1] * 2);
    expect(helpers).toHaveLength(1);

    await client.showIndicator(ARGS);
    expect(helpers).toHaveLength(2);
    client.dispose();
    await settle();
    expect(helpers[1].stdinEnded).toBe(true);
    await clock.advance(INDICATOR_RESTART_DELAYS_MS[INDICATOR_RESTART_DELAYS_MS.length - 1] * 2);
    expect(helpers).toHaveLength(2);
  });

  it("dispose：挂起的请求立即失败；助手关了 stdin 还不退出，宽限期后强杀", async () => {
    const { client, clock, helpers } = setup();
    await client.call("frontmost");
    helpers[0].autoRespond = false;
    helpers[0].ignoreEof = true;
    const pending = client.call("capture");
    await settle();
    client.dispose();
    await expect(pending).rejects.toThrow("disposed");
    await settle();
    expect(helpers[0].stdinEnded).toBe(true);
    expect(helpers[0].killed).toBe(false);
    await clock.advance(NATIVE_EXIT_GRACE_MS);
    expect(helpers[0].killed).toBe(true);
  });

  it("dispose 时还有大响应在途（停止正赶上 capture）：继续读走丢掉，助手写完、读到 EOF 自己退出，不被强杀", async () => {
    // 管道缓冲 1 KB、响应 256 KB：不读走的话助手第一块就卡住
    const { client, clock, helpers } = setup({ stdoutHighWaterMark: 1024 });
    await client.call("frontmost");
    const helper = helpers[0];
    helper.autoRespond = false;
    const pending = client.call("capture");
    await settle();
    // 助手刚开始写这个响应（只写出第一块），引擎就停了
    const written = helper.respondBlocking(helper.requests[1].id, { bytes: "x".repeat(256 * 1024), width: 1, height: 1 });
    client.dispose();
    await expect(pending).rejects.toThrow("disposed");

    for (let round = 0; round < 500 && helper.exitCode === null; round += 1) await settle();
    expect(helper.stdinEnded).toBe(true);
    expect(helper.exitCode).toBe(0);
    expect(helper.killed).toBe(false);
    await written;
    // 正常退出后强杀计时器也撤了
    expect(clock.pending()).toBe(0);
    await clock.advance(NATIVE_EXIT_GRACE_MS);
    expect(helper.killed).toBe(false);
  });

  it("助手正常退出后不留强杀计时器", async () => {
    const { client, clock } = setup();
    await client.call("frontmost");
    client.dispose();
    await settle();
    expect(clock.pending()).toBe(0);
  });

  it("显示失败（例如助手拉不起来）时退避重试", async () => {
    const clock = new FakeClock();
    let attempts = 0;
    const helpers: FakeHelper[] = [];
    const client = createNativeClient({
      spawnHelper: () => {
        attempts += 1;
        if (attempts === 1) throw new Error("Native helper is missing.");
        const helper = new FakeHelper();
        helpers.push(helper);
        return helper as unknown as ChildProcess;
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      now: clock.now,
      warn: () => {},
    });
    await expect(client.showIndicator(ARGS)).rejects.toThrow("missing");
    await settle();
    await clock.advance(INDICATOR_RESTART_DELAYS_MS[0]);
    expect(helpers).toHaveLength(1);
    expect(helpers[0].operations()).toEqual(["showIndicator"]);
  });
});

describe("录制图标的一次性要求（开机通知、提到可见区）", () => {
  const NOTICE = { title: "ScreenMemo 正在后台录制", text: "登录后已自动开始录制。" };
  const ONE_SHOT = { ...ARGS, promote: true, notice: NOTICE };

  it("原样交给助手；助手崩了重新显示时只带文案（不重复弹通知、不重复 promote），再崩也一样", async () => {
    const { client, clock, helpers } = setup();
    await client.showIndicator(ONE_SHOT);
    expect(helpers[0].requests[0]).toMatchObject({ operation: "showIndicator", args: ONE_SHOT });

    helpers[0].crash();
    await settle();
    await clock.advance(INDICATOR_RESTART_DELAYS_MS[0]);
    expect(helpers).toHaveLength(2);
    expect(helpers[1].requests[0]).toMatchObject({ operation: "showIndicator" });
    expect(helpers[1].requests[0].args).toEqual(ARGS);

    helpers[1].crash();
    await settle();
    await clock.advance(INDICATOR_RESTART_DELAYS_MS[1]);
    expect(helpers).toHaveLength(3);
    expect(helpers[2].requests[0].args).toEqual(ARGS);
  });

  it("助手收到请求、还没回复就崩了：可能已经弹过，重新显示也只带文案", async () => {
    const { client, clock, helpers, warnings } = setup();
    await client.call("frontmost");
    helpers[0].autoRespond = false;
    const shown = client.showIndicator(ONE_SHOT);
    await settle();
    expect(helpers[0].requests[1].args).toEqual(ONE_SHOT);
    helpers[0].crash();
    await expect(shown).rejects.toThrow("exited");
    await clock.advance(INDICATOR_RESTART_DELAYS_MS[0]);
    expect(helpers).toHaveLength(2);
    expect(helpers[1].requests[0].args).toEqual(ARGS);
    // 崩溃由 exit 处理（安排重新显示），不再另报一次「显示失败」
    expect(warnings.filter((message) => message.startsWith("显示录制图标失败"))).toEqual([]);
  });

  it("助手拉不起来（根本没显示成）：重试时照样带上；显示成功后再崩就只带文案", async () => {
    const clock = new FakeClock();
    let attempts = 0;
    const helpers: FakeHelper[] = [];
    const client = createNativeClient({
      spawnHelper: () => {
        attempts += 1;
        if (attempts === 1) throw new Error("Native helper is missing.");
        const helper = new FakeHelper();
        helpers.push(helper);
        return helper as unknown as ChildProcess;
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      now: clock.now,
      warn: () => {},
    });
    await expect(client.showIndicator(ONE_SHOT)).rejects.toThrow("missing");
    await settle();
    await clock.advance(INDICATOR_RESTART_DELAYS_MS[0]);
    expect(helpers).toHaveLength(1);
    expect(helpers[0].requests[0].args).toEqual(ONE_SHOT);

    helpers[0].crash();
    await settle();
    await clock.advance(INDICATOR_RESTART_DELAYS_MS[INDICATOR_RESTART_DELAYS_MS.length - 1]);
    expect(helpers).toHaveLength(2);
    expect(helpers[1].requests[0].args).toEqual(ARGS);
  });

  it("indicatorTextOnly 只留文案字段", () => {
    expect(indicatorTextOnly(ONE_SHOT)).toEqual(ARGS);
    expect(indicatorTextOnly({ ...ARGS, openLabel: null, notice: null })).toEqual({ ...ARGS, openLabel: null });
  });
});

describe("frontmost：前台是原生助手自己（录制图标的菜单）时记成 ScreenMemo", () => {
  it("助手的 appId 换成 ScreenMemo 自己的，标题和 pid 不变；其他应用原样", () => {
    expect(normalizeFrontmost({ appId: "screenmemo-native.exe", windowTitle: null, pid: 7 }, "win32")).toEqual({
      appId: "screenmemodesktop.exe",
      windowTitle: null,
      pid: 7,
    });
    expect(normalizeFrontmost({ appId: "ScreenMemo-Native.EXE", windowTitle: "x" }, "win32").appId).toBe("screenmemodesktop.exe");
    expect(normalizeFrontmost({ appId: "screenmemo-native", windowTitle: null }, "darwin").appId).toBe("com.fqyw.screenmemo.desktop");
    const other = { appId: "notepad.exe", windowTitle: "a.txt", pid: 9 };
    expect(normalizeFrontmost(other, "win32")).toBe(other);
    const none = { appId: null, windowTitle: null };
    expect(normalizeFrontmost(none, "win32")).toBe(none);
  });

  it("换成的 appId 在引擎的内置排除名单里：菜单不会被截成帧", () => {
    const dir = mkdtempSync(join(tmpdir(), "sm-native-rules-"));
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rules = new CaptureRules(dir);
      for (const platform of ["win32", "darwin"] as const) {
        expect(rules.isExcluded(screenMemoAppId(platform))).toBe(true);
        expect(rules.isExcluded(normalizeFrontmost({ appId: "screenmemo-native.exe", windowTitle: null }, platform).appId)).toBe(true);
      }
    } finally {
      info.mockRestore();
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const ABSENT_RAW = join(tmpdir(), "sm-native-raw-absent", "frame.raw");

describe("capture：raw 模式和 PNG 模式", () => {
  /** 假助手：capture 请求交给 handle 决定回什么 */
  function helperFor(handle: (args: Record<string, unknown>) => Record<string, unknown> | Error) {
    const requests: Array<Record<string, unknown>> = [];
    const client = createNativeClient({
      spawnHelper: () => {
        const helper = new FakeHelper();
        helper.autoRespond = false;
        createInterface({ input: helper.stdin }).on("line", (line) => {
          const request = JSON.parse(line) as Request;
          requests.push(request.args);
          const result = handle(request.args);
          if (result instanceof Error) helper.fail(request.id, result.message);
          else helper.respond(request.id, result);
        });
        return helper as unknown as ChildProcess;
      },
      warn: () => {},
    });
    return { client, requests };
  }

  const PNG = Buffer.from("fake png bytes");

  it("不带 rawPath：照旧发 capture（不带 raw），回的 PNG base64 解成 Buffer", async () => {
    const { client, requests } = helperFor(() => ({ bytes: PNG.toString("base64"), width: 2, height: 1 }));
    try {
      expect(await captureWith(client)).toEqual({ bytes: PNG, width: 2, height: 1 });
      expect(requests).toEqual([{}]);
    } finally { client.dispose(); }
  });

  it("带 rawPath：请求带 raw.path，助手写文件、回 format 等，读回像素和 ppm", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sm-native-raw-"));
    const rawPath = join(dir, "frame.raw");
    const pixels = Buffer.from([1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]);
    const { client, requests } = helperFor((args) => {
      const raw = args.raw as { path: string };
      writeFileSync(raw.path, pixels);
      return { format: "rgba", path: raw.path, width: 2, height: 2, stride: 8, ppmX: 4724, ppmY: 4724 };
    });
    try {
      const result = await captureWith(client, { rawPath }) as RawCapture;
      expect(requests).toEqual([{ raw: { path: rawPath } }]);
      expect(result).toEqual({ pixels, width: 2, height: 2, channels: 4, format: "rgba", ppm: { x: 4724, y: 4724 } });
      // 读完立即删掉：文件不留着被延迟写回到磁盘，也不把像素留在数据目录里
      expect(existsSync(rawPath)).toBe(false);
      // 只给测试用的 alsoPng 原样带上
      await captureWith(client, { rawPath, alsoPng: true });
      expect(requests[1]).toEqual({ raw: { path: rawPath, alsoPng: true } });
    } finally {
      client.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("旧助手不认 raw（照样回 PNG、没有 format）：自动退回 PNG 结果，不读文件", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sm-native-raw-"));
    const { client } = helperFor(() => ({ bytes: PNG.toString("base64"), width: 2, height: 1 }));
    try {
      expect(await captureWith(client, { rawPath: join(dir, "missing.raw") })).toEqual({ bytes: PNG, width: 2, height: 1 });
    } finally {
      client.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("助手拒绝路径时的错误原样抛出；rawPath 不是绝对路径时不发请求", async () => {
    const { client, requests } = helperFor(() => new Error("Invalid raw capture path (not an absolute local path)."));
    try {
      await expect(captureWith(client, { rawPath: join(tmpdir(), "x.raw") })).rejects.toThrow(/raw capture path/);
      await expect(captureWith(client, { rawPath: "relative/frame.raw" })).rejects.toThrow(/must be absolute/);
      expect(requests).toHaveLength(1);
    } finally { client.dispose(); }
  });

  it("raw 响应校验：尺寸不对、文件大小不对、路径不是我们给的、读不到都报 raw capture 错误", () => {
    const path = ABSENT_RAW; // 不存在的路径：readRawCapture 读完会去删它
    const read = (length: number) => () => Buffer.alloc(length);
    expect(() => readRawCapture({ format: "rgba", path, width: 0, height: 2 }, path, read(0))).toThrow(/invalid raw capture/);
    expect(() => readRawCapture({ format: "rgba", path, width: 2, height: 2, stride: 4 }, path, read(16))).toThrow(/invalid raw capture/);
    expect(() => readRawCapture({ format: "rgba", path, width: 2, height: 2 }, path, read(15))).toThrow(/raw capture of an unexpected size/);
    expect(() => readRawCapture({ format: "rgba", path, width: 2, height: 2 }, path, read(17))).toThrow(/raw capture of an unexpected size/);
    expect(() => readRawCapture({ format: "rgba", path: "C:/other.raw", width: 2, height: 2 }, path, read(16))).toThrow(/unexpected path/);
    expect(() => readRawCapture({ format: "rgba", path, width: 2, height: 2 }, path, () => { throw new Error("ENOENT"); }))
      .toThrow(/Unable to read the raw capture: ENOENT/);
    // 不认识的 format（不是 raw 响应）：交给 PNG 分支；PNG 分支也没有 bytes 就报错
    expect(readRawCapture({ format: "argb", path, width: 2, height: 2 }, path, read(16))).toBeUndefined();
    expect(() => captureResult({ width: 2, height: 2 }, path, read(16))).toThrow(/invalid capture/);
    expect(() => readRawCapture({ format: "rgba", path, width: 2, height: 2, iccp: "bm90IHpsaWI=" }, path, read(16)))
      .toThrow(/invalid raw capture \(bad ICC profile\)/);
  });

  it("读完就删 raw 文件：成功、大小不对、路径不对、读不到、ICC 坏了都删；不是 raw 响应（旧助手回 PNG）时不碰", () => {
    const path = ABSENT_RAW; // 不存在的路径：readRawCapture 读完会去删它
    const read = (length: number) => () => Buffer.alloc(length);
    const removed: string[] = [];
    const remove = (target: string) => { removed.push(target); };
    readRawCapture({ format: "rgba", path, width: 2, height: 2 }, path, read(16), remove);
    expect(removed).toEqual([path]);
    for (const [response, reader] of [
      [{ format: "rgba", path, width: 2, height: 2 }, read(15)],
      [{ format: "rgba", path, width: 0, height: 2 }, read(0)],
      [{ format: "rgba", path: "C:/other.raw", width: 2, height: 2 }, read(16)],
      [{ format: "rgba", path, width: 2, height: 2 }, () => { throw new Error("EBUSY"); }],
      [{ format: "rgba", path, width: 2, height: 2, iccp: "bm90IHpsaWI=" }, read(16)],
    ] as const) {
      removed.length = 0;
      expect(() => readRawCapture(response, path, reader, remove)).toThrow(/raw capture/);
      expect(removed).toEqual([path]);
    }
    removed.length = 0;
    expect(readRawCapture({ bytes: "", width: 2, height: 2 }, path, read(16), remove)).toBeUndefined();
    expect(removed).toEqual([]);
    releaseRawBuffer();
  });

  it("removeRawFile 删掉文件；文件不存在时不报错", () => {
    const dir = mkdtempSync(join(tmpdir(), "sm-native-raw-"));
    const path = join(dir, "frame.raw");
    try {
      writeFileSync(path, Buffer.alloc(8));
      removeRawFile(path);
      expect(existsSync(path)).toBe(false);
      expect(() => removeRawFile(path)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stride 带填充时挤掉每行的填充；最后一行可以不带填充；ppm 缺一个就不给；iccp 解压成 ICC；bgra 原样交给引擎", () => {
    const path = ABSENT_RAW; // 不存在的路径：readRawCapture 读完会去删它
    const stride = 12; // 宽 2 像素 = 8 字节 + 4 字节填充
    const full = Buffer.from([1, 1, 1, 1, 2, 2, 2, 2, 0, 0, 0, 0, 3, 3, 3, 3, 4, 4, 4, 4, 0, 0, 0, 0]);
    const expected = Buffer.from([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4]);
    const icc = Buffer.from("icc profile");
    const iccp = deflateSync(icc).toString("base64");
    const result = readRawCapture({ format: "bgra", path, width: 2, height: 2, stride, ppmX: 10, iccp }, path,
      () => Buffer.from(full))!;
    expect(result).toEqual({ pixels: expected, width: 2, height: 2, channels: 4, format: "bgra", icc });
    expect(readRawCapture({ format: "rgba", path, width: 2, height: 2, stride }, path, () => Buffer.from(full.subarray(0, 20)))!.pixels)
      .toEqual(expected);
  });

  it("读文件复用上一帧的缓冲（大小相同时），大小变了换一块；释放后重新分配", () => {
    const dir = mkdtempSync(join(tmpdir(), "sm-native-raw-"));
    const path = join(dir, "frame.raw");
    // 比 Node 的小块池（4 KB）大：每块缓冲有自己的 ArrayBuffer，才能按 .buffer 判断是不是同一块
    const response = (width: number) => ({ format: "rgba", path, width, height: 2 });
    try {
      writeFileSync(path, Buffer.alloc(8000, 1));
      const first = readRawCapture(response(1000), path)!.pixels;
      writeFileSync(path, Buffer.alloc(8000, 2));
      const second = readRawCapture(response(1000), path)!.pixels;
      expect(second.buffer).toBe(first.buffer);
      expect(second.every((value) => value === 2)).toBe(true);
      writeFileSync(path, Buffer.alloc(12000, 3));
      const third = readRawCapture(response(1500), path)!.pixels;
      expect(third.buffer).not.toBe(first.buffer);
      expect(third.length).toBe(12000);
      expect(third.every((value) => value === 3)).toBe(true);
      releaseRawBuffer();
      writeFileSync(path, Buffer.alloc(12000, 4));
      expect(readRawCapture(response(1500), path)!.pixels.buffer).not.toBe(third.buffer);
    } finally {
      releaseRawBuffer();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

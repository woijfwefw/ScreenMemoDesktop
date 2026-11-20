import type { ForkOptions } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../shared/db.js";
import { ENGINE_NODE_FLAGS } from "../engine-spawn.js";
import type { OcrResult } from "./ocr.js";
import {
  BETWEEN_FRAMES_MS, ERROR_RETRY_MS, IDLE_POLL_MS, LOGIN_OCR_DELAY_MS, MAX_OCR_FAILURES, OCR_BACKLOG_POLL_MS, OCR_CHILD_FLAG,
  OCR_FAILED, OCR_IDLE_EXIT_MS, OCR_RESTART_BACKOFF_MS, OCR_STOP_TIMEOUT_MS, OOM_CRASH_GRACE, OUT_OF_MEMORY_BACKOFF_MS,
  OcrQueue, OcrSupervisor, Waker, attachWake, crashLooksLikeOutOfMemory, isOutOfMemory, ocrForkOptions, ocrStartDelayMs, runOcrLoop,
  scheduleOcrStart,
  type OcrChildHandle, type OcrChildMessage, type OcrLoopEnd, type OcrParentMessage, type OcrSupervisorOptions,
} from "./ocr-worker.js";

// ocr.js 只取类型和 tuneSharp；不加载 onnxruntime / sharp
vi.mock("../shared/runtime.js", () => ({ nativeModule: () => ({ cache: () => {}, concurrency: () => {} }) }));

const ENGINE = "ppocr-v6-small";
let directory: string;
let db: DatabaseSync;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "sm-ocr-worker-"));
  db = openDatabase(join(directory, "screenmemo.db"));
  db.exec("INSERT INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

function frame(id: number, capturedAt: number, engine: string | null, failures = 0): void {
  db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, ocr_engine, ocr_failures)
    VALUES (?, 'd1', ?, ?, ?, ?, ?)`).run(id, capturedAt, `screenshots/${id}.webp`, `h${id}`, engine, failures);
}

function row(id: number): { ocr_engine: string | null; ocr_failures: number; ocr_text: string | null } {
  return db.prepare("SELECT ocr_engine, ocr_failures, ocr_text FROM screenshots WHERE id = ?").get(id) as never;
}

function plan(sql: string, ...params: string[]): string[] {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((step) => String(step.detail));
}

const text = (value: string): OcrResult => ({ text: value, regions: value ? "[[0,0,1,1,\"x\"]]" : "", engine: ENGINE });

describe("取下一帧", () => {
  /** 每条取帧语句都只在 idx_screenshots_ocr_pick 上 SEARCH：不扫表、不用临时 B 树排序 */
  function expectIndexedPlans(): void {
    const steps = {
      fresh: plan(OcrQueue.PICK_NEW_SQL),
      first: plan(OcrQueue.FIRST_ENGINE_SQL),
      next: plan(OcrQueue.NEXT_ENGINE_SQL, ENGINE),
      pick: plan(OcrQueue.PICK_ENGINE_SQL, "ppocr-v6-medium"),
    };
    expect(steps.fresh).toEqual([expect.stringMatching(/^SEARCH screenshots USING (COVERING )?INDEX idx_screenshots_ocr_pick \(ocr_engine=\?\)$/)]);
    expect(steps.pick).toEqual([expect.stringMatching(/^SEARCH screenshots USING (COVERING )?INDEX idx_screenshots_ocr_pick \(ocr_engine=\?\)$/)]);
    // 跳到下一个引擎名只读索引（覆盖索引），不回表
    expect(steps.first).toEqual([expect.stringMatching(/^SEARCH screenshots USING COVERING INDEX idx_screenshots_ocr_pick \(ocr_engine>\?\)$/)]);
    expect(steps.next).toEqual([expect.stringMatching(/^SEARCH screenshots USING COVERING INDEX idx_screenshots_ocr_pick \(ocr_engine>\?\)$/)]);
    for (const detail of Object.values(steps).flat()) {
      expect(detail).not.toMatch(/SCAN|TEMP B-TREE/);
    }
  }

  it("每条查询都只走 idx_screenshots_ocr_pick，连排序都不用", () => {
    for (let id = 1; id <= 50; id++) frame(id, id * 1000, id % 5 === 0 ? null : ENGINE);
    expectIndexedPlans();
  });

  it("换了模型档位、几千帧全是旧模型识别的：查询计划不变，每次取帧不随帧数变慢", () => {
    const insert = db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, ocr_engine)
      VALUES (?, 'd1', ?, ?, ?, ?)`);
    const old = ["ppocr-v6-medium", "ppocr-v5-small", "vision"];
    db.exec("BEGIN");
    for (let id = 1; id <= 6000; id++) insert.run(id, id * 1000, `screenshots/${id}.webp`, `h${id}`, id % 97 === 0 ? OCR_FAILED : old[id % old.length]);
    db.exec("COMMIT");
    db.exec("ANALYZE");
    expectIndexedPlans();
    const queue = new OcrQueue(db, ENGINE);
    expect(queue.otherEngines()).toEqual(["ppocr-v5-small", "ppocr-v6-medium", "vision"]);
    expect(queue.next()?.id).toBe(6000);
    // 逐个引擎探只是 O(k log N)：几千帧时一次取帧远不到 1 ms（UNION 三段再排序的写法要把这几千帧全部回表、排序）
    const started = performance.now();
    for (let round = 0; round < 200; round++) queue.next();
    expect((performance.now() - started) / 200).toBeLessThan(2);
    // 识别完一帧后取到的是下一新的
    queue.complete(6000, text("x"));
    expect(queue.next()?.id).toBe(5999);
  });

  it("和原来那一条 OR 查询取到的一样：最新的、没识别过或别的模型识别过的，跳过当前模型和 failed", () => {
    const original = db.prepare("SELECT id FROM screenshots WHERE ocr_engine IS NULL OR (ocr_engine != ? AND ocr_engine != 'failed') ORDER BY captured_at DESC LIMIT 1");
    const queue = new OcrQueue(db, ENGINE);
    const same = () => expect(queue.next()?.id).toBe((original.get(ENGINE) as { id: number } | undefined)?.id);
    same();
    expect(queue.next()).toBeUndefined();
    frame(1, 1000, ENGINE);
    frame(2, 2000, OCR_FAILED);
    same();
    frame(3, 3000, null);
    same();
    expect(queue.next()?.id).toBe(3);
    frame(4, 4000, "vision");
    same();
    expect(queue.next()?.id).toBe(4);
    frame(5, 5000, "ppocr-v6-medium");
    frame(6, 6000, "a-older-engine");
    same();
    expect(queue.next()?.id).toBe(6);
    frame(7, 7000, null);
    same();
    expect(queue.next()).toMatchObject({ id: 7, file_path: "screenshots/7.webp" });
    // 当前模型名排在 failed 前面时，三段范围也一样排除这两个值
    const early = new OcrQueue(db, "aaa-engine");
    db.exec("UPDATE screenshots SET ocr_engine = 'aaa-engine' WHERE id IN (3, 7)");
    expect(early.next()?.id).toBe(6);
    db.exec("UPDATE screenshots SET ocr_engine = 'aaa-engine' WHERE id IN (4, 5, 6)");
    expect(early.next()?.id).toBe(1);
    db.exec("UPDATE screenshots SET ocr_engine = 'aaa-engine' WHERE id = 1");
    expect(early.next()).toBeUndefined();
  });

  it("随机数据上和原来那一条 OR 查询逐次一致", () => {
    const original = db.prepare("SELECT id FROM screenshots WHERE ocr_engine IS NULL OR (ocr_engine != ? AND ocr_engine != 'failed') ORDER BY captured_at DESC, id DESC LIMIT 1");
    const engines = [null, ENGINE, OCR_FAILED, "vision", "ppocr-v6-medium", "a", "zzz", ""];
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    // captured_at 各不相同（同一时刻两帧时两种写法取哪一帧都行）
    for (let id = 1; id <= 300; id++) frame(id, Math.floor(random() * 1e9) * 1000 + id, engines[Math.floor(random() * engines.length)]);
    const queue = new OcrQueue(db, ENGINE);
    for (let round = 0; round < 400; round++) {
      const expected = (original.get(ENGINE) as { id: number } | undefined)?.id;
      const picked = queue.next();
      expect(picked?.id).toBe(expected);
      if (!picked) break;
      queue.complete(picked.id, text(round % 3 === 0 ? "" : "t"));
    }
    expect(queue.next()).toBeUndefined();
  });
});

describe("识别失败", () => {
  it("内存吃紧时各处分配失败的消息都认成系统内存不足", () => {
    // onnxruntime
    expect(isOutOfMemory(new Error("Non-zero status code returned while running Softmax node. Name:'Softmax.2' Status Message: bad allocation"))).toBe(true);
    expect(isOutOfMemory(new Error("std::bad_alloc"))).toBe(true);
    expect(isOutOfMemory("bad_alloc")).toBe(true);
    expect(isOutOfMemory(new Error("[ONNXRuntimeError] : 6 : RUNTIME_EXCEPTION : Failed to allocate memory for requested buffer of size 26214400"))).toBe(true);
    // V8 分配检测输入的 Float32Array
    expect(isOutOfMemory(new RangeError("Array buffer allocation failed"))).toBe(true);
    // sharp / libvips 解码
    expect(isOutOfMemory(new Error("vips_tracked_malloc: out of memory --- size == 24MB"))).toBe(true);
    expect(isOutOfMemory(new Error("pngload_buffer: out of memory"))).toBe(true);
    // 系统错误
    expect(isOutOfMemory(new Error("Not enough memory resources are available to process this command."))).toBe(true);
    expect(isOutOfMemory(Object.assign(new Error("spawn failed"), { code: "ENOMEM" }))).toBe(true);
    // 别的错误
    expect(isOutOfMemory(new Error("Input file is missing"))).toBe(false);
    expect(isOutOfMemory(new Error("Input file contains unsupported image format"))).toBe(false);
    expect(isOutOfMemory(Object.assign(new Error("resource busy or locked"), { code: "EBUSY" }))).toBe(false);
  });

  it("V8 / sharp 报的内存不足也不标失败", () => {
    frame(1, 1000, null);
    const queue = new OcrQueue(db, ENGINE);
    for (const error of [new RangeError("Array buffer allocation failed"), new Error("VipsImage: out of memory"), new Error("bad allocation"), new Error("Failed to allocate memory")]) {
      expect(queue.fail(1, error)).toMatchObject({ transient: true, gaveUp: false });
    }
    expect(row(1)).toMatchObject({ ocr_engine: null, ocr_failures: 0 });
    expect(queue.next()?.id).toBe(1);
  });

  it("bad_alloc 不标失败、也不计次数：ocr_engine 保持 NULL，多少次都一样", () => {
    frame(1, 1000, null);
    const queue = new OcrQueue(db, ENGINE);
    for (let attempt = 1; attempt <= MAX_OCR_FAILURES + 2; attempt++) {
      expect(queue.fail(1, new Error("bad allocation"))).toEqual({ transient: true, failures: 0, gaveUp: false });
      expect(row(1)).toMatchObject({ ocr_engine: null, ocr_failures: 0 });
    }
    expect(queue.next()?.id).toBe(1);
  });

  it("子进程识别中途怎样退出算「像是内存不足」", () => {
    // Windows：node 的 V8 致命错误（Fatal OOM）、C 运行库 abort()、STATUS_NO_MEMORY（有符号、无符号两种写法）
    expect(crashLooksLikeOutOfMemory(134, null)).toBe(true);
    expect(crashLooksLikeOutOfMemory(3, null)).toBe(true);
    expect(crashLooksLikeOutOfMemory(0xC0000017, null)).toBe(true);
    expect(crashLooksLikeOutOfMemory(0xC0000017 | 0, null)).toBe(true);
    // macOS / Linux：abort、系统内存吃紧时直接杀（jetsam）
    expect(crashLooksLikeOutOfMemory(null, "SIGABRT")).toBe(true);
    expect(crashLooksLikeOutOfMemory(null, "SIGKILL")).toBe(true);
    // 别的崩溃
    expect(crashLooksLikeOutOfMemory(1, null)).toBe(false);
    expect(crashLooksLikeOutOfMemory(7, null)).toBe(false);
    expect(crashLooksLikeOutOfMemory(0xC0000005, null)).toBe(false);
    expect(crashLooksLikeOutOfMemory(null, "SIGSEGV")).toBe(false);
    expect(crashLooksLikeOutOfMemory(null, null)).toBe(false);
  });

  it("内存吃紧了很久（每次退避重试都 bad_alloc）之后再遇到一两次别的错误：不会因此标 failed", () => {
    frame(1, 1000, null);
    const queue = new OcrQueue(db, ENGINE);
    for (let attempt = 0; attempt < 40; attempt++) queue.fail(1, new Error("bad allocation"));
    expect(queue.fail(1, new Error("EBUSY"))).toEqual({ transient: false, failures: 1, gaveUp: false });
    expect(queue.fail(1, new Error("EBUSY"))).toEqual({ transient: false, failures: 2, gaveUp: false });
    expect(row(1)).toMatchObject({ ocr_engine: null, ocr_failures: 2 });
    expect(queue.next()?.id).toBe(1);
  });

  it("别的错误累计 3 次才标 failed；bad_alloc 不算在内", () => {
    frame(1, 1000, null);
    frame(2, 2000, "vision");
    const queue = new OcrQueue(db, ENGINE);
    expect(queue.fail(1, new Error("unsupported image format"))).toEqual({ transient: false, failures: 1, gaveUp: false });
    expect(row(1).ocr_engine).toBeNull();
    expect(queue.fail(1, new Error("unsupported image format"))).toEqual({ transient: false, failures: 2, gaveUp: false });
    expect(row(1).ocr_engine).toBeNull();
    expect(queue.fail(1, new Error("unsupported image format"))).toEqual({ transient: false, failures: 3, gaveUp: true });
    expect(row(1)).toMatchObject({ ocr_engine: OCR_FAILED, ocr_failures: 3 });
    // 别的模型识别过的帧：没到 3 次前引擎名不动（照样会被重新取到）；中间的 bad_alloc 不算
    queue.fail(2, new Error("bad allocation"));
    queue.fail(2, new Error("EBUSY"));
    queue.fail(2, new Error("bad allocation"));
    queue.fail(2, new Error("EBUSY"));
    expect(row(2)).toMatchObject({ ocr_engine: "vision", ocr_failures: 2 });
    expect(queue.next()?.id).toBe(2);
    expect(queue.fail(2, new Error("EBUSY")).gaveUp).toBe(true);
    expect(queue.next()).toBeUndefined();
    // 帧已经删了
    expect(queue.fail(99, new Error("ENOENT"))).toEqual({ transient: false, failures: 0, gaveUp: false });
  });
});

describe("识别循环", () => {
  it("存帧后叫醒：空闲等待不用等满 30 秒就去取新帧", async () => {
    vi.useFakeTimers();
    const queue = new OcrQueue(db, ENGINE);
    const waker = new Waker();
    const recognized: string[] = [];
    let stop = false;
    const loop = runOcrLoop({
      queue, waker, dataDir: directory,
      recognize: async (path) => { recognized.push(path); return text("hello"); },
      sleep: async () => {},
      stopped: () => stop,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(recognized).toEqual([]);
    // 主线程存了一帧、发 wake
    frame(1, 1000, null);
    waker.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(recognized).toEqual([join(directory, "screenshots/1.webp")]);
    expect(row(1)).toMatchObject({ ocr_engine: ENGINE, ocr_text: "hello" });
    // 没人叫醒时只靠兜底轮询
    frame(2, 2000, null);
    await vi.advanceTimersByTimeAsync(IDLE_POLL_MS - 10);
    expect(recognized).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(recognized).toHaveLength(2);
    stop = true;
    waker.wake();
    await vi.advanceTimersByTimeAsync(0);
    await loop;
  });

  it("子进程这边 attachWake：主进程发来的 wake 叫醒 waker，别的消息不叫醒；解除后不再挂监听", async () => {
    const emitter = new EventEmitter();
    const waker = new Waker();
    waker.arm();
    const detach = attachWake(emitter, waker);
    expect(emitter.listenerCount("message")).toBe(1);
    let woke = false;
    const waiting = waker.wait(IDLE_POLL_MS).then(() => { woke = true; });
    emitter.emit("message", { type: "stop" });
    emitter.emit("message", null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(woke).toBe(false);
    emitter.emit("message", { type: "wake" } satisfies OcrParentMessage);
    await waiting;
    expect(woke).toBe(true);
    detach();
    expect(emitter.listenerCount("message")).toBe(0);
    expect(() => attachWake(undefined, waker)()).not.toThrow();
  });

  it("空闲 idleExitMs 后返回 idle；期间叫醒、取到帧都会把空闲计时清零", async () => {
    vi.useFakeTimers();
    const queue = new OcrQueue(db, ENGINE);
    const waker = new Waker();
    const events: string[] = [];
    let ended: OcrLoopEnd | undefined;
    const idleExitMs = 5_000;
    void runOcrLoop({
      queue, waker, dataDir: directory, idleExitMs,
      recognize: async () => text("x"),
      sleep: async () => {},
      onFrameStart: (id) => events.push(`start ${id}`),
      onFrameEnd: (id) => events.push(`end ${id}`),
    }).then((end) => { ended = end; });
    await vi.advanceTimersByTimeAsync(3_000);
    // 只是叫醒、没有新帧：空闲照算
    waker.wake();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ended).toBeUndefined();
    // 第 4 秒来了一帧：识别完后从头算 5 秒
    frame(1, 1000, null);
    waker.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["start 1", "end 1"]);
    await vi.advanceTimersByTimeAsync(idleExitMs - 10);
    expect(ended).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10);
    expect(ended).toEqual({ reason: "idle" });
    // 默认的空闲退出是 2 分钟，长于兜底轮询（空闲时还会再查几次库）
    expect(OCR_IDLE_EXIT_MS).toBe(120_000);
    expect(OCR_IDLE_EXIT_MS).toBeGreaterThan(IDLE_POLL_MS);
  });

  it("识别失败也会先写库再报 onFrameEnd；stopped 结束时返回 stopped", async () => {
    frame(1, 1000, null);
    const queue = new OcrQueue(db, ENGINE);
    const events: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const end = await runOcrLoop({
        queue, waker: new Waker(), dataDir: directory,
        recognize: async () => { throw new Error("broken"); },
        sleep: async () => {},
        onFrameStart: (id) => events.push(`start ${id} failures=${row(id).ocr_failures}`),
        onFrameEnd: (id) => events.push(`end ${id} failures=${row(id).ocr_failures}`),
        stopped: () => events.length >= 2,
      });
      expect(end).toEqual({ reason: "stopped" });
    } finally { warn.mockRestore(); }
    expect(events).toEqual(["start 1 failures=0", "end 1 failures=1"]);
  });

  it("取帧之后、开始等待之前到的叫醒不会丢", async () => {
    const waker = new Waker();
    waker.arm();
    waker.wake();
    await waker.wait(IDLE_POLL_MS);
    waker.arm();
    vi.useFakeTimers();
    let done = false;
    void waker.wait(IDLE_POLL_MS).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(IDLE_POLL_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it("内存不足：不原地等，返回 1–2 分钟的退避（帧仍待识别）；别的错误 5 秒后重试、第 3 次标 failed 后接着做下一帧；没文字的帧只记引擎", async () => {
    frame(1, 1000, null);
    frame(2, 2000, null);
    frame(3, 3000, null);
    const queue = new OcrQueue(db, ENGINE);
    const sleeps: number[] = [];
    const calls: number[] = [];
    const ends: string[] = [];
    const outcomes = new Map<number, Array<Error | OcrResult>>([
      [3, [new Error("bad allocation"), text("three")]],
      [2, [new Error("broken"), new Error("broken"), new Error("broken")]],
      [1, [text("")]],
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const options = {
      queue, waker: new Waker(), dataDir: directory,
      recognize: async (path: string) => {
        const id = Number(/(\d+)\.webp$/.exec(path)![1]);
        calls.push(id);
        const next = outcomes.get(id)!.shift()!;
        if (next instanceof Error) throw next;
        return next;
      },
      sleep: async (ms: number) => { sleeps.push(ms); },
      random: () => 0.5,
      onFrameEnd: (id: number) => ends.push(`end ${id}`),
      stopped: () => calls.length >= 6 && queue.next() === undefined,
    };
    let first: OcrLoopEnd;
    try {
      first = await runOcrLoop(options);
      // 内存不足：这帧还是待识别，不计次数（不会因此标失败）；结果先写库、报 onFrameEnd，再返回
      expect(calls).toEqual([3]);
      expect(sleeps).toEqual([]);
      expect(ends).toEqual(["end 3"]);
      expect(row(3)).toMatchObject({ ocr_engine: null, ocr_failures: 0 });
      // （OCR 子进程这时退出；主进程到点再拉起一个新的，接着做）
      await runOcrLoop(options);
    } finally {
      warn.mockRestore();
    }
    const backoff = OUT_OF_MEMORY_BACKOFF_MS.min + (OUT_OF_MEMORY_BACKOFF_MS.max - OUT_OF_MEMORY_BACKOFF_MS.min) / 2;
    expect(first).toEqual({ reason: "out-of-memory", backoffMs: backoff });
    expect(backoff).toBeGreaterThanOrEqual(60_000);
    expect(backoff).toBeLessThanOrEqual(120_000);
    expect(calls).toEqual([3, 3, 2, 2, 2, 1]);
    expect(sleeps).toEqual([BETWEEN_FRAMES_MS, ERROR_RETRY_MS, ERROR_RETRY_MS, BETWEEN_FRAMES_MS, BETWEEN_FRAMES_MS]);
    expect(row(3)).toMatchObject({ ocr_engine: ENGINE, ocr_text: "three", ocr_failures: 0 });
    expect(row(2)).toMatchObject({ ocr_engine: OCR_FAILED, ocr_failures: 3 });
    expect(row(1)).toMatchObject({ ocr_engine: ENGINE, ocr_text: null, ocr_failures: 0 });
  });
});

describe("由登录拉起时推迟 OCR", () => {
  it("SCREENMEMO_LAUNCH=login 推迟 90 秒，别的情况不推迟", () => {
    expect(ocrStartDelayMs({ SCREENMEMO_LAUNCH: "login" })).toBe(90_000);
    expect(LOGIN_OCR_DELAY_MS).toBe(90_000);
    expect(ocrStartDelayMs({ SCREENMEMO_LAUNCH: "app" })).toBe(0);
    expect(ocrStartDelayMs({})).toBe(0);
  });

  it("登录：记一行日志，90 秒后才起；期间 deferred；停了就不起", () => {
    vi.useFakeTimers();
    const start = vi.fn();
    const log = vi.fn();
    const schedule = scheduleOcrStart(start, { env: { SCREENMEMO_LAUNCH: "login" }, log });
    expect(log).toHaveBeenCalledWith("由登录启动，OCR 推迟 90 秒");
    expect(start).not.toHaveBeenCalled();
    expect(schedule.deferred()).toBe(true);
    vi.advanceTimersByTime(LOGIN_OCR_DELAY_MS - 1);
    expect(start).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(schedule.deferred()).toBe(false);

    const cancelled = vi.fn();
    scheduleOcrStart(cancelled, { env: { SCREENMEMO_LAUNCH: "login" }, log }).cancel();
    vi.advanceTimersByTime(LOGIN_OCR_DELAY_MS * 2);
    expect(cancelled).not.toHaveBeenCalled();
  });

  it("用户打开应用拉起的：马上起，不记日志", () => {
    const start = vi.fn();
    const log = vi.fn();
    const schedule = scheduleOcrStart(start, { env: { SCREENMEMO_LAUNCH: "app" }, log });
    expect(start).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
    expect(schedule.deferred()).toBe(false);
  });
});

/** 假的 OCR 子进程：记下收到的消息；测试里手动让它发消息、退出 */
class FakeChild extends EventEmitter {
  static nextPid = 1000;
  pid: number | undefined = FakeChild.nextPid++;
  connected = true;
  received: OcrParentMessage[] = [];
  killed = false;
  constructor(readonly args: string[]) { super(); }
  send(message: OcrParentMessage, callback?: (error: Error | null) => void): boolean {
    this.received.push(message);
    callback?.(null);
    return true;
  }
  kill(): boolean { this.killed = true; this.exit(null, "SIGTERM"); return true; }
  say(message: OcrChildMessage): void { this.emit("message", message); }
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (!this.connected) return;
    this.connected = false;
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
}

interface Harness {
  supervisor: OcrSupervisor;
  children: FakeChild[];
  pending: { value: boolean };
  ready: Array<[boolean, string | undefined]>;
  crashed: number[];
  /** 每次 frameCrashed 带来的错误（和 crashed 一一对应） */
  crashErrors: Error[];
  alive(): FakeChild[];
}

function harness(extra: Partial<OcrSupervisorOptions> = {}): Harness {
  const children: FakeChild[] = [];
  const pending = { value: true };
  const ready: Harness["ready"] = [];
  const crashed: number[] = [];
  const crashErrors: Error[] = [];
  const supervisor = new OcrSupervisor({
    childPath: "ocr-child.js",
    config: { dataDir: directory, tier: "best", idleExitMs: OCR_IDLE_EXIT_MS },
    hasPending: () => pending.value,
    frameCrashed: (id, error) => { crashed.push(id); crashErrors.push(error); },
    onReady: (value, engine) => ready.push([value, engine]),
    fork: (_path, args) => {
      // 同一时刻最多一个子进程
      expect(children.filter((child) => child.connected)).toHaveLength(0);
      const child = new FakeChild(args);
      children.push(child);
      return child as unknown as OcrChildHandle;
    },
    log: { info: () => {}, warn: () => {} },
    ...extra,
  });
  return { supervisor, children, pending, ready, crashed, crashErrors, alive: () => children.filter((child) => child.connected) };
}

/** Windows 的访问违例（STATUS_ACCESS_VIOLATION）：原生代码真崩了，和内存不足无关 */
const ACCESS_VIOLATION = 0xC0000005;

describe("OCR 子进程的管理（假子进程、假时钟）", () => {
  it("没有待识别的帧就不拉起；存帧后有了才拉起，参数里带配置", () => {
    vi.useFakeTimers();
    const h = harness();
    h.pending.value = false;
    h.supervisor.start();
    h.supervisor.frameSaved();
    expect(h.children).toHaveLength(0);
    h.pending.value = true;
    h.supervisor.frameSaved();
    expect(h.children).toHaveLength(1);
    expect(h.children[0].args[0]).toBe(OCR_CHILD_FLAG);
    expect(JSON.parse(h.children[0].args[1])).toEqual({ dataDir: directory, tier: "best", idleExitMs: OCR_IDLE_EXIT_MS });
    // 子进程活着：存帧只发 wake，不再拉起
    h.supervisor.frameSaved();
    h.supervisor.frameSaved();
    expect(h.children).toHaveLength(1);
    expect(h.children[0].received).toEqual([{ type: "wake" }, { type: "wake" }]);
  });

  it("fork 的选项：同一个 node、不带调试参数、继承输出加 IPC；只有 Windows 上 detached（不分配控制台和 conhost.exe）", () => {
    const seen: Array<{ platform: NodeJS.Platform; options: ForkOptions }> = [];
    for (const platform of ["win32", "darwin", "linux"] as const) {
      const env = { SOME: "value" };
      const supervisor = new OcrSupervisor({
        childPath: "ocr-child.js",
        config: { dataDir: directory, tier: "best", idleExitMs: OCR_IDLE_EXIT_MS },
        hasPending: () => true,
        env,
        platform,
        fork: (_path, args, options) => {
          seen.push({ platform, options });
          return new FakeChild(args) as unknown as OcrChildHandle;
        },
        log: { info: () => {}, warn: () => {} },
      });
      supervisor.start();
      supervisor.halt();
      expect(seen.at(-1)!.options.env).toBe(env);
    }
    expect(seen.map(({ platform, options }) => [platform, options.detached])).toEqual([["win32", true], ["darwin", undefined], ["linux", undefined]]);
    for (const { options } of seen) {
      expect(options).toMatchObject({ execArgv: [...ENGINE_NODE_FLAGS], stdio: ["ignore", "inherit", "inherit", "ipc"], windowsHide: true });
    }
    expect(ocrForkOptions("win32", ["ignore", "ignore", "ignore", "ipc"])).toEqual({
      execArgv: [...ENGINE_NODE_FLAGS], stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true, detached: true,
    });
  });

  it("start 之前（登录后推迟 90 秒内）存的帧不拉起；到点才拉起", () => {
    vi.useFakeTimers();
    const h = harness();
    const log = vi.fn();
    scheduleOcrStart(() => h.supervisor.start(), { env: { SCREENMEMO_LAUNCH: "login" }, log });
    for (let second = 0; second < 89; second += 1) {
      vi.advanceTimersByTime(1_000);
      h.supervisor.frameSaved();
    }
    expect(h.children).toHaveLength(0);
    vi.advanceTimersByTime(1_000);
    expect(h.children).toHaveLength(1);
  });

  it("干净退出后：新帧到了再拉起；退出时已经有积压（退出和存帧赛跑）就马上拉起", () => {
    vi.useFakeTimers();
    const h = harness();
    h.supervisor.start();
    expect(h.children).toHaveLength(1);
    h.pending.value = false;
    h.children[0].exit(0);
    expect(h.supervisor.running()).toBe(false);
    expect(h.children).toHaveLength(1);
    h.pending.value = true;
    h.supervisor.frameSaved();
    expect(h.children).toHaveLength(2);
    // 子进程决定空闲退出的同时又存了一帧：那条 wake 没人理，close 之后马上再拉起
    h.supervisor.frameSaved();
    expect(h.children[1].received).toEqual([{ type: "wake" }]);
    h.children[1].exit(0);
    expect(h.children).toHaveLength(3);
    expect(h.ready).toEqual([]);
  });

  it("兜底轮询：每 60 秒查一次积压（不来自新帧的待办）", () => {
    vi.useFakeTimers();
    const h = harness();
    h.pending.value = false;
    h.supervisor.start();
    vi.advanceTimersByTime(OCR_BACKLOG_POLL_MS * 3);
    expect(h.children).toHaveLength(0);
    h.pending.value = true;
    vi.advanceTimersByTime(OCR_BACKLOG_POLL_MS - 1);
    expect(h.children).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(h.children).toHaveLength(1);
    expect(OCR_BACKLOG_POLL_MS).toBe(60_000);
  });

  it("模型加载失败：5 秒起翻倍退避、最多 5 分钟，不会每秒狂拉；干净退出后退避清零", () => {
    vi.useFakeTimers();
    const h = harness();
    h.supervisor.start();
    const spawnTimes: number[] = [];
    const started = Date.now();
    // 30 分钟里一直失败（每秒都有新帧想拉起它）
    while (Date.now() - started < 30 * 60_000) {
      const child = h.alive()[0];
      if (child) {
        spawnTimes.push(Date.now() - started);
        child.say({ type: "error", message: "下载 OCR 模型失败" });
        child.exit(1);
      }
      h.supervisor.frameSaved();
      vi.advanceTimersByTime(1_000);
    }
    const gaps = spawnTimes.slice(1).map((at, index) => Math.round((at - spawnTimes[index]) / 1000));
    expect(gaps.slice(0, 8)).toEqual([5, 10, 20, 40, 80, 160, 300, 300]);
    expect(OCR_RESTART_BACKOFF_MS).toEqual({ min: 5_000, max: 300_000 });
    expect(h.ready.every(([value]) => value === false)).toBe(true);
    // 自己报的错不算到帧头上
    expect(h.crashed).toEqual([]);
    // 终于加载成功、后来空闲退出：下次失败又从 5 秒起
    vi.advanceTimersByTime(300_000);
    const good = h.alive()[0];
    good.say({ type: "ready", engine: "ppocr-v6-small" });
    expect(h.ready.at(-1)).toEqual([true, "ppocr-v6-small"]);
    good.exit(0);
    const next = h.alive()[0];
    next.exit(1);
    vi.advanceTimersByTime(4_999);
    expect(h.alive()).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(h.alive()).toHaveLength(1);
  });

  it("识别中途崩溃：给那帧记一次失败、状态改回未就绪；写完库之后崩溃不记", () => {
    vi.useFakeTimers();
    const h = harness();
    h.supervisor.start();
    const first = h.children[0];
    first.say({ type: "ready", engine: "ppocr-v6-small" });
    first.say({ type: "frame", id: 7 });
    first.exit(ACCESS_VIOLATION);
    expect(h.crashed).toEqual([7]);
    expect(isOutOfMemory(h.crashErrors[0])).toBe(false);
    expect(h.ready).toEqual([[true, "ppocr-v6-small"], [false, undefined]]);
    vi.advanceTimersByTime(OCR_RESTART_BACKOFF_MS.min);
    const second = h.children[1];
    second.say({ type: "frame", id: 8 });
    second.say({ type: "frame", id: null });
    second.exit(134);
    expect(h.crashed).toEqual([7]);
  });

  it("识别中途像是被内存不足带走（Fatal OOM 134、abort 3、STATUS_NO_MEMORY、SIGABRT、SIGKILL）：按内存不足退避 1–2 分钟，不算崩溃、不改就绪状态，给帧的错误认成内存不足", () => {
    vi.useFakeTimers();
    const h = harness({ random: () => 0.5 });
    h.supervisor.start();
    h.children[0].say({ type: "ready", engine: "ppocr-v6-small" });
    const exits: Array<[number | null, NodeJS.Signals | null]> = [[134, null], [3, null], [0xC0000017, null], [null, "SIGABRT"], [null, "SIGKILL"]];
    const backoff = OUT_OF_MEMORY_BACKOFF_MS.min + (OUT_OF_MEMORY_BACKOFF_MS.max - OUT_OF_MEMORY_BACKOFF_MS.min) / 2;
    exits.forEach(([code, signal], index) => {
      const child = h.children[index];
      // 每次落在不同的帧上（同一帧连崩的另算，见下一个用例）
      child.say({ type: "frame", id: 10 + index });
      child.exit(code, signal);
      expect(h.crashed.at(-1)).toBe(10 + index);
      expect(isOutOfMemory(h.crashErrors.at(-1))).toBe(true);
      // 不是 5 秒的崩溃退避：1–2 分钟之内存帧、兜底轮询都不拉起
      vi.advanceTimersByTime(backoff - 1);
      h.supervisor.frameSaved();
      expect(h.children).toHaveLength(index + 1);
      vi.advanceTimersByTime(1);
      expect(h.children).toHaveLength(index + 2);
    });
    expect(h.ready).toEqual([[true, "ppocr-v6-small"]]);
    // 崩溃退避没被翻倍：接下来一次真崩溃仍从 5 秒起
    h.children.at(-1)!.exit(1);
    vi.advanceTimersByTime(OCR_RESTART_BACKOFF_MS.min - 1);
    expect(h.children).toHaveLength(exits.length + 1);
    vi.advanceTimersByTime(1);
    expect(h.children).toHaveLength(exits.length + 2);
  });

  it("内存吃紧时同一帧先两次 bad_alloc、再一次 Fatal OOM 崩溃：帧不会被标 failed，退避后照样再识别", () => {
    vi.useFakeTimers();
    frame(1, 1000, null);
    const queue = new OcrQueue(db, ENGINE);
    const h = harness({ frameCrashed: (id, error) => { queue.fail(id, error); } });
    h.supervisor.start();
    // 两次 bad_alloc：子进程自己记失败、报退避后干净退出
    for (let attempt = 0; attempt < 2; attempt++) {
      const child = h.alive()[0];
      child.say({ type: "frame", id: 1 });
      expect(queue.fail(1, new Error("bad allocation"))).toMatchObject({ transient: true, gaveUp: false });
      child.say({ type: "frame", id: null });
      child.say({ type: "backoff", ms: OUT_OF_MEMORY_BACKOFF_MS.max });
      child.exit(0);
      vi.advanceTimersByTime(OUT_OF_MEMORY_BACKOFF_MS.max);
    }
    // 第三次在给输出张量分配 ArrayBuffer 时 V8 Fatal OOM：没来得及发 error，以 134 退出
    const third = h.alive()[0];
    third.say({ type: "frame", id: 1 });
    third.exit(134);
    expect(row(1)).toMatchObject({ ocr_engine: null, ocr_failures: 0 });
    expect(queue.next()?.id).toBe(1);
    vi.advanceTimersByTime(OUT_OF_MEMORY_BACKOFF_MS.max);
    expect(h.alive()).toHaveLength(1);
  });

  it("同一帧连着像内存不足那样崩溃超过 OOM_CRASH_GRACE 次：之后照常算这帧的失败，坏帧不会被无限重试", () => {
    vi.useFakeTimers();
    frame(1, 1000, null);
    const queue = new OcrQueue(db, ENGINE);
    const h = harness({ frameCrashed: (id, error) => { queue.fail(id, error); }, config: { dataDir: directory, tier: "best", idleExitMs: OCR_IDLE_EXIT_MS, oomBackoffMs: { min: 1_000, max: 1_000 } } });
    h.supervisor.start();
    let crashes = 0;
    while (row(1).ocr_engine !== OCR_FAILED && crashes < 20) {
      const child = h.alive()[0];
      expect(child).toBeDefined();
      child.say({ type: "frame", id: 1 });
      child.exit(134);
      crashes += 1;
      vi.advanceTimersByTime(OCR_RESTART_BACKOFF_MS.max);
    }
    expect(OOM_CRASH_GRACE).toBe(3);
    expect(crashes).toBe(OOM_CRASH_GRACE + MAX_OCR_FAILURES);
    expect(row(1)).toMatchObject({ ocr_engine: OCR_FAILED, ocr_failures: MAX_OCR_FAILURES });
    // 中间夹着别的结局（这里是干净退出）就从头算
    frame(2, 2000, null);
    for (let round = 0; round < 2; round++) {
      for (let attempt = 0; attempt < OOM_CRASH_GRACE; attempt++) {
        const child = h.alive()[0];
        child.say({ type: "frame", id: 2 });
        child.exit(134);
        vi.advanceTimersByTime(1_000);
      }
      h.alive()[0].exit(0);
    }
    expect(row(2)).toMatchObject({ ocr_engine: null, ocr_failures: 0 });
  });

  it("halt（引擎决定停止的那一刻）：之后存帧、兜底轮询、退避到点都不再拉起；stop 照常通知已有的子进程", async () => {
    vi.useFakeTimers();
    const idle = harness();
    idle.pending.value = false;
    idle.supervisor.start();
    idle.supervisor.halt();
    // 停止前截的最后一帧这时才存完
    idle.pending.value = true;
    idle.supervisor.frameSaved();
    vi.advanceTimersByTime(OCR_BACKLOG_POLL_MS * 3);
    expect(idle.children).toHaveLength(0);
    await idle.supervisor.stop();
    expect(idle.children).toHaveLength(0);

    // 退避中（子进程刚崩）：到点也不拉起
    const backingOff = harness();
    backingOff.supervisor.start();
    backingOff.children[0].exit(1);
    backingOff.supervisor.frameSaved();
    backingOff.supervisor.halt();
    vi.advanceTimersByTime(OCR_RESTART_BACKOFF_MS.max);
    expect(backingOff.children).toHaveLength(1);

    // 子进程还活着：halt 不动它，stop 再通知它退出
    const running = harness();
    running.supervisor.start();
    running.supervisor.halt();
    running.supervisor.frameSaved();
    expect(running.children[0].received).toEqual([]);
    const stopped = running.supervisor.stop();
    expect(running.children[0].received).toEqual([{ type: "stop" }]);
    running.children[0].exit(0);
    await stopped;
    expect(running.children).toHaveLength(1);
  });

  it("内存不足：子进程报了退避后干净退出——到点才再拉起，期间存帧、兜底轮询都不拉；不算崩溃退避、不改就绪状态", () => {
    vi.useFakeTimers();
    const h = harness();
    h.supervisor.start();
    const first = h.children[0];
    first.say({ type: "ready", engine: "ppocr-v6-small" });
    first.say({ type: "frame", id: 7 });
    first.say({ type: "frame", id: null });
    first.say({ type: "backoff", ms: 90_000 });
    first.exit(0);
    expect(h.supervisor.running()).toBe(false);
    for (let second = 0; second < 89; second += 1) {
      vi.advanceTimersByTime(1_000);
      h.supervisor.frameSaved();
    }
    expect(h.children).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    expect(h.children).toHaveLength(2);
    expect(h.ready).toEqual([[true, "ppocr-v6-small"]]);
    expect(h.crashed).toEqual([]);
    // 之后的崩溃退避仍从 5 秒起（内存不足那次没算进去）；退避只管那一次，下一个子进程干净退出就照常
    h.children[1].exit(1);
    vi.advanceTimersByTime(OCR_RESTART_BACKOFF_MS.min - 1);
    expect(h.children).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(h.children).toHaveLength(3);
    h.children[2].exit(0);
    expect(h.children).toHaveLength(4);
    // 报的时长不合理（超过 OUT_OF_MEMORY_BACKOFF_MS.max）就按上限算
    h.children[3].say({ type: "backoff", ms: 10 * 3_600_000 });
    h.children[3].exit(0);
    vi.advanceTimersByTime(OUT_OF_MEMORY_BACKOFF_MS.max - 1);
    expect(h.children).toHaveLength(4);
    vi.advanceTimersByTime(1);
    expect(h.children).toHaveLength(5);
  });

  it("引擎停止：发 stop、等子进程自己退出；超时就 kill；之后不再拉起", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.supervisor.start();
    const child = h.children[0];
    const stopped = h.supervisor.stop();
    expect(child.received).toEqual([{ type: "stop" }]);
    await vi.advanceTimersByTimeAsync(1_000);
    child.exit(0);
    await stopped;
    expect(child.killed).toBe(false);
    h.supervisor.frameSaved();
    vi.advanceTimersByTime(OCR_BACKLOG_POLL_MS * 2);
    expect(h.children).toHaveLength(1);

    const stuck = harness();
    stuck.supervisor.start();
    const stopping = stuck.supervisor.stop();
    await vi.advanceTimersByTimeAsync(OCR_STOP_TIMEOUT_MS - 1);
    expect(stuck.children[0].killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(stuck.children[0].killed).toBe(true);
  });

  it("拉起失败（fork 抛错）按退避重试；查询积压出错不拉起也不抛", () => {
    vi.useFakeTimers();
    let throws = true;
    const h = harness();
    const forked: number[] = [];
    const failing = new OcrSupervisor({
      childPath: "ocr-child.js",
      config: { dataDir: directory, tier: "best", idleExitMs: OCR_IDLE_EXIT_MS },
      hasPending: () => true,
      fork: () => { forked.push(Date.now()); if (throws) throw new Error("spawn EPERM"); return new FakeChild([]) as unknown as OcrChildHandle; },
      log: { info: () => {}, warn: () => {} },
    });
    failing.start();
    expect(forked).toHaveLength(1);
    throws = false;
    vi.advanceTimersByTime(OCR_RESTART_BACKOFF_MS.min);
    expect(forked).toHaveLength(2);
    expect(failing.running()).toBe(true);

    h.supervisor = new OcrSupervisor({
      childPath: "ocr-child.js",
      config: { dataDir: directory, tier: "best", idleExitMs: OCR_IDLE_EXIT_MS },
      hasPending: () => { throw new Error("database is locked"); },
      fork: () => { throw new Error("不该拉起"); },
      log: { info: () => {}, warn: () => {} },
    });
    expect(() => { h.supervisor.start(); h.supervisor.frameSaved(); }).not.toThrow();
  });
});

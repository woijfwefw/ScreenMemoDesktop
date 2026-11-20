import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { MessageChannel, type Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../shared/db.js";
import type { OcrResult } from "./ocr.js";
import {
  BETWEEN_FRAMES_MS, ERROR_RETRY_MS, IDLE_POLL_MS, LOGIN_OCR_DELAY_MS, MAX_OCR_FAILURES, OCR_FAILED, OUT_OF_MEMORY_BACKOFF_MS,
  OcrQueue, Waker, attachWake, isOutOfMemory, ocrStartDelayMs, runOcrLoop, scheduleOcrStart, wakeOcrWorker,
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
    expect(row(1)).toMatchObject({ ocr_engine: null, ocr_failures: 4 });
    expect(queue.next()?.id).toBe(1);
  });

  it("bad_alloc 不标失败：ocr_engine 保持 NULL，只记次数，多少次都一样", () => {
    frame(1, 1000, null);
    const queue = new OcrQueue(db, ENGINE);
    for (let attempt = 1; attempt <= MAX_OCR_FAILURES + 2; attempt++) {
      expect(queue.fail(1, new Error("bad allocation"))).toEqual({ transient: true, failures: attempt, gaveUp: false });
      expect(row(1)).toMatchObject({ ocr_engine: null, ocr_failures: attempt });
    }
    expect(queue.next()?.id).toBe(1);
  });

  it("别的错误累计 3 次才标 failed；bad_alloc 记的次数也算在内", () => {
    frame(1, 1000, null);
    frame(2, 2000, "vision");
    const queue = new OcrQueue(db, ENGINE);
    expect(queue.fail(1, new Error("unsupported image format"))).toEqual({ transient: false, failures: 1, gaveUp: false });
    expect(row(1).ocr_engine).toBeNull();
    expect(queue.fail(1, new Error("unsupported image format"))).toEqual({ transient: false, failures: 2, gaveUp: false });
    expect(row(1).ocr_engine).toBeNull();
    expect(queue.fail(1, new Error("unsupported image format"))).toEqual({ transient: false, failures: 3, gaveUp: true });
    expect(row(1)).toMatchObject({ ocr_engine: OCR_FAILED, ocr_failures: 3 });
    // 别的模型识别过的帧：没到 3 次前引擎名不动（照样会被重新取到）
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

  it("主线程 wakeOcrWorker 发的消息经 port 叫醒工作线程这边 attachWake 挂的 waker；解除后 port 不再挂监听", async () => {
    const { port1, port2 } = new MessageChannel();
    try {
      const waker = new Waker();
      waker.arm();
      const detach = attachWake(port2, waker);
      expect(port2.listenerCount("message")).toBe(1);
      let woke = false;
      const waiting = waker.wait(IDLE_POLL_MS).then(() => { woke = true; });
      // 不认识的消息不叫醒
      port1.postMessage({ type: "something-else" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(woke).toBe(false);
      wakeOcrWorker(port1 as unknown as Worker);
      await waiting;
      expect(woke).toBe(true);
      detach();
      // 不挂监听了 port 才会 unref，工作线程才能在识别循环出错后自己退出
      expect(port2.listenerCount("message")).toBe(0);
      // 工作线程还没起（登录后推迟中）时什么都不做
      expect(() => wakeOcrWorker(undefined)).not.toThrow();
    } finally {
      port1.close();
      port2.close();
    }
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

  it("内存不足退避 1–2 分钟后重试同一帧；别的错误 5 秒后重试、第 3 次标 failed 后接着做下一帧；没文字的帧只记引擎", async () => {
    frame(1, 1000, null);
    frame(2, 2000, null);
    frame(3, 3000, null);
    const queue = new OcrQueue(db, ENGINE);
    const sleeps: number[] = [];
    const calls: number[] = [];
    const outcomes = new Map<number, Array<Error | OcrResult>>([
      [3, [new Error("bad allocation"), text("three")]],
      [2, [new Error("broken"), new Error("broken"), new Error("broken")]],
      [1, [text("")]],
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runOcrLoop({
        queue, waker: new Waker(), dataDir: directory,
        recognize: async (path) => {
          const id = Number(/(\d+)\.webp$/.exec(path)![1]);
          calls.push(id);
          const next = outcomes.get(id)!.shift()!;
          if (next instanceof Error) throw next;
          return next;
        },
        sleep: async (ms) => { sleeps.push(ms); },
        random: () => 0.5,
        stopped: () => calls.length >= 6 && queue.next() === undefined,
      });
    } finally {
      warn.mockRestore();
    }
    expect(calls).toEqual([3, 3, 2, 2, 2, 1]);
    const backoff = OUT_OF_MEMORY_BACKOFF_MS.min + (OUT_OF_MEMORY_BACKOFF_MS.max - OUT_OF_MEMORY_BACKOFF_MS.min) / 2;
    expect(sleeps).toEqual([backoff, BETWEEN_FRAMES_MS, ERROR_RETRY_MS, ERROR_RETRY_MS, BETWEEN_FRAMES_MS, BETWEEN_FRAMES_MS]);
    expect(backoff).toBeGreaterThanOrEqual(60_000);
    expect(backoff).toBeLessThanOrEqual(120_000);
    expect(row(3)).toMatchObject({ ocr_engine: ENGINE, ocr_text: "three", ocr_failures: 1 });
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

/**
 * 宿主的启动标记（复审 guard-engine#1 跟进）：打开数据库之前先收着 stdin，读到 hello 就写 browser-host/<source>.starting，
 * 收着的字节原样交给正式的处理。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MessageReader } from "./protocol.js";
import { EarlyInput, helloSource, parseStartingMarker, writeStartingMarker } from "./starting.js";

const SOURCE = "11111111-2222-3333-4444-555555555555";
const hello = { type: "hello", v: 2, source: SOURCE, browser: "chromium", incognitoAllowed: true };

/** 按 Native Messaging 分帧（4 字节小端长度 + JSON） */
function frame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "sm-starting-"));
  temps.push(dir);
  return dir;
}

describe("启动标记", () => {
  it("写在 browser-host/<source>.starting：只有宿主 pid、时间和品牌，读得回来", () => {
    const dir = tempDir();
    const path = writeStartingMarker(dir, hello, 4321, 1_700_000_000_000);
    expect(path).toBe(join(dir, "browser-host", `${SOURCE}.starting`));
    const text = readFileSync(path!, "utf8");
    expect(JSON.parse(text)).toEqual({ pid: 4321, at: 1_700_000_000_000, browser: "chromium" });
    expect(parseStartingMarker(text)).toEqual({ pid: 4321, at: 1_700_000_000_000, browser: "chromium" });
    // 没留下临时文件
    expect(readdirSync(join(dir, "browser-host"))).toEqual([`${SOURCE}.starting`]);
    // 下次启动覆盖
    writeStartingMarker(dir, { ...hello, browser: "chrome" }, 99, 1_700_000_001_000);
    expect(parseStartingMarker(readFileSync(path!, "utf8"))).toEqual({ pid: 99, at: 1_700_000_001_000, browser: "chrome" });
  });

  it("不是 hello、来源不合规或是 anon- 的不写；读不懂的标记为 null", () => {
    const dir = tempDir();
    expect(writeStartingMarker(dir, { type: "event", source: SOURCE }, 1, 1)).toBeNull();
    expect(writeStartingMarker(dir, { ...hello, source: "bad id!" }, 1, 1)).toBeNull();
    expect(writeStartingMarker(dir, { ...hello, source: "anon-12345678" }, 1, 1)).toBeNull();
    expect(writeStartingMarker(dir, null, 1, 1)).toBeNull();
    expect(existsSync(join(dir, "browser-host"))).toBe(false);
    expect(helloSource(hello)).toBe(SOURCE);
    expect(parseStartingMarker("{")).toBeNull();
    expect(parseStartingMarker(JSON.stringify({ pid: 1 }))).toBeNull();
    expect(parseStartingMarker(JSON.stringify({ at: 5, pid: -1, browser: "Not A Brand" }))).toEqual({ pid: null, at: 5, browser: null });
  });
});

describe("EarlyInput", () => {
  it("hello 被切成几块到达：攒齐了回调一次；收着的字节原样交出，正式的处理照样读出全部消息", () => {
    const seen: unknown[] = [];
    const early = new EarlyInput((message) => seen.push(message));
    const bytes = Buffer.concat([frame(hello), frame({ type: "event", event: { kind: "checkpoint" } })]);
    early.push(bytes.subarray(0, 3));
    early.push(bytes.subarray(3, 20));
    expect(seen).toEqual([]);
    early.push(bytes.subarray(20));
    expect(seen).toEqual([hello]);
    early.push(frame({ type: "ping" }));
    expect(seen).toHaveLength(1);
    const reader = new MessageReader();
    const messages = early.take().flatMap((chunk) => reader.push(chunk));
    expect(messages).toEqual([hello, { type: "event", event: { kind: "checkpoint" } }, { type: "ping" }]);
    expect(early.take()).toEqual([]);
  });

  it("字节流错位、回调抛错：不再解析也不抛，字节照样交出去", () => {
    let calls = 0;
    const broken = new EarlyInput(() => { calls += 1; });
    const bad = Buffer.alloc(4);
    bad.writeUInt32LE(0xffffffff, 0);
    expect(() => broken.push(bad)).not.toThrow();
    broken.push(frame(hello));
    expect(calls).toBe(0);
    expect(broken.take()).toEqual([bad, frame(hello)]);

    const throwing = new EarlyInput(() => { throw new Error("写不了标记"); });
    expect(() => throwing.push(frame(hello))).not.toThrow();
    expect(throwing.take()).toHaveLength(1);
  });
});

/**
 * 宿主的启动标记（复审 guard-engine#1 跟进）：<数据目录>/browser-host/<source>.starting。
 *
 * 浏览器拉起宿主后，宿主要先打开数据库、排除了应用时还要认一次浏览器进程（最多等 4 秒），才处理 hello、把它写进库。
 * 这段时间里引擎守卫在库里看不到这个来源，可它的浏览器窗口（会话恢复出来的页面）可能已经在前台了。
 * 所以宿主一读到 hello 就先写这个标记（host.ts 在打开数据库之前就开始收 stdin，见 EarlyInput），引擎守卫看到它比
 * 开始等这个来源的时间新，就知道这个来源正在启动，从头再等（browser-guard.ts settling）。
 * 标记里只有宿主的 pid、写的时间和扩展报的品牌，不含网址、标题；每个来源一份，下次启动时覆盖。
 * 在设置里断开了的浏览器不写（host.ts 写之前查断开标记），anon- 来源（扩展没给合规的实例 id）也不写。
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MessageReader } from "./protocol.js";
import { browserName, sourceId } from "./record.js";

export const STARTING_SUFFIX = ".starting";

export type StartingMarker = { pid: number | null; at: number; browser: string | null };

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** hello 里合规、不是 anon- 的来源 id；不是 hello 为 null */
export function helloSource(raw: unknown): string | null {
  if (!isObject(raw) || raw.type !== "hello") return null;
  const source = sourceId(raw.source);
  return source && !source.startsWith("anon-") ? source : null;
}

/** 写启动标记（先写临时文件再改名）；不是 hello、来源不合规时不写，返回 null。写失败抛错，由调用方记日志 */
export function writeStartingMarker(dataDir: string, raw: unknown, pid: number, now: number): string | null {
  const source = helloSource(raw);
  if (!source) return null;
  const path = join(dataDir, "browser-host", `${source}${STARTING_SUFFIX}`);
  const marker: StartingMarker = { pid, at: now, browser: browserName((raw as Record<string, unknown>).browser) };
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${pid}.tmp`;
  writeFileSync(temp, JSON.stringify(marker));
  try {
    renameSync(temp, path);
  } catch {
    writeFileSync(path, JSON.stringify(marker));
    rmSync(temp, { force: true });
  }
  return path;
}

/** 标记文件的内容；读不懂为 null */
export function parseStartingMarker(text: string): StartingMarker | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(raw) || typeof raw.at !== "number" || !Number.isFinite(raw.at)) return null;
  const pid = typeof raw.pid === "number" && Number.isSafeInteger(raw.pid) && raw.pid > 0 ? raw.pid : null;
  return { pid, at: raw.at, browser: browserName(raw.browser) };
}

/**
 * host.ts 打开数据库、认浏览器进程期间先收着 stdin：每块字节原样留着（之后 take() 交给正式的处理），
 * 同时解析出第一条完整的消息就回调一次 onFirst（宿主据此写启动标记）。解析出错（字节流错位）就不再解析，
 * 留着的字节照样交出去，由正式的处理报错。也记下这期间流有没有结束、出错。
 */
export class EarlyInput {
  private chunks: Buffer[] = [];
  private readonly reader = new MessageReader();
  private peeked = false;
  ended = false;
  error: Error | null = null;

  constructor(private readonly onFirst: (message: unknown) => void) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    if (this.peeked) return;
    let messages: unknown[];
    try {
      messages = this.reader.push(chunk);
    } catch {
      this.peeked = true;
      return;
    }
    if (messages.length === 0) return;
    this.peeked = true;
    try {
      this.onFirst(messages[0]);
    } catch {
      // 写标记失败不影响后面的处理
    }
  }

  /** 交出收着的字节（之后再 push 的从头攒） */
  take(): Buffer[] {
    const out = this.chunks;
    this.chunks = [];
    return out;
  }
}

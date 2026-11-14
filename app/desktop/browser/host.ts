/**
 * ScreenMemo 浏览器扩展的 Native Messaging 宿主。
 *
 * 浏览器在扩展调用 runtime.connectNative("com.screenmemo.browser") 时按注册表（Windows：HKCU\Software\…\NativeMessagingHosts）
 * 找到宿主清单，用 `cmd /d /c <path>` 起这个进程；stdin / stdout 走 Native Messaging 分帧，端口断开（浏览器关闭、扩展停用）时
 * stdin 结束，在录制就写一行 disconnect 后退出。只写本机的 screenmemo.db 和数据目录里的状态文件，不开任何端口、不联网。
 * 会话逻辑（什么时候写、规则、状态文件）见 session.ts。
 *
 * stdout 只能写协议消息：所有日志改走 stderr（浏览器带 --enable-logging 时会记下）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { dataDir } from "../shared/paths.js";
import { encodeMessage, MessageReader, skippedFrameError } from "./protocol.js";
import { HostSession, POLICY_POLL_MS, type StartupError } from "./session.js";

for (const level of ["log", "info", "debug"] as const) {
  console[level] = (...args: unknown[]) => console.error(...args);
}

const origin = process.argv.slice(2).find((arg) => /^(chrome-extension|moz-extension):\/\//.test(arg)) ?? process.argv[3] ?? null;
const directory = dataDir();

function deviceId(): string | null {
  try {
    return readFileSync(join(directory, "device_id"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/**
 * 数据库按需加载：db.ts 静态引用 node:sqlite，Node 低于 24 时连模块都加载不了。
 * 动态引入才能接住这种错误，写进状态文件，让设置页和扩展弹窗说清楚为什么连不上。
 */
async function openDb(): Promise<{ db: DatabaseSync | null; startupError: StartupError | null }> {
  try {
    const { openDatabase } = await import("../shared/db.js");
    return { db: openDatabase(join(directory, "screenmemo.db")), startupError: null };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    const code = (error as NodeJS.ErrnoException)?.code;
    const missingSqlite = code === "ERR_UNKNOWN_BUILTIN_MODULE" || /node:sqlite/.test(text);
    console.error("宿主启动失败", error);
    // message 只放技术细节（会原样出现在扩展弹窗里，用户语言不定）；界面按 code 显示本地化的说明
    return missingSqlite
      ? { db: null, startupError: { code: "node_sqlite_missing", message: `node:sqlite unavailable (Node.js 24+ required, running ${process.version})` } }
      : { db: null, startupError: { code: "db_open_failed", message: text.slice(0, 500) } };
  }
}

const { db, startupError } = await openDb();
const session = new HostSession({
  dataDir: directory,
  db,
  startupError,
  origin,
  deviceId: deviceId(),
  send: (message) => process.stdout.write(encodeMessage(message)),
});

// 每 5 秒检查一次 config.json 和引擎心跳：设置改了、录制停了，几秒内就推给扩展；不让定时器拖住进程退出
const timer = setInterval(() => {
  try {
    session.tick();
  } catch (error) {
    console.error("宿主定时检查失败", error);
  }
}, POLICY_POLL_MS);
timer.unref();

let closed = false;
function shutdown(code: number): void {
  if (closed) return;
  closed = true;
  clearInterval(timer);
  try {
    session.shutdown();
  } catch (error) {
    console.error("宿主收尾失败", error);
  }
  try {
    db?.close();
  } catch {
    // 已经关闭
  }
  process.exitCode = code;
}

function reply(message: unknown): void {
  try {
    process.stdout.write(encodeMessage(message));
  } catch {
    // stdout 已断开
  }
}

// 超长（旧版扩展把几 MB 的 data: 网址整批发来）或坏掉的单条消息：跳过它、回一条非致命 error、记进状态文件，接着收后面的消息。
// 以前这里会让宿主退出，扩展重连后又发同一批，就一直起不来。
const reader = new MessageReader((frame) => {
  const error = skippedFrameError(frame);
  console.error("Native Messaging 消息无法处理，已跳过", error.message);
  session.noteError(error.code, error.message);
  reply(error);
});
process.stdin.on("data", (chunk: Buffer) => {
  let messages: unknown[];
  try {
    messages = reader.push(chunk);
  } catch (error) {
    console.error("Native Messaging 字节流错位，断开", error);
    shutdown(1);
    process.stdin.destroy();
    return;
  }
  for (const message of messages) {
    let result: "exit" | undefined;
    try {
      result = session.handle(message);
    } catch (error) {
      console.error("处理扩展消息失败", error);
      reply({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
    if (result === "exit") {
      shutdown(1);
      process.stdin.destroy();
      return;
    }
  }
});
process.stdin.on("end", () => shutdown(0));
process.stdin.on("error", (error) => {
  console.error("stdin 出错", error);
  shutdown(1);
});
process.stdout.on("error", () => shutdown(0));
process.on("uncaughtException", (error) => {
  console.error("宿主异常退出", error);
  session.noteError("crashed", error instanceof Error ? error.message : String(error));
  shutdown(1);
  process.exit(1);
});
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    shutdown(0);
    process.exit();
  });
}

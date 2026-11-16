/**
 * ScreenMemo 浏览器扩展的 Native Messaging 宿主。
 *
 * 浏览器在扩展调用 runtime.connectNative("com.screenmemo.browser") 时按注册表（Windows：HKCU\Software\…\NativeMessagingHosts）
 * 找到宿主清单，用 `cmd /d /c <path>` 起这个进程；stdin / stdout 走 Native Messaging 分帧，端口断开（浏览器关闭、扩展停用）时
 * stdin 结束，在录制就写一行 disconnect 后退出。只写本机的 screenmemo.db 和数据目录里的状态文件，不开任何端口、不联网。
 * 「记录范围」排除了应用时，还会读本机的进程表（只有进程 id、父进程 id 和名字），认出拉起自己的是哪个浏览器 exe
 * （browser-process.ts），按它判断这个浏览器是不是被排除的那个；查不到时按 30 秒、2 分钟、10 分钟重查。
 * 打开数据库、认浏览器进程之前就开始收 stdin：读到 hello 先写启动标记 browser-host/<source>.starting（starting.ts），
 * 引擎守卫据此知道这个来源正在启动（hello 还没进库时，它会话恢复出来的窗口可能已经在前台了）。
 * 会话逻辑（什么时候写、规则、状态文件）见 session.ts。
 *
 * 「设置 › 浏览器」断开了这个浏览器（browser-host/revoked.json，见 revocation.ts）：收到每条消息、每 5 秒、目录有变化时检查，
 * 被断开就告诉扩展别再发、在录制就写 disconnect 收尾，然后退出；扩展重连时找不到宿主，图标显示红色「!」。
 *
 * stdout 只能写协议消息：所有日志改走 stderr（浏览器带 --enable-logging 时会记下）。
 */
import { readFileSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { hasExcludedApps } from "../shared/browser-policy.js";
import { dataDir } from "../shared/paths.js";
import { BrowserAppLookup } from "./browser-process.js";
import { encodeMessage, MessageReader, skippedFrameError } from "./protocol.js";
import { browserName } from "./record.js";
import { RevocationCheck, REVOCATION_FILE, revokedReplies } from "./revocation.js";
import { HostSession, POLICY_POLL_MS, type StartupError } from "./session.js";
import { EarlyInput, writeStartingMarker } from "./starting.js";

for (const level of ["log", "info", "debug"] as const) {
  console[level] = (...args: unknown[]) => console.error(...args);
}

const origin = process.argv.slice(2).find((arg) => /^(chrome-extension|moz-extension):\/\//.test(arg)) ?? process.argv[3] ?? null;
const directory = dataDir();
const hostDir = join(directory, "browser-host");
const revocation = new RevocationCheck(join(hostDir, REVOCATION_FILE));

// 先收着 stdin（下面打开数据库、认浏览器进程要几百毫秒到几秒）：读到 hello 就写启动标记，引擎守卫据此先不截这个来源
// 会话恢复出来的窗口（复审 guard-engine#1 跟进）。设置里断开了的浏览器不写：它马上就会退出。收着的字节之后原样交给正式的处理。
const early = new EarlyInput((message) => {
  if (message === null || typeof message !== "object" || (message as { type?: unknown }).type !== "hello") return;
  if (revocation.revoked(browserName((message as { browser?: unknown }).browser))) return;
  try {
    writeStartingMarker(directory, message, process.pid, Date.now());
  } catch (error) {
    console.error("写入启动标记失败", error);
  }
});
const onEarlyData = (chunk: Buffer) => early.push(chunk);
const onEarlyEnd = () => { early.ended = true; };
const onEarlyError = (error: Error) => { early.error = error; };
process.stdin.on("data", onEarlyData);
process.stdin.on("end", onEarlyEnd);
process.stdin.on("error", onEarlyError);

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

/** config.json 里排除了应用没有（读不了当没有：会话读到排除清单时再去认浏览器进程） */
function startsWithExcludedApps(): boolean {
  try {
    return hasExcludedApps(JSON.parse(readFileSync(join(directory, "config.json"), "utf8")));
  } catch {
    return false;
  }
}

/**
 * 拉起宿主的浏览器进程（browser-process.ts，Windows 要起一次 PowerShell，约 0.5–1 秒）：只在排除了应用时才查。
 * 一开始就排除了应用：和打开数据库一起查，最多等 BROWSER_APP_WAIT_MS 再处理 hello，免得先按品牌推断、查到后又换一次会话；
 * 等不到就先按品牌推断，查到后再告诉会话（setBrowserApp）。查不到（null）不当最终结果：BrowserAppLookup 按退避重查，
 * 查到了同样告诉会话（复审 host-ext#1 跟进）。
 */
const BROWSER_APP_WAIT_MS = 4000;
const browserAppLookup = new BrowserAppLookup();
const lookupBrowserApp = () => browserAppLookup.first();

async function initialBrowserApp(): Promise<string | null | undefined> {
  if (!startsWithExcludedApps()) return undefined;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), BROWSER_APP_WAIT_MS);
    timer.unref();
  });
  try {
    return await Promise.race([lookupBrowserApp(), late]);
  } finally {
    clearTimeout(timer);
  }
}

const [{ db, startupError }, browserApp] = await Promise.all([openDb(), initialBrowserApp()]);
const session: HostSession = new HostSession({
  dataDir: directory,
  db,
  startupError,
  origin,
  deviceId: deviceId(),
  send: (message) => process.stdout.write(encodeMessage(message)),
  browserApp,
  requestBrowserApp: () => {
    lookupBrowserApp().then((app) => {
      try {
        session.setBrowserApp(app);
      } catch (error) {
        console.error("按浏览器进程重新判断排除的应用失败", error);
      }
    }, () => {});
  },
});
if (browserApp !== undefined) console.error("拉起宿主的浏览器进程", browserApp ?? "unknown");
browserAppLookup.onFound((app) => {
  console.error("重查认出了拉起宿主的浏览器进程", app);
  try {
    session.setBrowserApp(app);
  } catch (error) {
    console.error("按浏览器进程重新判断排除的应用失败", error);
  }
});
/** hello 之后才知道是哪个浏览器；之前不查（hello 本身在交给会话之前按它报的品牌查） */
const helloSeen = () => session.ctx.source !== "";

// 每 5 秒检查一次 config.json 和引擎心跳：设置改了、录制停了，几秒内就推给扩展；不让定时器拖住进程退出
const timer = setInterval(() => {
  try {
    if (helloSeen() && revocation.revoked(session.ctx.browser)) {
      revoke();
      return;
    }
    session.tick();
  } catch (error) {
    console.error("宿主定时检查失败", error);
  }
}, POLICY_POLL_MS);
timer.unref();

// 设置页断开时立刻反应，不用等下一次定时检查；目录还不在、或者这个平台看不了目录变化时只靠上面的定时器
let watcher: FSWatcher | null = null;
try {
  watcher = watch(hostDir, { persistent: false }, (_event, name) => {
    if (name && !String(name).startsWith(REVOCATION_FILE)) return;
    try {
      if (helloSeen() && revocation.revoked(session.ctx.browser)) revoke();
    } catch (error) {
      console.error("检查断开标记失败", error);
    }
  });
  watcher.on("error", () => {
    watcher?.close();
    watcher = null;
  });
} catch {
  watcher = null;
}

let closed = false;
function shutdown(code: number): void {
  if (closed) return;
  closed = true;
  clearInterval(timer);
  browserAppLookup.stop();
  watcher?.close();
  watcher = null;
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

/** 在「设置 › 浏览器」里断开了这个浏览器：告诉扩展别再发、别排队，在录制就写 disconnect 收尾，然后退出 */
function revoke(): void {
  if (closed) return;
  console.error("这个浏览器已在 ScreenMemo 的设置里断开，宿主退出");
  session.noteRevoked();
  for (const message of revokedReplies(session.extensionPolicy())) reply(message);
  shutdown(0);
  process.stdin.destroy();
}

/** 这条消息来之前，这个浏览器是不是已经被断开了 */
function revokedBefore(message: unknown): boolean {
  if (message !== null && typeof message === "object" && (message as { type?: unknown }).type === "hello") {
    return revocation.revoked(browserName((message as { browser?: unknown }).browser));
  }
  return helloSeen() && revocation.revoked(session.ctx.browser);
}

// 超长（旧版扩展把几 MB 的 data: 网址整批发来）或坏掉的单条消息：跳过它、回一条非致命 error，接着收后面的消息。
// 以前这里会让宿主退出，扩展重连后又发同一批，就一直起不来。只在状态文件里计数（skippedMessages / skippedAt）：
// 连接和写库都正常，不记成一直挂着的「最近错误」，设置页按它显示一段时间的本地化提示。
const reader = new MessageReader((frame) => {
  const error = skippedFrameError(frame);
  console.error("Native Messaging 消息无法处理，已跳过", error.message);
  session.noteSkipped();
  reply(error);
});
function onData(chunk: Buffer): void {
  if (closed) return;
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
    if (revokedBefore(message)) {
      // hello 时就被断开了：不开会话，只在这个来源的状态文件里记下断开过（引擎守卫冷启动不再等它）
      if (!helloSeen()) session.noteRevokedHello(message);
      revoke();
      return;
    }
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
}
function onError(error: Error): void {
  console.error("stdin 出错", error);
  shutdown(1);
}
// 换成正式的处理：先处理打开数据库期间收着的字节，再接着收（同一轮里换，中间不会漏掉 data 事件）
process.stdin.off("data", onEarlyData);
process.stdin.off("end", onEarlyEnd);
process.stdin.off("error", onEarlyError);
for (const chunk of early.take()) onData(chunk);
process.stdin.on("data", onData);
process.stdin.on("end", () => shutdown(0));
process.stdin.on("error", onError);
if (early.error) onError(early.error);
else if (early.ended) shutdown(0);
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

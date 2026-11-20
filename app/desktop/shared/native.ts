import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { resourcesDir } from "./paths.js";

export interface FrontmostApp {
  appId: string | null;
  windowTitle: string | null;
  pid?: number;
}

export interface InstalledApp {
  id: string;
  name: string;
  path?: string;
}

/** 开机提醒（系统通知）的文案。 */
export interface IndicatorNotice {
  title: string;
  text: string;
}

/**
 * 录制图标的文案；openLabel 为 null 时菜单里不出现「打开」。
 * promote / notice 是一次性的要求（只有 Windows 助手认，macOS 助手忽略），同一个助手进程各最多做一次：
 * - promote：图标显示后把它提到通知区域的可见部分（Windows 11 默认收进「^」）。只在系统设置条目还没有 IsPromoted 时写，
 *   用户已经选过的不动；找到自己的条目就用事件 {"event":"indicator","action":"promoted"} 告知，找不到是 "promote-unavailable"；
 * - notice：图标进了通知区域后弹一次系统通知，点通知等同菜单里的「打开」；系统收下是 "notice-shown"，等满了还不行是 "notice-unavailable"。
 */
export interface IndicatorArgs {
  tooltip: string;
  openLabel: string | null;
  stopLabel: string;
  promote?: boolean;
  notice?: IndicatorNotice | null;
}

/** 去掉一次性的要求，只留文案：助手崩了重新显示时用，通知不再弹、不再提到可见区。 */
export function indicatorTextOnly(args: IndicatorArgs): IndicatorArgs {
  return { tooltip: args.tooltip, openLabel: args.openLabel, stopLabel: args.stopLabel };
}

function hasOneShots(args: IndicatorArgs): boolean {
  return args.promote !== undefined || args.notice !== undefined;
}

/** 助手主动输出的事件行（不带 id），例如 {"event":"indicator","action":"stop"}。 */
export interface NativeEvent {
  event: string;
  action?: string;
  [key: string]: unknown;
}

export type NativeEventListener = (event: NativeEvent) => void;

type Timer = ReturnType<typeof setTimeout>;

export interface NativeClientDeps {
  /** 拉起助手进程；测试里换成假子进程。 */
  spawnHelper(): ChildProcess;
  setTimeout(callback: () => void, ms: number): Timer;
  clearTimeout(timer: Timer): void;
  now(): number;
  warn(message: string, error?: unknown): void;
}

export interface NativeClient {
  call<T>(operation: string, args?: Record<string, unknown>): Promise<T>;
  showIndicator(args: IndicatorArgs): Promise<boolean>;
  hideIndicator(): Promise<boolean>;
  onEvent(listener: NativeEventListener): () => void;
  /** 当前是否有助手进程（测试和诊断用）。 */
  running(): boolean;
  dispose(): void;
}

interface NativeSession {
  child: ChildProcess;
  lines: Interface;
  pending: Map<number, { resolve(value: unknown): void; reject(error: Error): void }>;
  startedAt: number;
  /** 由我们主动结束（空闲释放、dispose），不是崩溃 */
  closing: boolean;
}

/** 没有挂起请求、也没在显示录制图标时，空闲这么久就结束助手进程，下次请求再拉起（A14）。 */
export const NATIVE_IDLE_RELEASE_MS = 60_000;
/** 主动结束时先关 stdin 让助手自己退出（Windows 上这样托盘图标才会被收掉），过了这段时间还没退出才强杀。 */
export const NATIVE_EXIT_GRACE_MS = 2_000;
/** 录制图标显示期间助手崩了：按这个间隔逐次退避地重新拉起并重新显示。 */
export const INDICATOR_RESTART_DELAYS_MS = [1_000, 5_000, 15_000, 60_000] as const;
/** 助手活过这么久再崩，就当作偶发，退避从头算。 */
const INDICATOR_STABLE_MS = 60_000;

function helperPath(): string {
  if (process.platform !== "win32" && process.platform !== "darwin") {
    throw new Error(`Native screen capture is unavailable on ${process.platform}.`);
  }
  const name = process.platform === "win32" ? "screenmemo-native.exe" : "screenmemo-native";
  const resources = resourcesDir();
  const candidates = [join(resources, "native", name), join(resources, "native", "bin", name)];
  const binary = candidates.find((path) => existsSync(path));
  if (!binary) throw new Error("Native helper is missing. Build the native helper before starting ScreenMemo.");
  return binary;
}

/**
 * 原生助手可执行文件的路径；找不到返回 null。Windows 通知区域的设置条目按 exe 路径区分（开发版、装在别处的安装版各是各的），
 * 录制图标据此记「提到可见区的是哪个助手」。
 */
export function nativeHelperPath(): string | null {
  try {
    return helperPath();
  } catch {
    return null;
  }
}

const defaultDeps: NativeClientDeps = {
  spawnHelper: () => spawn(helperPath(), [], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true }),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (timer) => clearTimeout(timer),
  now: () => Date.now(),
  warn: (message, error) => console.warn(message, error),
};

function unref(timer: Timer): Timer {
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

/**
 * 原生助手的会话：stdin/stdout 每行一个 JSON。带 id 的是请求的响应；不带 id、带 event 的是助手主动发来的事件。
 * 主进程和录制引擎各用一个（模块级的默认实例）。
 */
export function createNativeClient(overrides: Partial<NativeClientDeps> = {}): NativeClient {
  const deps: NativeClientDeps = { ...defaultDeps, ...overrides };
  const listeners = new Set<NativeEventListener>();
  let session: NativeSession | undefined;
  let nextRequestId = 0;
  let indicator: IndicatorArgs | null = null;
  let idleTimer: Timer | undefined;
  let restartTimer: Timer | undefined;
  let restartAttempt = 0;

  function rejectPending(current: NativeSession, error: Error): void {
    for (const pending of current.pending.values()) pending.reject(error);
    current.pending.clear();
    if (session === current) session = undefined;
  }

  function dispatch(event: NativeEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (error) {
        deps.warn("原生助手事件处理失败", error);
      }
    }
  }

  function clearIdle(): void {
    if (idleTimer === undefined) return;
    deps.clearTimeout(idleTimer);
    idleTimer = undefined;
  }

  /** 会话空闲（没有挂起请求、没显示录制图标）就开始倒计时；期间来了新请求会取消。 */
  function armIdle(): void {
    clearIdle();
    const current = session;
    if (!current || current.pending.size > 0 || indicator) return;
    idleTimer = unref(deps.setTimeout(() => {
      idleTimer = undefined;
      if (session === current && current.pending.size === 0 && !indicator) endSession(current);
    }, NATIVE_IDLE_RELEASE_MS));
  }

  /** 主动结束：先关 stdin 让助手正常退出（会收掉托盘图标），宽限期过了还在才强杀。 */
  function endSession(current: NativeSession): void {
    current.closing = true;
    if (session === current) session = undefined;
    current.lines.close();
    // readline 的 close 会暂停 stdout 并摘掉自己的 data 监听。还有在途的响应（例如停止时正赶上 capture，几 MB 的 base64）
    // 就会把管道塞满，助手卡在写 stdout 上，读不到 stdin 的 EOF，只能等宽限期后被强杀（托盘留残影）。
    // 所以继续把 stdout 读出来丢掉，让助手写完、读到 EOF、自己收掉图标退出。
    current.child.stdout?.resume();
    current.child.stdin?.end();
    if (current.child.exitCode !== null || current.child.signalCode !== null) return;
    const kill = unref(deps.setTimeout(() => current.child.kill(), NATIVE_EXIT_GRACE_MS));
    current.child.once("exit", () => deps.clearTimeout(kill));
  }

  function scheduleIndicatorRestart(): void {
    if (!indicator || restartTimer !== undefined) return;
    const delay = INDICATOR_RESTART_DELAYS_MS[Math.min(restartAttempt, INDICATOR_RESTART_DELAYS_MS.length - 1)];
    restartAttempt += 1;
    restartTimer = unref(deps.setTimeout(() => {
      restartTimer = undefined;
      if (indicator) pushIndicator(indicator).catch(() => undefined);
    }, delay));
  }

  function cancelIndicatorRestart(): void {
    if (restartTimer === undefined) return;
    deps.clearTimeout(restartTimer);
    restartTimer = undefined;
  }

  function startSession(): NativeSession {
    if (session) return session;
    const child = deps.spawnHelper();
    const lines = createInterface({ input: child.stdout! });
    const current: NativeSession = { child, lines, pending: new Map(), startedAt: deps.now(), closing: false };
    session = current;
    lines.on("line", (line) => {
      let message: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        message = parsed as Record<string, unknown>;
      } catch {
        rejectPending(current, new Error("Native helper returned an invalid response."));
        child.kill();
        return;
      }
      if (message.id === undefined && typeof message.event === "string") {
        if (!current.closing) dispatch(message as NativeEvent);
        return;
      }
      const pending = current.pending.get(message.id as number);
      if (!pending) return;
      current.pending.delete(message.id as number);
      if (message.error !== undefined) pending.reject(new Error(String(message.error)));
      else pending.resolve(message.result);
    });
    // 用 on 而不是 once：强杀失败等情况可能再发一次 error，没人接会让整个进程崩掉
    child.on("error", (error) => rejectPending(current, error));
    child.stdin!.on("error", (error) => rejectPending(current, error));
    child.once("exit", (code, signal) => {
      lines.close();
      const wasCurrent = session === current;
      rejectPending(current, new Error(`Native helper exited (${signal ?? code ?? "unknown"}).`));
      if (wasCurrent) clearIdle();
      if (current.closing || !indicator) return;
      // 显示录制图标期间助手没了：引擎会长期运行，必须把图标重新显示出来。
      // 开机通知和提到可见区是一次性的，崩掉的助手可能已经做过（或做到一半）：重新显示只带文案
      if (hasOneShots(indicator)) indicator = indicatorTextOnly(indicator);
      if (deps.now() - current.startedAt >= INDICATOR_STABLE_MS) restartAttempt = 0;
      deps.warn(`原生助手意外退出（${signal ?? code ?? "unknown"}），稍后重新显示录制图标`);
      scheduleIndicatorRestart();
    });
    return current;
  }

  async function call<T>(operation: string, args: Record<string, unknown> = {}): Promise<T> {
    clearIdle();
    const current = startSession();
    const id = ++nextRequestId;
    try {
      return await new Promise<T>((resolve, reject) => {
        current.pending.set(id, { resolve: (value) => resolve(value as T), reject });
        current.child.stdin!.write(`${JSON.stringify({ id, operation, args })}\n`, (error) => {
          if (!error) return;
          current.pending.delete(id);
          reject(error);
        });
      });
    } finally {
      if (session === current && current.pending.size === 0) armIdle();
    }
  }

  function pushIndicator(args: IndicatorArgs): Promise<boolean> {
    const request = call<boolean>("showIndicator", { ...args });
    request.then(
      () => {
        // 助手确认显示了：一次性的要求已经交出去，之后重新显示（崩溃重启）只带文案
        if (indicator === args && hasOneShots(args)) indicator = indicatorTextOnly(args);
      },
      (error) => {
        // 没显示成（例如助手拉不起来）：一次性的要求还没做，重试时照样带上；助手崩了的情况在 exit 里已经去掉了
        if (indicator !== args) return;
        deps.warn("显示录制图标失败，稍后重试", error);
        scheduleIndicatorRestart();
      },
    );
    return request;
  }

  return {
    call,
    showIndicator(args) {
      indicator = args;
      cancelIndicatorRestart();
      restartAttempt = 0;
      clearIdle();
      return pushIndicator(args);
    },
    async hideIndicator() {
      indicator = null;
      cancelIndicatorRestart();
      // 没有助手进程就没有图标，不为了隐藏专门拉起一个
      if (!session) return true;
      return call<boolean>("hideIndicator");
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    running: () => session !== undefined,
    dispose() {
      indicator = null;
      cancelIndicatorRestart();
      clearIdle();
      const current = session;
      if (!current) return;
      rejectPending(current, new Error("Native helper has been disposed."));
      endSession(current);
    },
  };
}

const client = createNativeClient();

/** 原生助手自己的 appId（Windows 是 exe 文件名，macOS 没有 bundle id 时是可执行文件名）。 */
const HELPER_APP_IDS = new Set(["screenmemo-native.exe", "screenmemo-native"]);

/** ScreenMemo 自己的界面在 frontmost 里的 appId；引擎的内置排除名单里有它（engine/config.ts 的 BUILTIN_EXCLUDED）。 */
export function screenMemoAppId(platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? "com.fqyw.screenmemo.desktop" : "screenmemodesktop.exe";
}

/**
 * 前台是原生助手自己时（Windows 上点开录制图标的菜单，助手会把自己的隐藏窗口设成前台；用 Esc 关掉菜单后也还是它），
 * 把它记成 ScreenMemo 自己：录制图标的菜单就是 ScreenMemo 的界面，不该被截成帧、也不该在按应用统计里多出一个内部进程。
 */
export function normalizeFrontmost(app: FrontmostApp, platform: NodeJS.Platform = process.platform): FrontmostApp {
  if (app.appId === null || !HELPER_APP_IDS.has(app.appId.toLowerCase())) return app;
  return { ...app, appId: screenMemoAppId(platform) };
}

export async function frontmost(): Promise<FrontmostApp> {
  return normalizeFrontmost(await client.call<FrontmostApp>("frontmost"));
}

export async function capture(): Promise<{ bytes: Buffer; width: number; height: number }> {
  const result = await client.call<{ bytes: string; width: number; height: number }>("capture");
  return { ...result, bytes: Buffer.from(result.bytes, "base64") };
}

export function screenPermissionGranted(): Promise<boolean> {
  return client.call("screenPermissionGranted");
}

export function requestScreenPermission(): Promise<boolean> {
  return client.call("requestPermission");
}

export function listInstalledApps(): Promise<InstalledApp[]> {
  return client.call("listInstalledApps");
}

export function appIcon(id: string, path: string): Promise<string | null> {
  return client.call("appIcon", { id, path });
}

export function visionRecognize(imagePath: string): Promise<string> {
  return client.call("visionRecognize", { imagePath });
}

/**
 * 显示录制图标（托盘 / 菜单栏），直到 hideIndicator、disposeNative 或进程退出；显示期间助手不做空闲释放，
 * 崩了会自动重新显示（只带文案：开机通知不再弹、不再提到可见区）。
 */
export function showIndicator(args: IndicatorArgs): Promise<boolean> {
  return client.showIndicator(args);
}

export function hideIndicator(): Promise<boolean> {
  return client.hideIndicator();
}

/** 订阅助手主动发来的事件行；返回取消订阅的函数。 */
export function onNativeEvent(listener: NativeEventListener): () => void {
  return client.onEvent(listener);
}

export function disposeNative(): void {
  client.dispose();
}

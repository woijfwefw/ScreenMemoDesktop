/**
 * Native Messaging 宿主的会话逻辑。host.ts 只管进程、stdin / stdout 和定时器，这里不碰进程，方便单测。
 *
 * 一次宿主进程 = 浏览器里一个扩展实例（一个浏览器配置）的一次连接：
 *   hello → welcome（带规则）→ 事件 … → stdin 结束。
 *
 * 什么时候写库：只在「在录制」时（browserPauseReason 为 null）。
 *   - 设置里关了接收（disabled）：hello / disconnect 都不写，照常回 welcome，状态只写进状态文件；
 *   - 引擎心跳过期（paused：停止录制、应用退出）或这个浏览器一定在 excluded_apps 里（app_excluded）：不写事件行；
 *   - 排除了应用时先认出拉起宿主的浏览器进程（host.ts → browser-process.ts，结果从 HostOptions.browserApp / setBrowserApp 来），
 *     认出来了就直接和 excluded_apps 比；认不出时按扩展报的品牌推断（browserAppExclusion）；
 *   - 说不准这个浏览器在不在 excluded_apps 里（认不出进程，而品牌认不出、同品牌的进程只排除了一部分，见 browserAppExclusion）：
 *     照常录制，但只写守卫要用的行（guardRows：没有网址、域名、标题、搜索词、下载），hello 的 detail 和状态文件带 guardOnly，
 *     推给扩展的 policy 是 enabled true、reason guard_only（弹窗、设置页据此说明「不记网页」，不显示成正常在记）。
 *   从「在录制」变成不录制时写一行 disconnect 收尾，detail_json 里带暂停原因 {reason}（真的断开——stdin 结束——不带）；
 *   恢复时换一个新的 session_id 再写 hello，这样数据库里每段会话都有头有尾，对齐时不会把停录之前的标签状态安到之后的帧上。
 *   引擎守卫靠这个原因把暂停前的标签状态留着（只用来拦），直到恢复后扩展补发了 checkpoint。
 *   规则每 5 秒检查一次（tick），每条消息也会检查；有变化立刻推给扩展，扩展从关变开时马上补发 checkpoint。
 *   系统睡过（两次检查之间墙钟走了比心跳过期阈值还久）而醒来时引擎先写了心跳：看起来一直在录制，但睡着时扩展
 *   什么都没发、守卫手里的状态早就过期。照样按暂停（paused）收尾、换新会话，并推一次 enabled false → true，
 *   让扩展马上补发 checkpoint（见 cycleSession）。
 *
 * 状态文件：<数据目录>/browser-host/<source>.status（每个扩展实例一份，多个浏览器不互相覆盖），
 * 另外照旧写 <数据目录>/browser-host.status（开发脚本 register-browser-host.mjs --status 读它）。
 * 启动失败（打不开数据库、Node 没有 node:sqlite）也写进去，然后回一条 error 退出。
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  browserAppExclusion, browserPauseReason, captureIntervalOf, hasExcludedApps, heartbeatStaleAfterMs, readBrowserPolicy, type BrowserPauseReason,
  type BrowserPolicy,
} from "../shared/browser-policy.js";
import { blankRow, browserName, insertRows, rowsFor, sourceId, type EventRow, type SessionContext } from "./record.js";

/** 2：hello / checkpoint 带 incognitoAllowed，标签和导航带 active，policy 带 reason / recordDownloads */
export const HOST_VERSION = 2;
/** 多久检查一次 config.json 和引擎心跳 */
export const POLICY_POLL_MS = 5000;
/** 消息路径上最多每秒重读一次规则（定时器那条路径每次都读） */
const REFRESH_MIN_GAP_MS = 1000;
/** 有新行时状态文件最多每 10 秒重写一次；没有新行时每 30 秒刷新一次 updatedAt，应用据此判断宿主进程还活着 */
const STATUS_MIN_GAP_MS = 10_000;
const STATUS_HEARTBEAT_MS = 30_000;
/** 写库失败（库被长时间锁住）时先留在内存里重试，最多这么多行，再多就丢最早的 */
const PENDING_MAX_ROWS = 2000;
const MAX_EVENTS_PER_MESSAGE = 1000;

export type StartupError = { code: "db_open_failed" | "node_sqlite_missing"; message: string };

/** 只写守卫要用的行时留下的事件：标签 / 窗口 / 焦点的变化（BrowserTimeline 只看这些），出声和下载不留 */
const GUARD_KINDS = new Set(["tab_activated", "tab_updated", "window_focus", "window_removed", "checkpoint", "navigation"]);

/**
 * 说不准这个浏览器在不在 excluded_apps 里（browserAppExclusion 为 some）时落库的行：只留引擎守卫拦截要用的——
 * 标签 / 窗口 id、焦点、是不是排除的网站、是不是无痕；网址、域名、标题、导航来源、搜索词、下载一概不存。
 * 读取端对齐时这些行对不上任何窗口标题，也不会当成网页显示或发给 AI（没有网址和域名），只有对上排除的网站时让那一帧不发。
 */
export function guardRows(rows: readonly EventRow[]): EventRow[] {
  return rows.filter((row) => GUARD_KINDS.has(row.kind)).map((row) => ({
    ...row, url: null, domain: null, title: null, audible: null, transition: null, searchEngine: null, searchQuery: null, detail: null,
  }));
}

/**
 * 发给扩展的 policy.reason：enabled 为 false 时是不记录的原因；enabled 为 true 时可能是 guard_only——在录制，
 * 但说不准这个浏览器在不在 excluded_apps 里，只写守卫要用的行（弹窗据此说明「不记网页」）。0.2.x 扩展只在 enabled 为 false 时看 reason。
 */
export type ExtensionPolicyReason = BrowserPauseReason | "guard_only";

export type ExtensionPolicy = {
  enabled: boolean;
  skipIncognito: boolean;
  /** 只写守卫要用的行时为 false：下载反正不存，扩展也就不必发（弹窗按 guard_only 说明） */
  recordDownloads: boolean;
  reason: ExtensionPolicyReason | null;
};

export type HostStatus = {
  pid: number;
  connected: boolean;
  source: string | null;
  browser: string | null;
  browserVersion: string | null;
  extensionVersion: string | null;
  protocol: number | null;
  hostVersion: number;
  origin: string | null;
  incognitoAllowed: boolean | null;
  downloadsAllowed: boolean | null;
  sessionId: string;
  connectedAt: number | null;
  updatedAt: number;
  lastEventAt: number | null;
  written: number;
  pendingRows: number;
  droppedWhilePaused: number;
  paused: boolean;
  reason: BrowserPauseReason | null;
  /**
   * 在录制，但说不准这个浏览器在不在 excluded_apps 里：只写守卫要用的行（不存网址、标题、搜索词、下载，见 guardRows）。
   * paused 为 false、reason 为 null；设置页按它显示「不记网页 / 已排除」，不显示「已连接」（browser-integration.ts browserState）。
   */
  guardOnly: boolean;
  error: string | null;
  errorCode: string | null;
  errorAt: number | null;
  /** 跳过的超长 / 坏掉的消息（host.ts 记）：只计数、记最近一次的时间，不算错误；设置页按它显示一段时间的本地化提示 */
  skippedMessages: number;
  skippedAt: number | null;
  /** 这个宿主会检查「设置 › 浏览器」的断开标记（browser-host/revoked.json），设置页断开时等它确认 */
  revocable: boolean;
  /** 因为在「设置 › 浏览器」里断开而退出（见 revocation.ts） */
  revoked: boolean;
};

export type HostOptions = {
  dataDir: string;
  /** null = 启动时打不开数据库（startupError 说明原因） */
  db: DatabaseSync | null;
  startupError?: StartupError | null;
  send: (message: unknown) => void;
  now?: () => number;
  pid?: number;
  /** 浏览器传来的扩展 origin（chrome-extension://<id>/），只用于诊断 */
  origin?: string | null;
  deviceId?: string | null;
  env?: Record<string, string | undefined>;
  log?: (...args: unknown[]) => void;
  /** 宿主所在的平台（excluded_apps 按 exe 名还是 bundle id 比），默认 process.platform */
  platform?: string;
  /**
   * 拉起宿主的浏览器进程（browser-process.ts：Windows 是 exe 名，macOS 是 bundle id）：认出来了就直接和 excluded_apps 比
   * （browserAppExclusion）。undefined = 还没查；null = 查不到（按扩展报的品牌推断）。之后查到了用 setBrowserApp 告诉会话
   */
  browserApp?: string | null;
  /** 还没查过浏览器进程、而 excluded_apps 不为空时调一次（host.ts 去查，查到后调 setBrowserApp）；不给就不查 */
  requestBrowserApp?: () => void;
};

type Pending = { rows: EventRow[]; now: number; ctx: SessionContext };

const isObject = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const bool = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
const shortText = (value: unknown, max: number): string | null => (typeof value === "string" && value ? value.slice(0, max) : null);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** 先写临时文件再改名，应用读的时候不会读到半份 JSON；改名失败（文件正被读）就直接覆盖 */
function writeAtomic(path: string, text: string, pid: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${pid}.tmp`;
  writeFileSync(temp, text);
  try {
    renameSync(temp, path);
  } catch {
    writeFileSync(path, text);
    rmSync(temp, { force: true });
  }
}

export class HostSession {
  readonly ctx: SessionContext;
  private readonly dir: string;
  private readonly db: DatabaseSync | null;
  private readonly startupError: StartupError | null;
  private readonly sendRaw: (message: unknown) => void;
  private readonly now: () => number;
  private readonly pid: number;
  private readonly origin: string | null;
  private readonly env: Record<string, string | undefined>;
  private readonly log: (...args: unknown[]) => void;
  private readonly platform: string;
  private browserApp: string | null | undefined;
  private readonly requestBrowserApp: (() => void) | null;
  private browserAppRequested = false;

  private configStamp = "";
  private config: Record<string, unknown> = {};
  private policy: BrowserPolicy = readBrowserPolicy({});
  private reason: BrowserPauseReason | null = "paused";
  /** 按现在的规则，录制时该不该只写守卫要用的行（browserAppExclusion 为 some） */
  private wantGuardOnly = false;
  /** 当前会话是不是只写守卫要用的行；没在录制时为 false。变了就换会话（见 sync） */
  private guardOnly = false;
  private refreshedAt = -Infinity;

  private helloSeen = false;
  private fatal = false;
  private connected = false;
  private closed = false;
  /** 现在是不是在录制（写事件行） */
  private recording = false;
  /** 这个 session_id 的 hello 行已经写了（之后要写 disconnect 收尾） */
  private helloRowWritten = false;
  private sessionsStarted = 0;
  private hello: { protocol: number | null; browserVersion: string | null; extensionVersion: string | null; platform: string | null } = {
    protocol: null, browserVersion: null, extensionVersion: null, platform: null,
  };
  private incognitoAllowed: boolean | null = null;
  private downloadsAllowed: boolean | null = null;
  private connectedAt: number | null = null;
  private written = 0;
  private lastEventAt: number | null = null;
  private droppedWhilePaused = 0;
  private lastSentPolicy = "";
  private statusWrittenAt = -Infinity;
  private error: string | null = null;
  private errorCode: string | null = null;
  private errorAt: number | null = null;
  private skippedMessages = 0;
  private skippedAt: number | null = null;
  private revoked = false;
  private pending: Pending[] = [];
  /** 上一次 tick / 收到消息的墙钟时间 */
  private activeAt: number | null = null;
  /** 两次之间隔得比心跳过期阈值还久（宿主进程被挂起过：系统睡眠），下一次 sync 处理（见 cycleSession） */
  private slept = false;

  constructor(options: HostOptions) {
    this.dir = options.dataDir;
    this.db = options.db;
    this.startupError = options.startupError ?? null;
    this.sendRaw = options.send;
    this.now = options.now ?? Date.now;
    this.pid = options.pid ?? process.pid;
    this.origin = options.origin ?? null;
    this.env = options.env ?? process.env;
    this.log = options.log ?? ((...args: unknown[]) => console.error(...args));
    this.platform = options.platform ?? process.platform;
    this.browserApp = options.browserApp;
    this.requestBrowserApp = options.requestBrowserApp ?? null;
    this.browserAppRequested = options.browserApp !== undefined;
    this.ctx = { deviceId: options.deviceId ?? null, source: "", sessionId: randomUUID(), browser: null };
  }

  /** 一条扩展消息。返回 "exit" 表示宿主应当退出（启动失败，已经回过 error）。 */
  handle(raw: unknown): "exit" | undefined {
    if (this.closed || !isObject(raw)) return undefined;
    const now = this.now();
    this.noteActive(now);
    if (raw.type === "hello") return this.onHello(raw, now);
    if (raw.type === "ping") {
      this.send({ type: "pong", ts: now });
      return undefined;
    }
    if (!this.helloSeen || this.fatal) return undefined;
    if (raw.type === "state") {
      this.noteExtensionState(raw, now);
      return undefined;
    }
    const events: unknown[] = raw.type === "event" ? [raw.event] : raw.type === "batch" && Array.isArray(raw.events) ? raw.events.slice(0, MAX_EVENTS_PER_MESSAGE) : [];
    if (events.length === 0) return undefined;
    for (const event of events) if (isObject(event) && event.kind === "checkpoint") this.noteExtensionState(event, now);
    this.sync(now, false);
    if (!this.recording) {
      this.droppedWhilePaused += events.length;
      this.writeStatus(now);
      return undefined;
    }
    const all = events.flatMap((event) => rowsFor(event, this.policy, now));
    const rows = this.guardOnly ? guardRows(all) : all;
    if (rows.length > 0) this.write(rows, now);
    this.writeStatus(now);
    return undefined;
  }

  /** 定时器：重读规则（有变化立刻推送），重试没写进去的行，刷新状态文件 */
  tick(): void {
    if (this.closed) return;
    const now = this.now();
    this.noteActive(now);
    this.sync(now, true);
    if (this.pending.length > 0) this.flush(now);
    if (this.helloSeen && now - this.statusWrittenAt >= STATUS_HEARTBEAT_MS) this.writeStatus(now, true);
  }

  /** stdin 结束 / 出错：在录制就写 disconnect 收尾，状态文件标成未连接（库由调用方关闭） */
  shutdown(): void {
    if (this.closed) return;
    const now = this.now();
    if (this.helloSeen && !this.fatal) {
      this.sync(now, true, false);
      if (this.recording && this.helloRowWritten) this.write([blankRow(now, "disconnect")], now);
      else if (this.pending.length > 0) this.flush(now);
    }
    this.closed = true;
    this.connected = false;
    this.writeStatus(now, true);
  }

  /** 宿主自己出了意外（未捕获的异常）：记进状态文件，随后的 shutdown 会写出去 */
  noteError(code: string, text: string): void {
    this.setError(code, text.slice(0, 500), this.now());
  }

  /** host.ts：跳过了一条超长或坏掉的消息。连接和写库都正常，不当成「最近错误」，只计数（状态文件立刻更新） */
  noteSkipped(): void {
    const now = this.now();
    this.skippedMessages += 1;
    this.skippedAt = now;
    this.writeStatus(now, true);
  }

  /** host.ts：这个浏览器在「设置 › 浏览器」里被断开了，随后的 shutdown 把它写进状态文件 */
  noteRevoked(): void {
    this.revoked = true;
  }

  /**
   * host.ts：hello 来的时候这个浏览器已经在设置里断开了（复审 host-ext#2）。不开会话、不写库，只在这个来源的状态文件里
   * 记下「断开过、没连着」（在原来的内容上改，扩展版本、最近活动这些留着），引擎守卫和设置页据此知道它不会再来。
   * 之后的 shutdown 什么都不做。
   */
  noteRevokedHello(raw: unknown): void {
    if (this.helloSeen || this.closed) return;
    this.revoked = true;
    this.closed = true;
    this.connected = false;
    const source = isObject(raw) ? sourceId(raw.source) : null;
    if (!source || source.startsWith("anon-")) return;
    const now = this.now();
    const path = join(this.dir, "browser-host", `${source}.status`);
    let previous: Record<string, unknown> = {};
    try {
      const value: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (isObject(value)) previous = value;
    } catch {
      // 没有旧的状态文件（从没连上过）或读不懂：只写这几项
    }
    const m = raw as Record<string, unknown>;
    const status = {
      ...previous,
      pid: this.pid,
      connected: false,
      source,
      browser: browserName(m.browser) ?? (typeof previous.browser === "string" ? previous.browser : null),
      hostVersion: HOST_VERSION,
      updatedAt: now,
      paused: false,
      reason: null,
      revocable: true,
      revoked: true,
    };
    try {
      writeAtomic(path, JSON.stringify(status), this.pid);
    } catch (error) {
      this.log("写入宿主状态文件失败", path, error);
    }
  }

  /**
   * host.ts 查到了拉起宿主的浏览器进程（见 HostOptions.browserApp）：重新判断 excluded_apps，结果变了（该停记、该只写守卫的行、
   * 或者可以照常记了）就和改了设置一样换会话、推规则。
   */
  setBrowserApp(app: string | null): void {
    this.browserAppRequested = true;
    if (this.browserApp === app || this.closed) {
      this.browserApp = app;
      return;
    }
    this.browserApp = app;
    this.sync(this.now(), true);
  }

  /**
   * 发给扩展的规则（不含排除清单：扩展不需要知道，也就不会被别的页面读到）。
   * 只写守卫要用的行时 enabled 仍为 true（扩展照常发标签和焦点，守卫靠它拦），reason 为 guard_only，弹窗据此说明不记网页。
   */
  extensionPolicy(): ExtensionPolicy {
    const guardOnly = this.reason === null && this.guardOnly;
    return {
      enabled: this.reason === null,
      skipIncognito: this.policy.skipIncognito,
      recordDownloads: this.policy.recordDownloads && !guardOnly,
      reason: this.reason ?? (guardOnly ? "guard_only" : null),
    };
  }

  status(now = this.now()): HostStatus {
    return {
      pid: this.pid,
      connected: this.connected,
      source: this.ctx.source || null,
      browser: this.ctx.browser,
      browserVersion: this.hello.browserVersion,
      extensionVersion: this.hello.extensionVersion,
      protocol: this.hello.protocol,
      hostVersion: HOST_VERSION,
      origin: this.origin,
      incognitoAllowed: this.incognitoAllowed,
      downloadsAllowed: this.downloadsAllowed,
      sessionId: this.ctx.sessionId,
      connectedAt: this.connectedAt,
      updatedAt: now,
      lastEventAt: this.lastEventAt,
      written: this.written,
      pendingRows: this.pending.reduce((sum, p) => sum + p.rows.length, 0),
      droppedWhilePaused: this.droppedWhilePaused,
      paused: !this.fatal && this.reason !== null,
      reason: this.fatal ? null : this.reason,
      guardOnly: this.guardOnly,
      error: this.error,
      errorCode: this.errorCode,
      errorAt: this.errorAt,
      skippedMessages: this.skippedMessages,
      skippedAt: this.skippedAt,
      revocable: true,
      revoked: this.revoked,
    };
  }

  /** 状态文件路径；anon- 来源（扩展没给合规的实例 id）不单独建文件，免得越积越多 */
  statusPaths(): string[] {
    const paths = [join(this.dir, "browser-host.status")];
    if (this.ctx.source && !this.ctx.source.startsWith("anon-")) paths.push(join(this.dir, "browser-host", `${this.ctx.source}.status`));
    return paths;
  }

  private send(value: unknown): void {
    try {
      this.sendRaw(value);
    } catch (error) {
      this.log("回复扩展失败", error);
    }
  }

  private onHello(m: Record<string, any>, now: number): "exit" | undefined {
    if (this.helloSeen) return undefined;
    this.helloSeen = true;
    this.slept = false;
    this.connected = true;
    this.connectedAt = now;
    this.ctx.source = sourceId(m.source) ?? `anon-${this.ctx.sessionId}`;
    this.ctx.browser = browserName(m.browser);
    this.hello = {
      protocol: typeof m.v === "number" && Number.isInteger(m.v) ? m.v : null,
      browserVersion: shortText(m.browserVersion, 40),
      extensionVersion: shortText(m.extensionVersion, 40),
      platform: shortText(m.platform, 20),
    };
    this.incognitoAllowed = bool(m.incognitoAllowed);
    this.downloadsAllowed = bool(m.downloadsAllowed);
    if (this.startupError || !this.db) {
      const failure = this.startupError ?? { code: "db_open_failed" as const, message: "database not open" };
      this.fatal = true;
      this.connected = false;
      this.setError(failure.code, failure.message, now);
      this.writeStatus(now, true);
      this.send({ type: "error", code: failure.code, message: failure.message, fatal: true });
      return "exit";
    }
    this.refresh(now);
    this.recording = this.reason === null;
    this.guardOnly = this.recording && this.wantGuardOnly;
    if (this.recording) this.beginSession(now);
    const policy = this.extensionPolicy();
    this.lastSentPolicy = JSON.stringify(policy);
    this.send({ type: "welcome", v: HOST_VERSION, sessionId: this.ctx.sessionId, policy });
    this.writeStatus(now, true);
    return undefined;
  }

  /** hello / checkpoint / state 里扩展报的权限状态（无痕访问、下载权限），变了就更新状态文件 */
  private noteExtensionState(m: Record<string, any>, now: number): void {
    const incognito = bool(m.incognitoAllowed);
    const downloads = bool(m.downloadsAllowed);
    let changed = false;
    if (incognito !== null && incognito !== this.incognitoAllowed) {
      this.incognitoAllowed = incognito;
      changed = true;
    }
    if (downloads !== null && downloads !== this.downloadsAllowed) {
      this.downloadsAllowed = downloads;
      changed = true;
    }
    if (changed) this.writeStatus(now, true);
  }

  /** 重读 config.json（按 mtime + size 判断有没有变）和 engine.heartbeat，算出现在该不该写 */
  private refresh(now: number): void {
    this.refreshedAt = now;
    const path = join(this.dir, "config.json");
    let stamp: string;
    try {
      const stat = statSync(path, { bigint: true });
      stamp = `${stat.mtimeNs}:${stat.size}`;
    } catch (error) {
      stamp = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : this.configStamp;
    }
    if (stamp !== this.configStamp) {
      try {
        const value = stamp === "missing" ? {} : JSON.parse(readFileSync(path, "utf8"));
        this.config = isObject(value) ? value : {};
        this.policy = readBrowserPolicy(this.config);
        this.configStamp = stamp;
      } catch (error) {
        // 写到一半的配置：沿用上一份（下次再读）
        this.log("读取 config.json 失败，沿用上一份规则", error);
      }
    }
    // 排除了应用、还没查过拉起宿主的是哪个浏览器进程：查一次（host.ts 异步去查，查到后调 setBrowserApp）；在那之前按品牌推断
    if (!this.browserAppRequested && this.requestBrowserApp && hasExcludedApps(this.config)) {
      this.browserAppRequested = true;
      this.requestBrowserApp();
    }
    const app = this.browserApp;
    this.reason = browserPauseReason({
      config: this.config, policy: this.policy, browser: this.ctx.browser, heartbeatAt: this.heartbeatAt(), now, env: this.env, platform: this.platform, app,
    });
    this.wantGuardOnly = browserAppExclusion(this.config, this.ctx.browser, this.platform, app) === "some";
  }

  /** engine.heartbeat 里的时间；内容读不出数字（正好在写）就用文件修改时间；没有文件为 null */
  private heartbeatAt(): number | null {
    const path = join(this.dir, "engine.heartbeat");
    try {
      const value = readFileSync(path, "utf8").trim();
      if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
      return statSync(path).mtimeMs;
    } catch {
      return null;
    }
  }

  /** 记下这次 tick / 消息的墙钟时间；离上一次比心跳过期阈值还久，说明宿主进程被挂起过（系统睡眠） */
  private noteActive(now: number): void {
    const gap = heartbeatStaleAfterMs(captureIntervalOf(this.config, this.env));
    if (this.activeAt !== null && now - this.activeAt > gap) this.slept = true;
    this.activeAt = now;
  }

  /** 重读规则，处理「开始 / 停止录制」的切换，规则变了就推给扩展 */
  private sync(now: number, force: boolean, push = true): void {
    if (force || this.slept || now - this.refreshedAt >= REFRESH_MIN_GAP_MS) this.refresh(now);
    if (!this.helloSeen || this.fatal) return;
    const recording = this.reason === null;
    const guardOnly = recording && this.wantGuardOnly;
    const slept = push && this.slept;
    if (push) this.slept = false;
    if (recording !== this.recording) {
      this.recording = recording;
      this.guardOnly = guardOnly;
      if (recording) this.beginSession(now);
      else this.endSession(now);
      this.writeStatus(now, true);
    } else if (recording && push && (slept || guardOnly !== this.guardOnly)) {
      // 睡过；或者改了 excluded_apps，「只写守卫要用的行」开了 / 关了：换会话，扩展补发的状态按新的写法落库
      this.guardOnly = guardOnly;
      this.cycleSession(now);
    }
    if (push) this.pushPolicy();
  }

  /**
   * 系统睡过、醒来时引擎先写了心跳（宿主先检查的话心跳已经过期，走的是普通的暂停 → 恢复）：
   * 看起来一直在录制，可睡着时扩展什么都没发，引擎守卫手里是睡前的状态。按暂停收尾、换新会话（守卫把睡前的焦点标签
   * 留着只拦不放，等新会话报了状态），再推一次 enabled false → true：扩展从关变开时马上补发 checkpoint，
   * 不用等它自己 5 分钟一次的定时器（睡眠期间那个定时器也不走）。
   * 「只写守卫要用的行」开关变了也这样换：旧会话里按旧写法存的标题不会留到新会话，新会话马上有一份按新写法存的状态。
   */
  private cycleSession(now: number): void {
    this.endSession(now, "paused");
    this.beginSession(now);
    this.writeStatus(now, true);
    this.send({ type: "policy", policy: { ...this.extensionPolicy(), enabled: false, reason: "paused" } });
    // 下面的 pushPolicy 一定再推一次当前的（enabled: true）
    this.lastSentPolicy = "";
  }

  private pushPolicy(): void {
    const policy = this.extensionPolicy();
    const text = JSON.stringify(policy);
    if (text === this.lastSentPolicy) return;
    this.lastSentPolicy = text;
    this.send({ type: "policy", policy });
  }

  private beginSession(now: number): void {
    if (this.sessionsStarted > 0) this.ctx.sessionId = randomUUID();
    this.sessionsStarted += 1;
    this.write([{
      ...blankRow(now, "hello"),
      detail: {
        hostVersion: HOST_VERSION,
        protocol: this.hello.protocol,
        origin: this.origin,
        browserVersion: this.hello.browserVersion,
        extensionVersion: this.hello.extensionVersion,
        platform: this.hello.platform,
        incognitoAllowed: this.incognitoAllowed,
        ...(this.guardOnly ? { guardOnly: true } : {}),
      },
    }], now);
    this.helloRowWritten = true;
  }

  /** 因为暂停（关了接收、停止录制、浏览器被排除、系统睡过）收尾：disconnect 带上原因，和浏览器关闭的 disconnect 区分开 */
  private endSession(now: number, reason: BrowserPauseReason | null = this.reason): void {
    if (this.helloRowWritten) this.write([{ ...blankRow(now, "disconnect"), detail: reason ? { reason } : null }], now);
    this.helloRowWritten = false;
  }

  private write(rows: EventRow[], now: number): void {
    this.pending.push({ rows, now, ctx: { ...this.ctx } });
    let total = this.pending.reduce((sum, p) => sum + p.rows.length, 0);
    while (total > PENDING_MAX_ROWS && this.pending.length > 1) {
      total -= this.pending.shift()!.rows.length;
      this.log("浏览器事件积压过多，丢弃最早的一批");
    }
    this.flush(now);
  }

  /** 按顺序把积压的行写进库；遇到失败停下，留到下次（下一条消息或 5 秒后的 tick）再试 */
  private flush(now: number): void {
    if (!this.db) return;
    while (this.pending.length > 0) {
      const next = this.pending[0];
      try {
        this.written += insertRows(this.db, next.ctx, next.rows, next.now);
      } catch (error) {
        this.setError("write_failed", message(error).slice(0, 500), now);
        this.log("写入浏览器事件失败，稍后重试", error);
        this.writeStatus(now, true);
        return;
      }
      this.pending.shift();
      if (next.rows.some((row) => row.kind !== "hello" && row.kind !== "disconnect")) this.lastEventAt = next.now;
      if (this.errorCode === "write_failed") this.setError(null, null, now);
    }
  }

  private setError(code: string | null, text: string | null, now: number): void {
    this.errorCode = code;
    this.error = text;
    this.errorAt = code === null ? null : now;
  }

  private writeStatus(now: number, force = false): void {
    if (!this.helloSeen) return;
    if (!force && now - this.statusWrittenAt < STATUS_MIN_GAP_MS) return;
    this.statusWrittenAt = now;
    const text = JSON.stringify(this.status(now));
    for (const path of this.statusPaths()) {
      try {
        writeAtomic(path, text, this.pid);
      } catch (error) {
        this.log("写入宿主状态文件失败", path, error);
      }
    }
  }
}

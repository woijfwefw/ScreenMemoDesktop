/**
 * 采集引擎的浏览器守卫：前台是浏览器、而当前标签属于排除的域名或无痕窗口时，这一帧不截。
 *
 * 宿主（另一个进程）把扩展事件实时写进 browser_events；引擎每轮截图前按 id 增量读新行、喂给和数据层同一个
 * BrowserTimeline 状态机。判断顺序：
 *   1. 窗口标题对上某个活动标签 → 按那个标签判断（它的域名现在在不在排除清单里、是不是无痕）；
 *   2. 对不上（排除 / 无痕的标签不存标题，本来就对不上）→ 看有焦点窗口的活动标签，敏感就不截；
 *   3. 扩展数据说明不了前台窗口（没有在线会话；或者在线会话都不知道焦点在哪个它看得见的窗口——扩展没获准进入
 *      InPrivate 窗口时就是这样）→ 按窗口标题认 Edge 的 InPrivate 窗口（见 privateWindowTitle，只认很确定的写法）。
 * 截图要花几百毫秒，期间可能切了标签：截完再读一次新事件和前台窗口，变成敏感页面就丢掉这一帧。
 * 没装扩展、浏览器不在前台、会话已经断开时放行（标题兜底除外），和没有这个功能时一样。
 *
 * 读库失败：按退避间隔（1 秒起翻倍，最长 30 秒）重试，不会永久失效。失败期间沿用最后读到的状态（会话超过 STALE_MS
 * 没有新事件就自然失效）；刚启动就读不了时没有状态，只剩标题兜底。
 * 关掉「接收浏览器扩展的网页记录」（browser_extension_enabled = false）时守卫什么都不做：不读库、不拦截、不按标题兜底。
 *
 * 状态写到 <数据目录>/browser-guard.status（设置页「浏览器」读它提示排除规则是否生效）：
 *   {failed, error, lastEventAt, live, updatedAt}；状态变了立即写，没变时每 30 秒刷新一次 updatedAt。
 * 状态里只有时间和错误信息，不含网址、域名、标题。
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import {
  BROWSER_EVENT_COLS,
  BrowserTimeline,
  LOOKBACK_MS,
  STALE_MS,
  browserEventFromRow,
  browserFamilyOf,
  normalizeTitle,
  type BrowserEvent,
  type TabState,
} from "../shared/browser-align.js";
import type { BrowserPolicy } from "../shared/browser-policy.js";
import { domainMatches } from "../shared/browser-url.js";

type Frontmost = { appId: string | null; windowTitle: string | null };

/** 守卫只看这三个键（新加的搜索词、下载、网址精细度只影响宿主写什么） */
export type GuardPolicy = Pick<BrowserPolicy, "enabled" | "skipIncognito" | "excludedDomains">;

/** 为什么不截：excluded = 排除的网站；incognito = 扩展看得见的无痕窗口；private_title = 按窗口标题认出的 InPrivate 窗口 */
export type GuardReason = "excluded" | "incognito" | "private_title";

/** browser-guard.status 的内容（接口约定，字段不要随意增减） */
export type GuardStatus = {
  /** 最近一次读 browser_events 失败、还没恢复 */
  failed: boolean;
  /** 失败时的错误信息；正常时为 null */
  error: string | null;
  /** 最近处理的事件时间（扩展时间 ts）；还没读到任何事件为 null */
  lastEventAt: number | null;
  /** 有没有在线的扩展会话（没断开、STALE_MS 内有事件） */
  live: boolean;
  updatedAt: number;
};

export type GuardOptions = {
  /** browser-guard.status 的路径；不给就不写（测试） */
  statusPath?: string | null;
  /** 第一次读之前的策略：关掉了接收就不读库 */
  policy?: GuardPolicy;
};

const BATCH = 2000;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
const STATUS_HEARTBEAT_MS = 30_000;
const PRUNE_EVERY_MS = 60_000;
const ERROR_MAX = 300;

/**
 * Edge（Windows）给 InPrivate 窗口的标题是「<页面> - [InPrivate] - Microsoft​ Edge」：本该放配置名的位置换成带方括号的
 * 标记（多个标签时 <页面> 是「X 和另外 N 个页面」，Microsoft 后面有个零宽空格，normalizeTitle 会去掉）。
 * 标记词和分隔符随界面语言变：绝大多数语言保留「InPrivate」，也有「In Private」，芬兰语等用 en dash。只认这几种写法——
 * 把标记翻成别的词的语言认不出来，宁可漏掉（漏掉 = 照常截图，和没有这个兜底时一样），也不把普通窗口当成 InPrivate：
 *   - 标记必须紧挨在浏览器名前面（浏览器自己加的那一段），页面标题里出现「InPrivate」不算；
 *   - 必须带方括号：多配置时普通窗口的这一段是配置名，配置名恰好叫 InPrivate 也不会误认；
 *   - Guest 窗口的「[Guest]」不是无痕，不认。
 * Chrome / Brave 等的无痕窗口标题和普通窗口一样（「<页面> - Google Chrome」，没有任何标记），没法从标题认出来；
 * macOS 上窗口标题不带浏览器名，也不认。
 */
const EDGE_PRIVATE_TITLE = /(?:^|\s[-–—]\s)\[\s?in\s?private\s?\]\s?[-–—]\s?microsoft\s?edge(?:\s(?:beta|dev|canary))?$/u;

/** 前台窗口标题是不是 Edge 的 InPrivate 窗口（保守：拿不准就返回 false） */
export function privateWindowTitle(appId: string | null, windowTitle: string | null): boolean {
  if (browserFamilyOf(appId) !== "edge") return false;
  return EDGE_PRIVATE_TITLE.test(normalizeTitle(windowTitle));
}

/** 只为状态里的 live 记会话：规则和 BrowserTimeline 一样（hello 结束同一来源的旧会话，disconnect 结束本会话） */
type SessionSeen = { source: string; lastAt: number; ended: boolean };

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, " ").trim().slice(0, ERROR_MAX) || "unknown error";
}

/** 先写临时文件再改名，设置页读的时候不会读到半份 JSON；改名失败（文件正被读）就直接覆盖 */
function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  try {
    renameSync(temp, path);
  } catch {
    writeFileSync(path, text);
    try { rmSync(temp, { force: true }); } catch { /* 临时文件删不掉不要紧，下次同名覆盖 */ }
  }
}

export class BrowserGuard {
  private readonly db: DatabaseSync;
  private readonly statusPath: string | null;
  private timeline = new BrowserTimeline();
  private readonly sessions = new Map<string, SessionSeen>();
  private next: StatementSync | null = null;
  /** 已处理到的 id；null = 还没定位（刚启动、关过接收，或者定位时读库失败） */
  private lastId: number | null = null;
  private lastEventAt: number | null = null;
  private prunedAt = 0;
  private failure: { message: string; attempts: number; retryAt: number } | null = null;
  private statusKey = "";
  private statusAt = -Infinity;
  private statusWarned = false;

  constructor(db: DatabaseSync, now = Date.now(), options: GuardOptions = {}) {
    this.db = db;
    this.statusPath = options.statusPath ?? null;
    this.poll(now, options.policy);
  }

  /** 读进新事件（读库失败时按退避间隔重试，从不抛错）；顺带刷新状态文件。policy 不给时按开启处理。 */
  poll(now = Date.now(), policy?: GuardPolicy): void {
    // 时钟往回拨时 retryAt 可能远在未来：超过最长退避就当到点了
    const due = !this.failure || now >= this.failure.retryAt || this.failure.retryAt - now > RETRY_MAX_MS;
    if (policy && !policy.enabled) this.suspend();
    else if (due) this.read(now);
    this.writeStatus(now);
  }

  /** 前台窗口为什么不该截；该截返回 null */
  verdict(app: Frontmost, policy: GuardPolicy, now = Date.now()): GuardReason | null {
    if (!policy.enabled || !browserFamilyOf(app.appId)) return null;
    const reason = (tab: TabState): GuardReason | null => {
      if (tab.excluded || domainMatches(tab.domain, policy.excludedDomains)) return "excluded";
      return tab.incognito && policy.skipIncognito ? "incognito" : null;
    };
    const match = this.timeline.match(app, now);
    // 标题对上了扩展看得见的标签：以扩展为准（包括它说是普通页面的时候）
    if (match) return reason(match);
    const focused = this.timeline.focusedTabs(app.appId, now);
    for (const tab of focused) {
      const r = reason(tab);
      if (r) return r;
    }
    // 扩展不知道焦点在哪个它看得见的窗口：才按标题兜底
    if (focused.length === 0 && policy.skipIncognito && privateWindowTitle(app.appId, app.windowTitle)) return "private_title";
    return null;
  }

  /** 前台窗口是不是一个不该截的浏览器页面 */
  blocks(app: Frontmost, policy: GuardPolicy, now = Date.now()): boolean {
    return this.verdict(app, policy, now) !== null;
  }

  /** 前台是浏览器：截完图要再核对一次（期间可能切到了排除的页面） */
  covers(app: Frontmost, policy: GuardPolicy): boolean {
    return policy.enabled && browserFamilyOf(app.appId) !== null;
  }

  status(now = Date.now()): GuardStatus {
    return {
      failed: this.failure !== null,
      error: this.failure?.message ?? null,
      lastEventAt: this.lastEventAt,
      live: this.live(now),
      updatedAt: now,
    };
  }

  private read(now: number): void {
    try {
      if (this.lastId === null) this.lastId = this.position(now);
      const next: StatementSync = this.next ??= this.db.prepare(
        `SELECT ${BROWSER_EVENT_COLS} FROM browser_events WHERE id > ? AND kind <> 'download' ORDER BY id LIMIT ${BATCH}`,
      );
      for (;;) {
        const rows: Record<string, unknown>[] = next.all(this.lastId);
        if (rows.length === 0) break;
        // 同一批里按时间应用：扩展补发的排队事件时间更早
        const events: BrowserEvent[] = rows.map(browserEventFromRow).sort((a, b) => a.ts - b.ts || (a.id ?? 0) - (b.id ?? 0));
        for (const event of events) this.apply(event);
        // 每批应用完才前移：中途读失败时下次从这一批重读
        this.lastId = Number(rows[rows.length - 1].id);
        if (rows.length < BATCH) break;
      }
      if (now - this.prunedAt > PRUNE_EVERY_MS || now < this.prunedAt) {
        this.prune(now);
        this.prunedAt = now;
      }
      if (this.failure) {
        console.info("浏览器事件恢复读取，排除规则重新生效", { attempts: this.failure.attempts });
        this.failure = null;
      }
    } catch (error) {
      // 语句可能已经失效（表被重建、连接出错）：下次重新准备
      this.next = null;
      const attempts = (this.failure?.attempts ?? 0) + 1;
      const message = errorText(error);
      const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 10));
      if (attempts === 1 || message !== this.failure?.message) {
        console.warn("读取 browser_events 失败，浏览器排除规则暂不生效，稍后重试", { attempts, retryInMs: delay }, error);
      }
      this.failure = { message, attempts, retryAt: now + delay };
    }
  }

  /** 从最近 LOOKBACK_MS 的事件重放起（扩展每 5 分钟发一次全量 checkpoint）；没有就从表尾开始 */
  private position(now: number): number {
    const start = this.db.prepare("SELECT coalesce(min(id), 0) AS id FROM browser_events WHERE ts >= ?").get(now - LOOKBACK_MS);
    const first = Number(start?.id ?? 0);
    const max = Number(this.db.prepare("SELECT coalesce(max(id), 0) AS id FROM browser_events").get()?.id ?? 0);
    return first > 0 ? first - 1 : max;
  }

  private apply(event: BrowserEvent): void {
    this.timeline.apply(event);
    if (event.kind === "hello") {
      for (const [id, s] of this.sessions) if (s.source === event.source && id !== event.sessionId) s.ended = true;
    }
    let seen = this.sessions.get(event.sessionId);
    if (!seen) {
      seen = { source: event.source, lastAt: event.ts, ended: false };
      this.sessions.set(event.sessionId, seen);
    }
    seen.lastAt = Math.max(seen.lastAt, event.ts);
    if (event.kind === "disconnect") seen.ended = true;
    this.lastEventAt = Math.max(this.lastEventAt ?? event.ts, event.ts);
  }

  private live(now: number): boolean {
    for (const s of this.sessions.values()) if (!s.ended && now - s.lastAt <= STALE_MS) return true;
    return false;
  }

  private prune(now: number): void {
    this.timeline.prune(now);
    for (const [id, s] of this.sessions) if (s.ended || now - s.lastAt > STALE_MS * 4) this.sessions.delete(id);
  }

  /** 关掉了接收：丢掉全部状态；重新打开时和刚启动一样从最近的事件重放 */
  private suspend(): void {
    if (this.lastId === null && this.failure === null && this.sessions.size === 0) return;
    this.timeline = new BrowserTimeline();
    this.sessions.clear();
    this.next = null;
    this.lastId = null;
    this.lastEventAt = null;
    this.failure = null;
  }

  private writeStatus(now: number): void {
    if (!this.statusPath) return;
    const status = this.status(now);
    const key = `${status.failed}|${status.error}|${status.live}`;
    if (key === this.statusKey && now >= this.statusAt && now - this.statusAt < STATUS_HEARTBEAT_MS) return;
    try {
      writeAtomic(this.statusPath, JSON.stringify(status));
      this.statusKey = key;
      this.statusAt = now;
      this.statusWarned = false;
    } catch (error) {
      if (!this.statusWarned) console.warn("写入浏览器守卫状态失败", error);
      this.statusWarned = true;
    }
  }
}

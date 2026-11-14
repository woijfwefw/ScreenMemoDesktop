/**
 * 采集引擎的浏览器守卫：前台是浏览器、而当前标签属于排除的域名或无痕窗口时，这一帧不截。
 *
 * 宿主（另一个进程）把扩展事件实时写进 browser_events；引擎每轮截图前按 id 增量读新行、喂给和数据层同一个
 * BrowserTimeline 状态机。判断顺序：
 *   1. 窗口标题对上某个活动标签 → 按那个标签判断（它的域名现在在不在排除清单里、是不是无痕）；
 *   2. 对不上（排除 / 无痕的标签不存标题，本来就对不上）→ 看有焦点窗口的活动标签，敏感就不截。
 * 截图要花几百毫秒，期间可能切了标签：截完再读一次新事件和前台窗口，变成敏感页面就丢掉这一帧。
 * 没装扩展、浏览器不在前台、会话已经断开时一律放行，和没有这个功能时一样。
 */
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { BROWSER_EVENT_COLS, BrowserTimeline, LOOKBACK_MS, browserEventFromRow, browserFamilyOf, type TabState } from "../shared/browser-align.js";
import type { BrowserPolicy } from "../shared/browser-policy.js";
import { domainMatches } from "../shared/browser-url.js";

type Frontmost = { appId: string | null; windowTitle: string | null };

const BATCH = 2000;

export class BrowserGuard {
  private readonly timeline = new BrowserTimeline();
  private readonly next: StatementSync;
  private lastId = 0;
  private failed = false;
  private polledAt = 0;

  constructor(db: DatabaseSync, now = Date.now()) {
    this.next = db.prepare(`SELECT ${BROWSER_EVENT_COLS} FROM browser_events WHERE id > ? AND kind <> 'download' ORDER BY id LIMIT ${BATCH}`);
    // 启动时从最近 LOOKBACK_MS 的事件重放起（扩展每 5 分钟发一次全量 checkpoint）
    const start = db.prepare("SELECT coalesce(min(id), 0) AS id FROM browser_events WHERE ts >= ?").get(now - LOOKBACK_MS);
    const first = Number(start?.id ?? 0);
    const max = Number(db.prepare("SELECT coalesce(max(id), 0) AS id FROM browser_events").get()?.id ?? 0);
    this.lastId = first > 0 ? first - 1 : max;
    this.poll(now);
  }

  /** 读进新事件；表读不了就记一次日志、之后一律放行 */
  poll(now = Date.now()): void {
    if (this.failed) return;
    try {
      for (;;) {
        const rows = this.next.all(this.lastId);
        if (rows.length === 0) break;
        // 同一批里按时间应用：扩展补发的排队事件时间更早
        const events = rows.map(browserEventFromRow).sort((a, b) => a.ts - b.ts || (a.id ?? 0) - (b.id ?? 0));
        for (const event of events) this.timeline.apply(event);
        this.lastId = Number(rows[rows.length - 1].id);
        if (rows.length < BATCH) break;
      }
      if (now - this.polledAt > 60_000) {
        this.timeline.prune(now);
        this.polledAt = now;
      }
    } catch (error) {
      this.failed = true;
      console.warn("读取 browser_events 失败，浏览器排除规则暂不生效", error);
    }
  }

  /** 前台窗口是不是一个不该截的浏览器页面 */
  blocks(app: Frontmost, policy: BrowserPolicy, now = Date.now()): boolean {
    if (this.failed || !browserFamilyOf(app.appId)) return false;
    const sensitive = (tab: TabState) =>
      tab.excluded || domainMatches(tab.domain, policy.excludedDomains) || (tab.incognito && policy.skipIncognito);
    const match = this.timeline.match(app, now);
    if (match) return sensitive(match);
    return this.timeline.focusedTabs(app.appId, now).some(sensitive);
  }

  /** 前台是浏览器：截完图要再核对一次（期间可能切到了排除的页面） */
  covers(app: Frontmost): boolean {
    return !this.failed && browserFamilyOf(app.appId) !== null;
  }
}

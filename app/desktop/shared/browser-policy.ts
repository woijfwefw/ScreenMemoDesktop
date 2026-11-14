/**
 * 浏览器相关的隐私设置（config.json）：宿主落库前、采集引擎截图前、数据层读取时都按它判断。
 *   browser_extension_enabled  默认 true；false 时宿主照常应答扩展但什么都不写（hello / disconnect 也不写）
 *   browser_skip_incognito     无痕 / InPrivate 窗口：默认 true，不记网址 / 标题，扩展看得见的无痕窗口也不截图
 *   excluded_domains           按域名排除：不记网址 / 标题，这些页面在前台时也不截图（含子域名）
 *   browser_record_search      默认 true；false 时不解析搜索词，并从网址里删掉搜索词参数
 *   browser_record_downloads   默认 false；true 时才记下载（扩展那边还要用户在弹窗里授权 downloads 权限）
 *   browser_url_detail         'full'（默认）| 'domain'：只记域名时宿主落库前去掉路径、查询和片段
 * 写错的条目忽略，不影响其他设置（不像截图规则那样整份拒收）。
 *
 * 另外，宿主在「没有在录制」时也不写浏览记录（browserPauseReason）：引擎心跳过期（录制已停止 / 应用已退出），
 * 或者这个浏览器所属的进程在 excluded_apps 里。
 */
import { browserFamilyOf } from "./browser-align.js";
import { normalizeDomainRule } from "./browser-url.js";

export type UrlDetail = "full" | "domain";

export type BrowserPolicy = {
  enabled: boolean;
  skipIncognito: boolean;
  excludedDomains: string[];
  recordSearch: boolean;
  recordDownloads: boolean;
  urlDetail: UrlDetail;
};

/** BrowserPolicy 字段 → config.json 键（设置页读写用同一份对照，免得两边拼写不一致） */
export const BROWSER_CONFIG_KEYS = {
  enabled: "browser_extension_enabled",
  skipIncognito: "browser_skip_incognito",
  excludedDomains: "excluded_domains",
  recordSearch: "browser_record_search",
  recordDownloads: "browser_record_downloads",
  urlDetail: "browser_url_detail",
} as const satisfies Record<keyof BrowserPolicy, string>;

function record(config: unknown): Record<string, unknown> {
  return config !== null && typeof config === "object" && !Array.isArray(config) ? config as Record<string, unknown> : {};
}

export function readBrowserPolicy(config: unknown): BrowserPolicy {
  const raw = record(config);
  const rules = Array.isArray(raw.excluded_domains) ? raw.excluded_domains : [];
  return {
    enabled: raw.browser_extension_enabled !== false,
    skipIncognito: raw.browser_skip_incognito !== false,
    excludedDomains: [...new Set(rules.map(normalizeDomainRule).filter((rule): rule is string => rule !== null))],
    recordSearch: raw.browser_record_search !== false,
    recordDownloads: raw.browser_record_downloads === true,
    urlDetail: raw.browser_url_detail === "domain" ? "domain" : "full",
  };
}

/**
 * 设置页传来的部分字段 → 要合并进 config.json 的键值（只含给出的、类型对的字段；排除清单先规范化、去重）。
 * 不认识的字段、类型不对的值直接忽略。
 */
export function browserConfigPatch(partial: Partial<Record<keyof BrowserPolicy, unknown>>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const key of ["enabled", "skipIncognito", "recordSearch", "recordDownloads"] as const) {
    if (typeof partial[key] === "boolean") patch[BROWSER_CONFIG_KEYS[key]] = partial[key];
  }
  if (partial.urlDetail === "full" || partial.urlDetail === "domain") patch[BROWSER_CONFIG_KEYS.urlDetail] = partial.urlDetail;
  if (Array.isArray(partial.excludedDomains)) {
    patch[BROWSER_CONFIG_KEYS.excludedDomains] = [...new Set(partial.excludedDomains.map(normalizeDomainRule).filter((rule): rule is string => rule !== null))];
  }
  return patch;
}

/** 引擎每轮循环写一次 engine.heartbeat；没有配置时的采集间隔和引擎一致（SM_CAPTURE_INTERVAL_MS，默认 5 秒） */
const DEFAULT_CAPTURE_INTERVAL_MS = 5000;

/** 引擎的采集间隔：和 engine/main.ts 一样取 capture_interval_ms（非负整数），不合法或缺省时用环境变量 / 5 秒，最少 500 ms */
export function captureIntervalOf(config: unknown, env: Record<string, string | undefined> = process.env): number {
  const raw = record(config).capture_interval_ms;
  const configured = typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : undefined;
  const fromEnv = env.SM_CAPTURE_INTERVAL_MS;
  const fallback = fromEnv !== undefined && /^\d+$/.test(fromEnv) && Number.isSafeInteger(Number(fromEnv)) ? Number(fromEnv) : DEFAULT_CAPTURE_INTERVAL_MS;
  return Math.max(500, configured ?? fallback);
}

/** 心跳超过这么久没更新就当引擎已经停了：max(30 秒, 3 × 采集间隔) */
export function heartbeatStaleAfterMs(captureIntervalMs: number): number {
  return Math.max(30_000, 3 * captureIntervalMs);
}

/** 宿主不写浏览记录的原因：disabled = 设置里关了接收；app_excluded = 浏览器在排除的应用里；paused = 没有在录制 */
export type BrowserPauseReason = "disabled" | "app_excluded" | "paused";

/**
 * excluded_apps 里有没有和这个浏览器同一种的进程：只认品牌完全一致的（扩展报的 browser 等于被排除进程的浏览器种类）。
 * 认不出品牌的 Chromium 系扩展报 chromium（Thorium、Arc、360 等），只有排除了 chromium 这一种（chromium.exe、
 * thorium.exe）才算；排除 chrome.exe 不能让它停记——停记以后宿主一行都不写，引擎守卫没有它的标签状态，
 * 它的进程又没被排除、照常截图，排除的网站和无痕窗口就拦不住了。代价是在「记录范围」里排除 Arc、360 这类
 * 报不出品牌的浏览器时，装在里面的扩展照常记网页（它们的截图照样不截）。品牌是 null（扩展没报）也不算。
 */
export function browserAppExcluded(config: unknown, browser: string | null): boolean {
  const apps = record(config).excluded_apps;
  if (!Array.isArray(apps) || browser === null) return false;
  return apps.some((app) => typeof app === "string" && browserFamilyOf(app) === browser);
}

/**
 * 现在该不该写浏览记录；null = 照常写。
 *   heartbeatAt：engine.heartbeat 里的时间（读不到为 null）；时钟往回拨导致心跳在未来时当作新鲜的。
 */
export function browserPauseReason(input: {
  config: unknown;
  policy: BrowserPolicy;
  browser: string | null;
  heartbeatAt: number | null;
  now: number;
  env?: Record<string, string | undefined>;
}): BrowserPauseReason | null {
  if (!input.policy.enabled) return "disabled";
  if (browserAppExcluded(input.config, input.browser)) return "app_excluded";
  const staleAfter = heartbeatStaleAfterMs(captureIntervalOf(input.config, input.env));
  if (input.heartbeatAt === null || input.now - input.heartbeatAt > staleAfter) return "paused";
  return null;
}

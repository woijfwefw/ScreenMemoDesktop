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
 * 或者这个浏览器所属的进程一定在 excluded_apps 里；说不准在不在时只写守卫要用的行（browserAppExclusion）。
 */
import { browserAppKey, browserAppsReporting, browserFamilyOf, compatibleBrowser } from "./browser-align.js";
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
 * 扩展所在的浏览器进程和 excluded_apps。
 *   none：它不可能在被排除的进程里 → 照常记；
 *   all：一定在 → 停记（app_excluded）；
 *   some：可能在、也可能不在 → 只写守卫要用的行（session.ts guardRows；推给扩展的 policy.reason 是 guard_only，
 *     弹窗和设置页据此说明「不记网页」，不显示成正常在记）。停记的话守卫没有它的标签状态，它若其实在没被排除、照常截图的
 *     浏览器里，排除的网站和无痕窗口拦不住；照常记的话被排除的浏览器的网址、搜索词会被记下（再进 AI 提示词）。
 *
 * app：宿主沿父进程链认出的浏览器进程（browser-process.ts：Windows 是 exe 名，macOS 是 bundle id，和截图时的 app_id 同一种写法）。
 * 认出来了就直接和 excluded_apps 比，只有 all / none——除非它和扩展报的品牌对不上（品牌是 edge，进程却是 chrome.exe：
 * 多半认错了进程），这时两种判断取更严的那个。
 *
 * 没认出来（undefined：还没查 / null：查不到）时只能按扩展报的品牌推断（browserAppsReporting 列出报这个品牌的扩展可能在的进程）：
 *   - 这些进程一个都没排除 → none；报出了品牌、而且这个品牌在本平台上的进程全被排除了（Windows 上排除 chrome.exe 之于 chrome）→ all；
 *     其余 → some：品牌认不出（chromium：Arc、360、Thorium，以 chrome.exe 运行的 Ungoogled Chromium）或没报（null）时最多是 some；
 *     同一品牌只排除了一部分（只排除 librewolf.exe，Firefox 和它的分支都报 firefox；macOS 上只排除 Chrome 正式版）也是 some；
 *   - 品牌认不出（chromium）或没报时，排除清单里只要有本平台写法、BROWSER_APPS 里没有的项
 *     （whale.exe、browser.exe 这类表里没有的 Chromium 分支很多，也可能就是普通应用），也至少是 some：它可能就是这个浏览器
 *     （复审 host-ext#1）。Firefox 不这样兜底：报 firefox 的分支常见的都在表里（Tor Browser 就是 firefox.exe），
 *     排除了 KeePass、微信这类普通应用不能让 Firefox 只写守卫要用的行（复审 host-ext#1 跟进）。
 *   宿主查不到浏览器进程时会按退避重查（browser-process.ts BrowserAppLookup），这里的推断多半只用一会儿。
 * 名字按 browserAppKey 比（只取文件名、不分大小写），和截图时认浏览器种类的写法一致。
 */
export type BrowserAppExclusion = "none" | "some" | "all";

const STRICTNESS: Record<BrowserAppExclusion, number> = { none: 0, some: 1, all: 2 };
/** 表外的浏览器也会报的品牌：认不出品牌的 Chromium 分支都报 chromium（表外的分支很多） */
const OPEN_BRANDS = new Set(["chromium"]);

/** excluded_apps 里各项的 browserAppKey（类型不对的忽略） */
function excludedAppKeys(config: unknown): Set<string> {
  const apps = record(config).excluded_apps;
  if (!Array.isArray(apps)) return new Set();
  return new Set(apps.flatMap((app) => (typeof app === "string" ? browserAppKey(app) ?? [] : [])));
}

/** excluded_apps 不为空（宿主据此决定要不要去认自己的浏览器进程） */
export function hasExcludedApps(config: unknown): boolean {
  return excludedAppKeys(config).size > 0;
}

function brandExclusion(excluded: ReadonlySet<string>, browser: string | null, platform: string): BrowserAppExclusion {
  const mac = platform === "darwin";
  const candidates = browserAppsReporting(browser, platform);
  const hits = candidates.filter((key) => excluded.has(key)).length;
  if (hits > 0) return hits === candidates.length && browser !== null && browser !== "chromium" ? "all" : "some";
  const open = browser === null || OPEN_BRANDS.has(browser);
  // 本平台的写法：macOS 是 bundle id（带点），别的平台是 exe 名（browserAppKey 已去掉 .exe）
  const unknown = [...excluded].some((key) => key.includes(".") === mac && browserFamilyOf(key) === null);
  return open && unknown ? "some" : "none";
}

export function browserAppExclusion(
  config: unknown,
  browser: string | null,
  platform: string = process.platform,
  app?: string | null,
): BrowserAppExclusion {
  const excluded = excludedAppKeys(config);
  if (excluded.size === 0) return "none";
  const key = browserAppKey(app);
  if (key === null) return brandExclusion(excluded, browser, platform);
  const exact: BrowserAppExclusion = excluded.has(key) ? "all" : "none";
  const family = browserFamilyOf(key);
  if (family === null || compatibleBrowser(browser, family)) return exact;
  const brand = brandExclusion(excluded, browser, platform);
  return STRICTNESS[brand] > STRICTNESS[exact] ? brand : exact;
}

/** 这个浏览器一定在 excluded_apps 里（见 browserAppExclusion 的 all）：宿主停记 */
export function browserAppExcluded(config: unknown, browser: string | null, platform: string = process.platform, app?: string | null): boolean {
  return browserAppExclusion(config, browser, platform, app) === "all";
}

/**
 * 现在该不该写浏览记录；null = 照常写（可能只写守卫要用的行，见 browserAppExclusion）。
 *   heartbeatAt：engine.heartbeat 里的时间（读不到为 null）；时钟往回拨导致心跳在未来时当作新鲜的。
 *   platform：宿主所在的平台（默认 process.platform），决定 excluded_apps 按 exe 名还是 bundle id 比。
 *   app：宿主认出的浏览器进程（见 browserAppExclusion；没认出来时不给）。
 */
export function browserPauseReason(input: {
  config: unknown;
  policy: BrowserPolicy;
  browser: string | null;
  heartbeatAt: number | null;
  now: number;
  env?: Record<string, string | undefined>;
  platform?: string;
  app?: string | null;
}): BrowserPauseReason | null {
  if (!input.policy.enabled) return "disabled";
  if (browserAppExcluded(input.config, input.browser, input.platform, input.app)) return "app_excluded";
  const staleAfter = heartbeatStaleAfterMs(captureIntervalOf(input.config, input.env));
  if (input.heartbeatAt === null || input.now - input.heartbeatAt > staleAfter) return "paused";
  return null;
}

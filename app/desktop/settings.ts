import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { domainToASCII, domainToUnicode } from "node:url";
import { readBrowserPolicy } from "./shared/browser-policy.js";
import { normalizeDomainRule } from "./shared/browser-url.js";
import { readConfig, updateConfig, writeConfig } from "./shared/config.js";
import { openDatabase } from "./shared/db.js";
import { dataDir } from "./shared/paths.js";
import { openAtLoginAcknowledged, openAtLoginWanted } from "./engine-runtime.js";
import { LOGIN_ITEM_REASON, type LoginItemState } from "./login-item.js";

const unsigned = (value: any): number | null => typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
const integer = (value: any): number | null => typeof value === "number" && Number.isInteger(value) ? value : null;
const text = (value: any): string | null => typeof value === "string" ? value : null;
const bool = (value: any): boolean | null => typeof value === "boolean" ? value : null;
const clamp = (value: number, minimum: number, maximum: number): number => Math.min(maximum, Math.max(minimum, value));

export interface HistoryMaintenanceSettings {
  compressAfterDays: number;
  compressTargetKb: number;
  expireAfterDays: number;
  keepStarred: boolean;
  autoMaintenance: boolean;
  lastRunAt: number | null;
  /** 上一次维护实际做了什么（存储页的「上次维护」用真实结果，不是推算）；老版本没存过时为 null。只读：保存设置时不写它 */
  lastRun?: HistoryRunResult | null;
}

/** 一次历史维护的结果（desktop/data/media.ts runHistoryMaintenance） */
export interface HistoryRunResult {
  compressedCount: number;
  deletedCount: number;
  bytesFreed: number;
  failedCount: number;
  finishedAt: number;
  browserEventsDeleted: number;
  /** 这次压缩用的单张目标体积（KB）：存储页按「现在的目标 / 当时的目标」估算以后的压缩大小 */
  compressTargetKb?: number;
}

function historyRunResult(value: any): HistoryRunResult | null {
  if (!value || typeof value !== "object") return null;
  const n = (v: any) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const finishedAt = integer(value.finishedAt);
  if (finishedAt == null) return null;
  return {
    compressedCount: n(value.compressedCount),
    deletedCount: n(value.deletedCount),
    bytesFreed: n(value.bytesFreed),
    failedCount: n(value.failedCount),
    finishedAt,
    browserEventsDeleted: n(value.browserEventsDeleted),
    ...(typeof value.compressTargetKb === "number" && value.compressTargetKb > 0 ? { compressTargetKb: value.compressTargetKb } : {}),
  };
}

export function getHistorySettings(): HistoryMaintenanceSettings {
  const map = readConfig();
  return {
    compressAfterDays: unsigned(map.history_compress_after_days) ?? 30,
    compressTargetKb: unsigned(map.history_compress_target_kb) ?? 240,
    expireAfterDays: unsigned(map.history_expire_after_days) ?? 0,
    keepStarred: bool(map.history_keep_starred) ?? true,
    autoMaintenance: bool(map.history_auto_maintenance) ?? false,
    lastRunAt: integer(map.history_last_run_at),
    lastRun: historyRunResult(map.history_last_run),
  };
}

export const readHistorySettings = getHistorySettings;

/** 记下这一次维护的结果（连同 lastRunAt） */
export function persistHistoryLastRun(result: HistoryRunResult): void {
  updateConfig({ history_last_run_at: result.finishedAt, history_last_run: historyRunResult(result) ?? undefined });
}

export function persistHistorySettings(settings: HistoryMaintenanceSettings): void {
  updateConfig({
    history_compress_after_days: Math.min(settings.compressAfterDays, 3650),
    history_compress_target_kb: clamp(settings.compressTargetKb, 80, 1000),
    history_expire_after_days: Math.min(settings.expireAfterDays, 3650),
    history_keep_starred: settings.keepStarred,
    history_auto_maintenance: settings.autoMaintenance,
    history_last_run_at: settings.lastRunAt ?? undefined,
  });
}

export interface DynamicsSettings {
  segmentDurationSec: number | null;
  segmentSampleIntervalSec: number | null;
  mergeEnabled: boolean;
  mergeMaxSpanSec: number;
  mergeMaxGapSec: number;
  mergeMaxImages: number;
  mergeMaxEvents: number;
}

export function getDynamicsSettings(): DynamicsSettings {
  const map = readConfig();
  return {
    segmentDurationSec: unsigned(map.segment_duration_sec),
    segmentSampleIntervalSec: unsigned(map.segment_sample_interval_sec),
    mergeEnabled: bool(map.merge_enabled) ?? true,
    mergeMaxSpanSec: Math.max(0, integer(map.merge_max_span_sec) ?? 3 * 3600),
    mergeMaxGapSec: Math.max(0, integer(map.merge_max_gap_sec) ?? 3600),
    mergeMaxImages: Math.max(0, integer(map.merge_max_images) ?? 200),
    mergeMaxEvents: Math.max(0, integer(map.merge_max_events) ?? 12),
  };
}

/* ---------------- ai.json ----------------
   白名单解析：只认识的字段才写回去。v2 起服务上多了 protocol / models / modelsAt / noList，
   顶层带 version: 2（渲染层据此判断主进程是不是新版，旧主进程存不下模型列表）。 */

const AI_PROTOCOLS = new Set(["openai-compatible", "anthropic"]);
const MODEL_KINDS = new Set(["chat", "image", "embedding", "audio", "rerank", "moderation", "other"]);
const posInt = (value: any): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100_000_000 ? Math.round(value) : undefined;

function parseCaps(value: any): Record<string, any> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, any> = {};
  for (const key of ["vision", "imageOut", "toolCall", "reasoning"]) if (typeof value[key] === "boolean") out[key] = value[key];
  const context = posInt(value.contextTokens);
  if (context) out.contextTokens = context;
  if (typeof value.kind === "string" && MODEL_KINDS.has(value.kind)) out.kind = value.kind;
  return Object.keys(out).length ? out : undefined;
}

function parseModels(value: any): Record<string, any>[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const out: Record<string, any>[] = [];
  for (const model of value) {
    const id = typeof model?.id === "string" ? model.id.trim() : "";
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    const item: Record<string, any> = { id };
    if (model.manual === true) item.manual = true;
    if (model.missing === true) item.missing = true;
    const caps = parseCaps(model.caps);
    if (caps) item.caps = caps;
    if (typeof model.override?.vision === "boolean") item.override = { vision: model.override.vision };
    out.push(item);
    if (out.length >= 2000) break;
  }
  return out;
}

function parseProvider(provider: any): Record<string, any> {
  const entry: Record<string, any> = {
    id: text(provider?.id) ?? "",
    name: text(provider?.name) ?? "",
    provider: text(provider?.provider) ?? "",
    apiKey: text(provider?.apiKey) ?? "",
    baseUrl: text(provider?.baseUrl) ?? "",
    effort: text(provider?.effort) ?? "",
  };
  if (AI_PROTOCOLS.has(provider?.protocol)) entry.protocol = provider.protocol;
  const models = parseModels(provider?.models);
  if (models) entry.models = models;
  if (typeof provider?.modelsAt === "number" && Number.isFinite(provider.modelsAt) && provider.modelsAt > 0) entry.modelsAt = provider.modelsAt;
  if (provider?.noList === true) entry.noList = true;
  return entry;
}

export function parseAiSettings(value: any): Record<string, any> {
  const settings: Record<string, any> = {
    providers: Array.isArray(value?.providers) ? value.providers.map(parseProvider) : [],
    contexts: Object.fromEntries(Object.entries(value?.contexts ?? {}).map(([key, selection]: [string, any]) => [key, {
      providerId: text(selection?.providerId) ?? "",
      model: text(selection?.model) ?? "",
      inputPricePerMillion: typeof selection?.inputPricePerMillion === "number" ? selection.inputPricePerMillion : null,
      outputPricePerMillion: typeof selection?.outputPricePerMillion === "number" ? selection.outputPricePerMillion : null,
    }])),
    promptAddons: value?.promptAddons ?? {},
    version: 2,
  };
  for (const key of ["provider", "apiKey", "baseUrl", "model", "segmentsModel"]) {
    if (typeof value?.[key] === "string" && value[key]) settings[key] = value[key];
  }
  const browserContext = parseBrowserContext(value?.browserContext);
  if (browserContext) settings.browserContext = browserContext;
  return settings;
}

/**
 * 动态归纳里的浏览器扩展信息（渲染端 settingsStore.browserAiSettingsOf 读的同一份）：
 * use = 在归纳中使用站点名和标签标题（没写过 = 默认开），searchesAndDownloads = 包含搜索词和下载（没写过 = 默认关）。
 * 只认布尔值；一个有效键都没有就整块不写（读回来和「没写过」一样）。
 */
function parseBrowserContext(value: any): { use?: boolean; searchesAndDownloads?: boolean } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: { use?: boolean; searchesAndDownloads?: boolean } = {};
  if (typeof value.use === "boolean") out.use = value.use;
  if (typeof value.searchesAndDownloads === "boolean") out.searchesAndDownloads = value.searchesAndDownloads;
  return Object.keys(out).length ? out : undefined;
}

/** 解析 + 旧版平铺字段（provider/apiKey/baseUrl/model/segmentsModel）迁到 default 服务 */
export function aiSettingsFromJson(value: any): Record<string, any> {
  const settings = parseAiSettings(value);
  if (!settings.providers.length && (settings.apiKey || settings.model)) {
    settings.providers.push({
      id: "default", name: "默认提供商", provider: settings.provider ?? "",
      apiKey: settings.apiKey ?? "", baseUrl: settings.baseUrl ?? "", effort: "",
    });
    for (const [key, model] of [["chat", settings.model ?? ""], ["segments", settings.segmentsModel || settings.model || ""]]) {
      settings.contexts[key] = { providerId: "default", model, inputPricePerMillion: null, outputPricePerMillion: null };
    }
    for (const key of ["provider", "apiKey", "baseUrl", "model", "segmentsModel"]) delete settings[key];
  }
  return settings;
}

function getAiSettings(): Record<string, any> {
  let value: any;
  try {
    value = JSON.parse(readFileSync(join(dataDir(), "ai.json"), "utf8"));
  } catch {
    value = undefined;
  }
  return aiSettingsFromJson(value);
}

/** 先写临时文件再改名：后台归纳每次都会重读 ai.json，不能让它读到写了一半的文件 */
function writeAiSettings(settings: any): void {
  mkdirSync(dataDir(), { recursive: true });
  const file = join(dataDir(), "ai.json");
  const temp = `${file}.tmp`;
  const json = JSON.stringify(parseAiSettings(settings), null, 2);
  writeFileSync(temp, json, { mode: 0o600 });
  try {
    renameSync(temp, file);
  } catch {
    // Windows 上目标正被别的进程短暂打开时改名会失败：退回直接覆盖
    writeFileSync(file, json, { mode: 0o600 });
    try { rmSync(temp, { force: true }); } catch { /* 临时文件留着下次覆盖 */ }
  }
  if (process.platform !== "win32") {
    try { chmodSync(file, 0o600); } catch { /* Some filesystems do not support Unix permissions. */ }
  }
}

function getOcrStatus(): { backend: string; ready: boolean; pendingReocr: number } {
  let status: any;
  try {
    status = JSON.parse(readFileSync(join(dataDir(), "ocr.status"), "utf8"));
  } catch {
    status = undefined;
  }
  const database = openDatabase();
  try {
    const row = database.prepare(
      "SELECT count(*) AS count FROM screenshots WHERE ocr_engine IS NULL OR (ocr_engine != ? AND ocr_engine != 'failed')",
    ).get(text(status?.target) ?? "ppocr-v6-small") as { count: number };
    return { backend: text(status?.backend) ?? "vision", ready: bool(status?.ready) ?? false, pendingReocr: Number(row.count) };
  } finally {
    database.close();
  }
}

function readAppSettings(value: any): Record<string, any> {
  return {
    useCustom: bool(value?.use_custom) ?? false,
    captureIntervalMs: unsigned(value?.capture_interval_ms),
    imageFormat: text(value?.image_format),
    useTargetSize: bool(value?.use_target_size),
    targetSizeKb: unsigned(value?.target_size_kb),
  };
}

/**
 * 关闭 ScreenMemo 时是否一起停止采集引擎。缺省开启：目前没有托盘图标，
 * 窗口关掉后还在后台录制，屏幕上看不到任何提示。
 */
export function engineStopsOnQuit(map: Record<string, any> = readConfig()): boolean {
  return bool(map.stop_on_quit) ?? true;
}

/* ---------------- 登录时后台录制（open_at_login） ----------------
   读写系统登录项要用 Electron，这里不 import electron：主进程启动时用 configureLoginItem 注入（desktop/login-item.ts），
   没注入时（单元测试、其他进程）按「不支持」报告。 */

export interface LoginItemProvider {
  state(): LoginItemState;
  sync(desired: boolean): LoginItemState;
  openSystemSettings(): Promise<void> | void;
}

let loginItemProvider: LoginItemProvider | null = null;

export function configureLoginItem(provider: LoginItemProvider | null): void {
  loginItemProvider = provider;
}

const UNSUPPORTED_LOGIN_ITEM: LoginItemState = { supported: false, registered: false, approvedBySystem: null, status: "unsupported" };

function loginItemError(error: unknown): LoginItemState {
  return {
    supported: true, registered: false, approvedBySystem: null, status: "error",
    reason: error instanceof Error ? error.message : String(error),
  };
}

function loginItemState(): LoginItemState {
  if (!loginItemProvider) return { ...UNSUPPORTED_LOGIN_ITEM };
  try { return loginItemProvider.state(); } catch (error) { return loginItemError(error); }
}

function syncLoginItem(desired: boolean): LoginItemState {
  if (!loginItemProvider) return { ...UNSUPPORTED_LOGIN_ITEM };
  try { return loginItemProvider.sync(desired); } catch (error) { return loginItemError(error); }
}

/** engine_settings 的返回值；loginItem 不给时现读系统状态（刚对齐过的直接用对齐的结果，含失败原因） */
function engineSettings(loginItem?: LoginItemState): Record<string, any> {
  const map = readConfig();
  return {
    captureIntervalMs: unsigned(map.capture_interval_ms) ?? 5000,
    phashThreshold: unsigned(map.phash_threshold) ?? 12,
    autoStart: bool(map.auto_start) ?? true,
    stopOnQuit: engineStopsOnQuit(map),
    openAtLogin: openAtLoginWanted(map),
    openAtLoginAck: openAtLoginAcknowledged(map),
    loginItem: loginItem ?? loginItemState(),
  };
}

/* ---------------- 浏览器扩展（config.json 里的 browser_* / excluded_domains） ----------------
   宿主（desktop/browser/host.ts）、采集引擎（engine/browser-guard.ts）和数据进程都直接读 config.json，
   这里只负责界面读写。保存时只动这几个键，其余设置原样保留（updateConfig：读出整份 → 改键 → 临时文件 + 改名）。 */

export type BrowserUrlDetail = "full" | "domain";

export interface BrowserSettings {
  /** browser_extension_enabled：接收浏览器扩展的网页记录（默认开） */
  enabled: boolean;
  /** browser_skip_incognito：跳过无痕 / InPrivate 窗口（默认开） */
  skipIncognito: boolean;
  /** excluded_domains：规范化后的 ASCII（punycode）主机名，含子域名 */
  excludedDomains: string[];
  /** browser_record_search：记录搜索词（默认开，只存本机） */
  recordSearch: boolean;
  /** browser_record_downloads：记录下载（默认关） */
  recordDownloads: boolean;
  /** browser_url_detail：完整网址 / 只记域名（默认完整） */
  urlDetail: BrowserUrlDetail;
}

/** 排除清单的上限：宿主每条事件、引擎每次截图都要逐条比对 */
export const MAX_EXCLUDED_DOMAINS = 1000;
const MAX_HOST_LENGTH = 253;

const BROWSER_KEYS = {
  enabled: "browser_extension_enabled",
  skipIncognito: "browser_skip_incognito",
  excludedDomains: "excluded_domains",
  recordSearch: "browser_record_search",
  recordDownloads: "browser_record_downloads",
  urlDetail: "browser_url_detail",
} as const satisfies Record<keyof BrowserSettings, string>;

/** 默认值和宿主、引擎读 config 的规则一致：只有明确写 false（或 true / 'domain'）才偏离默认 */
export function getBrowserSettings(map: Record<string, any> = readConfig()): BrowserSettings {
  const policy = readBrowserPolicy(map);
  return {
    enabled: policy.enabled,
    skipIncognito: policy.skipIncognito,
    excludedDomains: policy.excludedDomains,
    recordSearch: map.browser_record_search !== false,
    recordDownloads: map.browser_record_downloads === true,
    urlDetail: map.browser_url_detail === "domain" ? "domain" : "full",
  };
}

function expectBool(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") throw new Error(`浏览器设置 ${name} 需要是布尔值`);
  return value;
}

/** 只改传进来的字段；类型不对直接报错（界面 bug 不能悄悄存成默认值）。 */
export function saveBrowserSettings(patch: unknown): BrowserSettings {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) throw new Error("浏览器设置格式不对");
  const input = patch as Partial<Record<keyof BrowserSettings, unknown>>;
  const changes: Record<string, unknown> = {};
  if (input.enabled !== undefined) changes[BROWSER_KEYS.enabled] = expectBool(input.enabled, "enabled");
  if (input.skipIncognito !== undefined) changes[BROWSER_KEYS.skipIncognito] = expectBool(input.skipIncognito, "skipIncognito");
  if (input.recordSearch !== undefined) changes[BROWSER_KEYS.recordSearch] = expectBool(input.recordSearch, "recordSearch");
  if (input.recordDownloads !== undefined) changes[BROWSER_KEYS.recordDownloads] = expectBool(input.recordDownloads, "recordDownloads");
  if (input.urlDetail !== undefined) {
    if (input.urlDetail !== "full" && input.urlDetail !== "domain") throw new Error("浏览器设置 urlDetail 只能是 full 或 domain");
    changes[BROWSER_KEYS.urlDetail] = input.urlDetail;
  }
  if (input.excludedDomains !== undefined) {
    if (!Array.isArray(input.excludedDomains)) throw new Error("浏览器设置 excludedDomains 需要是数组");
    const domains: string[] = [];
    for (const entry of input.excludedDomains) {
      const result = normalizeDomainInput(entry);
      // 界面添加时已经过 normalize_domain_rule；这里再规范一遍，坏条目丢掉，不让整次保存失败
      if (result.ok && !domains.includes(result.domain)) domains.push(result.domain);
    }
    if (domains.length > MAX_EXCLUDED_DOMAINS) throw new Error(`排除的网站最多 ${MAX_EXCLUDED_DOMAINS} 个`);
    changes[BROWSER_KEYS.excludedDomains] = domains;
  }
  if (Object.keys(changes).length > 0) updateConfig(changes);
  return getBrowserSettings();
}

export type DomainRuleError = "empty" | "not_web" | "ipv6" | "incomplete" | "invalid";
export type DomainRuleResult =
  | { ok: true; domain: string; display: string; subdomains: boolean }
  | { ok: false; code: DomainRuleError; error: string };

/** 这些协议的地址不是网站（浏览器内置页、本地文件、邮件链接…），按网站排除管不到 */
const NON_WEB_SCHEME = /^(about|blob|brave|chrome|chrome-extension|chrome-search|chrome-untrusted|data|devtools|edge|extension|file|filesystem|intent|javascript|mailto|moz-extension|opera|sms|tel|view-source|vivaldi):/i;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

const ruleError = (code: DomainRuleError): DomainRuleResult => ({
  ok: false,
  code,
  error: {
    empty: "请输入网站",
    not_web: "本地文件和浏览器内置页面不能按网站排除",
    ipv6: "暂不支持按 IPv6 地址排除",
    incomplete: "请输入完整的域名，如 example.com",
    invalid: "不是有效的网站或网址",
  }[code],
});

/**
 * 用户输入的排除规则（主机名或粘贴的网址）→ 规范域名。
 *   - 接受 `example.com`、`*.example.com`、`https://www.example.com:8443/path?q`、Unicode 域名、全角字符；
 *   - 域名转成小写 ASCII（punycode，url.domainToASCII），去掉 www.、端口、路径、末尾的点；
 *   - display 用 domainToUnicode 转回来给界面显示；
 *   - IPv4 地址接受（路由器、内网页面），只精确匹配这个地址；IPv6 不接受：宿主算出的域名带方括号，规则表达不了；
 *   - 没有点的单段主机名（除了 localhost）拒绝，免得一条规则吞掉一整片内网或顶级域。
 * 结果一定是 shared/browser-url.ts normalizeDomainRule 的不动点，宿主和引擎读 config.json 时不会再改写或丢掉它。
 * error 是中文原文，渲染端用 t(error) 显示（i18n 的 key 就是中文原文）。
 */
export function normalizeDomainInput(input: unknown): DomainRuleResult {
  if (typeof input !== "string") return ruleError("empty");
  let text = input.trim();
  if (!text) return ruleError("empty");
  if (text.length > 2048) return ruleError("invalid");
  text = text.replace(/^\*\./, "");
  if (NON_WEB_SCHEME.test(text)) return ruleError("not_web");
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  let url: URL;
  try {
    url = new URL(hasScheme ? text : `http://${text}`);
  } catch {
    return ruleError("invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "ftp:") return ruleError("not_web");
  let host = url.hostname;
  if (!host) return ruleError("invalid");
  if (host.startsWith("[")) return ruleError("ipv6");
  host = domainToASCII(host).toLowerCase().replace(/\.+$/, "");
  if (!host) return ruleError("invalid");
  if (host.startsWith("www.")) host = host.slice(4);
  if (host !== "localhost" && !host.includes(".")) return ruleError("incomplete");
  if (host.length > MAX_HOST_LENGTH || host.split(".").some((label) => !label || label.length > 63)) return ruleError("invalid");
  if (normalizeDomainRule(host) !== host) return ruleError("invalid");
  const ip = IPV4.test(host);
  return { ok: true, domain: host, display: ip ? host : domainToUnicode(host) || host, subdomains: !ip };
}

function saveOptional(map: Record<string, any>, key: string, value: any): void {
  if (value === null || value === undefined) delete map[key];
  else map[key] = value;
}

export const settingsCommands: Record<string, (args: any) => any> = {
  load_capture_rules: () => {
    const excluded = readConfig().excluded_apps;
    return Array.isArray(excluded) ? excluded.filter((value) => typeof value === "string") : [];
  },
  save_capture_rules: ({ excluded }) => updateConfig({ excluded_apps: excluded }),
  engine_settings: () => engineSettings(),
  /**
   * 「登录时后台录制」开关（设置页、引导「权限」那一步的复选框、升级后的一次性提示）。
   * 记下用户的选择并标记已看到过（ack）；打开时一起把「关闭时停止录制」设成关——否则第一次关窗口录制就停了，
   * 要等下次登录才恢复（用户之后还能手动改回来）。然后马上对齐系统里的注册（dev 版不注册）。
   */
  set_open_at_login: ({ enabled }) => {
    if (typeof enabled !== "boolean") throw new Error("set_open_at_login 的 enabled 需要是布尔值");
    updateConfig({ open_at_login: enabled, open_at_login_ack: true, ...(enabled ? { stop_on_quit: false } : {}) });
    return engineSettings(syncLoginItem(enabled));
  },
  /**
   * 渲染进程在「已完成引导」后每次启动调一次：用户已经看到过这个选择时，把系统里的注册对齐到 open_at_login
   * （换了安装位置就改写路径；用户在系统里关掉的不会被重新打开）。还没看到过时不动系统，只报告状态。
   */
  sync_login_item: () => {
    const map = readConfig();
    if (!openAtLoginAcknowledged(map)) return engineSettings();
    return engineSettings(syncLoginItem(openAtLoginWanted(map)));
  },
  open_login_item_settings: async () => {
    if (!loginItemProvider) throw new Error(LOGIN_ITEM_REASON.noSystemSettings);
    await loginItemProvider.openSystemSettings();
  },
  /** 界面语言：录制图标（由引擎的原生助手显示）读 config.ui_lang 决定菜单文案 */
  save_ui_lang: ({ lang }) => {
    if (lang !== "zh" && lang !== "en") throw new Error("界面语言只能是 zh 或 en");
    // 界面每次启动都可能报一次：没变就不重写 config.json
    if (readConfig().ui_lang !== lang) updateConfig({ ui_lang: lang });
  },
  save_engine_settings: ({ settings }) => updateConfig({
    capture_interval_ms: Math.max(settings.captureIntervalMs, 500),
    phash_threshold: settings.phashThreshold,
    auto_start: settings.autoStart,
    // 旧界面传来的对象没有这个字段：不写，保留原值（updateConfig 遇到 undefined 会删键）
    ...(typeof settings.stopOnQuit === "boolean" ? { stop_on_quit: settings.stopOnQuit } : {}),
  }),
  ai_settings: () => getAiSettings(),
  save_ai_settings: ({ settings }) => writeAiSettings(settings),
  ocr_model: () => text(readConfig().ocr_model) ?? "",
  save_ocr_model: ({ model }) => updateConfig({ ocr_model: model === "medium" || model === "mobile" ? model : undefined }),
  ocr_status: () => getOcrStatus(),
  quality_settings: () => {
    const map = readConfig();
    return {
      imageFormat: text(map.image_format), imageQuality: unsigned(map.image_quality),
      useTargetSize: bool(map.use_target_size), targetSizeKb: unsigned(map.target_size_kb),
    };
  },
  save_quality_settings: ({ settings }) => {
    const map = readConfig();
    saveOptional(map, "image_format", settings.imageFormat);
    saveOptional(map, "image_quality", settings.imageQuality == null ? null : clamp(settings.imageQuality, 1, 100));
    saveOptional(map, "use_target_size", settings.useTargetSize);
    saveOptional(map, "target_size_kb", settings.targetSizeKb == null ? null : Math.max(settings.targetSizeKb, 50));
    writeConfig(map);
  },
  list_app_settings: () => {
    const apps = readConfig().apps;
    return apps !== null && typeof apps === "object" && !Array.isArray(apps)
      ? Object.fromEntries(Object.entries(apps).map(([id, value]) => [id, readAppSettings(value)])) : {};
  },
  save_app_settings: ({ appId, settings }) => {
    const map = readConfig();
    if (!("apps" in map)) map.apps = {};
    if (map.apps === null || typeof map.apps !== "object" || Array.isArray(map.apps)) throw new Error("config.json apps 字段损坏");
    const entry: Record<string, any> = { use_custom: settings.useCustom ?? false };
    if (settings.captureIntervalMs != null) entry.capture_interval_ms = clamp(settings.captureIntervalMs, 1000, 60_000);
    if (settings.imageFormat != null) entry.image_format = settings.imageFormat;
    if (settings.useTargetSize != null) entry.use_target_size = settings.useTargetSize;
    if (settings.targetSizeKb != null) entry.target_size_kb = Math.max(settings.targetSizeKb, 50);
    if (!entry.use_custom && Object.keys(entry).length === 1) delete map.apps[appId];
    else map.apps[appId] = entry;
    writeConfig(map);
  },
  dynamics_settings: () => getDynamicsSettings(),
  save_dynamics_settings: ({ settings }) => {
    const map = readConfig();
    saveOptional(map, "segment_duration_sec", settings.segmentDurationSec == null ? null : clamp(settings.segmentDurationSec, 60, 3600));
    saveOptional(map, "segment_sample_interval_sec", settings.segmentSampleIntervalSec == null ? null : clamp(settings.segmentSampleIntervalSec, 5, 120));
    saveOptional(map, "merge_enabled", settings.mergeEnabled);
    saveOptional(map, "merge_max_span_sec", settings.mergeMaxSpanSec == null ? null : clamp(settings.mergeMaxSpanSec, 0, 24 * 3600));
    saveOptional(map, "merge_max_gap_sec", settings.mergeMaxGapSec == null ? null : clamp(settings.mergeMaxGapSec, 0, 24 * 3600));
    saveOptional(map, "merge_max_images", settings.mergeMaxImages == null ? null : clamp(settings.mergeMaxImages, 0, 5000));
    saveOptional(map, "merge_max_events", settings.mergeMaxEvents == null ? null : clamp(settings.mergeMaxEvents, 0, 1000));
    writeConfig(map);
  },
  history_maintenance_settings: () => getHistorySettings(),
  save_history_maintenance_settings: ({ settings }) => persistHistorySettings({ ...settings, lastRunAt: getHistorySettings().lastRunAt }),
  browser_settings: () => getBrowserSettings(),
  // 参数可以直接是部分设置，也可以包一层 { settings }（和其他 save_* 命令的写法一致）
  save_browser_settings: (args) => saveBrowserSettings(
    args?.settings !== null && typeof args?.settings === "object" && !Array.isArray(args.settings) ? args.settings : args,
  ),
  normalize_domain_rule: ({ input }) => normalizeDomainInput(input),
};

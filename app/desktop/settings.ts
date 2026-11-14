import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readConfig, updateConfig, writeConfig } from "./shared/config.js";
import { openDatabase } from "./shared/db.js";
import { dataDir } from "./shared/paths.js";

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
  };
}

export const readHistorySettings = getHistorySettings;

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
  return settings;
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
  engine_settings: () => {
    const map = readConfig();
    return {
      captureIntervalMs: unsigned(map.capture_interval_ms) ?? 5000,
      phashThreshold: unsigned(map.phash_threshold) ?? 12,
      autoStart: bool(map.auto_start) ?? true,
      stopOnQuit: engineStopsOnQuit(map),
    };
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
};

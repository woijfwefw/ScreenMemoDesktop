import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readBrowserPolicy, type BrowserPolicy } from "../shared/browser-policy.js";

export type ImageFormat = "webp" | "jpeg" | "png";

interface EncodeSettings {
  image_format?: ImageFormat;
  image_quality?: number;
  use_target_size?: boolean;
  target_size_kb?: number;
}

interface AppOverride extends EncodeSettings {
  use_custom: boolean;
  capture_interval_ms?: number;
}

interface CaptureConfig extends EncodeSettings {
  excluded_apps: string[];
  capture_interval_ms?: number;
  phash_threshold?: number;
  ocr_model?: string;
  apps: Record<string, AppOverride>;
}

export interface EffectiveEncode {
  format: ImageFormat;
  quality: number;
  useTargetSize: boolean;
  targetSizeKb: number;
}

const BUILTIN_EXCLUDED = new Set([
  "screenmemo-app",
  "com.fqyw.screenmemo.desktop",
  "screenmemodesktop",
  "screenmemodesktop.exe",
  // 原生助手：录制图标的菜单弹出时，前台可能是助手自己
  "screenmemo-native",
  "screenmemo-native.exe",
  "loginwindow",
  "com.apple.loginwindow",
]);

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("采集配置必须是对象");
  }
  return value as Record<string, unknown>;
}

function integer(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`无效的采集配置字段：${field}`);
  }
  return value;
}

function boolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new Error(`无效的采集配置字段：${field}`);
  return value;
}

function encodeSettings(value: Record<string, unknown>): EncodeSettings {
  const format = value.image_format;
  if (format !== undefined && format !== null && !["webp", "jpeg", "png"].includes(String(format))) {
    throw new Error("无效的截图格式");
  }
  return {
    image_format: format == null ? undefined : format as ImageFormat,
    image_quality: integer(value.image_quality, "image_quality"),
    use_target_size: boolean(value.use_target_size, "use_target_size"),
    target_size_kb: integer(value.target_size_kb, "target_size_kb"),
  };
}

function parseConfig(value: unknown): CaptureConfig {
  const raw = object(value);
  const excluded = raw.excluded_apps === undefined ? [] : raw.excluded_apps;
  if (!Array.isArray(excluded) || excluded.some((id) => typeof id !== "string")) {
    throw new Error("无效的应用排除清单");
  }
  if (raw.ocr_model != null && typeof raw.ocr_model !== "string") throw new Error("无效的 OCR 档位");
  const apps: Record<string, AppOverride> = {};
  for (const [id, settings] of Object.entries(object(raw.apps === undefined ? {} : raw.apps))) {
    const app = object(settings);
    if (app.use_custom === null) throw new Error("无效的采集配置字段：use_custom");
    apps[id] = {
      ...encodeSettings(app),
      use_custom: boolean(app.use_custom, "use_custom") ?? false,
      capture_interval_ms: integer(app.capture_interval_ms, "capture_interval_ms"),
    };
  }
  return {
    ...encodeSettings(raw),
    excluded_apps: excluded as string[],
    capture_interval_ms: integer(raw.capture_interval_ms, "capture_interval_ms"),
    phash_threshold: integer(raw.phash_threshold, "phash_threshold"),
    ocr_model: raw.ocr_model == null ? undefined : raw.ocr_model as string,
    apps,
  };
}

/**
 * config.json 里两类规则，读法不同：
 *   - 截图规则（排除的应用、间隔、编码…）：整份校验，有一个字段不合法就整份拒收、沿用上一份；
 *   - 浏览器策略（排除的网站、无痕、总开关）：先于截图规则、单独读，坏条目只忽略那一条（readBrowserPolicy）。
 *     宿主也是这么读的，所以截图字段写错时两边仍然按同一份排除清单工作（引擎不截 = 宿主不记）。
 * 只有整个文件读不出来（写到一半、不是 JSON）时两类都沿用上一份，和宿主一致。
 */
export class CaptureRules {
  private readonly path: string;
  private modified: string | null = null;
  private config: CaptureConfig = { excluded_apps: [], apps: {} };
  private browser: BrowserPolicy = readBrowserPolicy({});
  private loaded = false;
  /** 同一份坏文件只警告一次（截图规则拒收时每轮都会重读这份文件） */
  private readonly warned = new Set<string>();

  constructor(directory: string) {
    this.path = join(directory, "config.json");
    this.refresh();
  }

  get captureIntervalMs(): number | undefined { return this.config.capture_interval_ms; }
  get phashThreshold(): number | undefined { return this.config.phash_threshold; }
  get ocrModel(): string | undefined { return this.config.ocr_model; }
  /** 按域名排除、无痕窗口（浏览器扩展装了才用得上，见 browser-guard.ts） */
  get browserPolicy(): BrowserPolicy { return this.browser; }

  refresh(): boolean {
    let modified: string;
    try {
      const stat = statSync(this.path, { bigint: true });
      modified = `${stat.mtimeNs}:${stat.size}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("采集配置暂不可读，沿用上一份规则", error);
        return this.loaded;
      }
      this.modified = null;
      this.config = { excluded_apps: [], apps: {} };
      this.browser = readBrowserPolicy({});
      this.loaded = true;
      return true;
    }
    if (modified === this.modified) return this.loaded;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.path, "utf8"));
    } catch (error) {
      // 写到一半 / 不是 JSON：截图规则和浏览器策略都沿用上一份，下一轮再读
      this.warn(modified, "采集配置暂不可解析，沿用上一份规则", error);
      return this.loaded;
    }
    try {
      this.browser = readBrowserPolicy(raw);
    } catch (error) {
      this.warn(`${modified}:browser`, "浏览器策略暂不可解析，沿用上一份", error);
    }
    try {
      const config = parseConfig(raw);
      this.config = config;
      this.modified = modified;
      this.loaded = true;
      this.warned.clear();
      console.info("采集规则已加载", {
        excluded: config.excluded_apps.length,
        intervalMs: config.capture_interval_ms,
        excludedDomains: this.browser.excludedDomains.length,
      });
    } catch (error) {
      this.warn(modified, "采集配置暂不可解析，沿用上一份截图规则（浏览器排除规则已按新配置更新）", error);
    }
    return this.loaded;
  }

  private warn(key: string, message: string, error: unknown): void {
    if (this.warned.has(key)) return;
    if (this.warned.size >= 16) this.warned.clear();
    this.warned.add(key);
    console.warn(message, error);
  }

  isExcluded(appId: string | null): boolean {
    return appId !== null && (BUILTIN_EXCLUDED.has(appId.toLowerCase()) || this.config.excluded_apps.includes(appId));
  }

  appIntervalMs(appId: string | null): number | undefined {
    const override = appId === null ? undefined : this.config.apps[appId];
    return override?.use_custom && override.capture_interval_ms !== undefined
      ? Math.min(60_000, Math.max(1000, override.capture_interval_ms))
      : undefined;
  }

  encodeFor(appId: string | null): EffectiveEncode {
    const global = this.config;
    const app = appId === null ? undefined : global.apps[appId];
    const override = app?.use_custom ? app : undefined;
    return {
      format: override?.image_format ?? global.image_format ?? "webp",
      quality: Math.min(100, Math.max(1, override?.image_quality ?? global.image_quality ?? 82)),
      useTargetSize: override?.use_target_size ?? global.use_target_size ?? false,
      targetSizeKb: Math.max(50, override?.target_size_kb ?? global.target_size_kb ?? 200),
    };
  }
}

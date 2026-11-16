/**
 * 设置 → AI 各组件共用的小件：用途名称与图标、徽标、转圈、日期 / 错误文案、CLI 探测缓存。
 */
import { useEffect, useState, type ReactNode } from "react";
import { Activity, Image as ImageIcon, LoaderCircle, MessageSquare, type LucideIcon } from "lucide-react";
import { currentLang, t, tf } from "../../i18n";
import type { Purpose } from "../../ai/provider";
import { EFFORT_LABELS, cliBrand, cliMetaOf } from "../../ai/cliInfo";
import { clockText, errorTitle, healthLabel, secondsText, type ProviderError } from "../../ai/providerErrors";
import { detectCliAgents, type CliAgentInfo } from "../../ai/cliModel";
import type { Health } from "../../ai/modelStore";
import { isCliProviderType, type PresetCard } from "../../ai/presets";

export const PURPOSE_LABEL: Record<Purpose, string> = { chat: "对话", segments: "动态归纳", images: "图片生成" };

/** 卡片显示名：品牌名原样，两张「自定义 … 兼容」是描述性的名字，跟界面语言走 */
export const cardName = (card: Pick<PresetCard, "name">) => t(card.name);
export const PURPOSE_ICON: Record<Purpose, LucideIcon> = { chat: MessageSquare, segments: Activity, images: ImageIcon };

export type BadgeTone = "accent" | "neutral" | "danger" | "warn" | "success";

export function Badge({ tone = "neutral", icon: Icon, children, title }: { tone?: BadgeTone; icon?: LucideIcon; children: ReactNode; title?: string }) {
  return (
    <span className="sai-badge" data-tone={tone} title={title}>
      {Icon && <Icon size={12} strokeWidth={2} aria-hidden />}
      {children}
    </span>
  );
}

export function PurposeBadge({ purpose }: { purpose: Purpose }) {
  return (
    <Badge tone="accent" icon={PURPOSE_ICON[purpose]}>
      {t(PURPOSE_LABEL[purpose])}
    </Badge>
  );
}

export function Spinner({ size = 14 }: { size?: number }) {
  return <LoaderCircle className="sai-spin" size={size} strokeWidth={2} aria-hidden />;
}

/** 11月8日 / Nov 8 */
export function fmtDate(ms: number): string {
  try {
    return new Intl.DateTimeFormat(currentLang() === "en" ? "en-US" : "zh-CN", { month: "short", day: "numeric" }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleDateString();
  }
}

/** 刚刚 / 15:42 / 11月8日 */
export function relTime(ms: number, now = Date.now()): string {
  if (now - ms < 60_000) return t("刚刚");
  const a = new Date(ms);
  const b = new Date(now);
  if (a.toDateString() === b.toDateString()) return clockText(ms);
  return fmtDate(ms);
}

export const secondsLabel = (ms: number) => tf("{s} 秒", { s: secondsText(ms) });

export function errorText(e: Pick<ProviderError, "kind" | "status" | "host" | "local" | "model">): string {
  const spec = errorTitle(e);
  return tf(spec.key, spec.vars);
}

/** 127.0.0.1:18080 返回 · GET http://… · 0.4 秒 · 15:42；本机 CLI：Codex · C:\…\codex.cmd · 0.4 秒 */
export function errorMeta(e: ProviderError): string {
  const head = e.status ? tf("{host} 返回", { host: e.host || "?" }) : e.host || "?";
  return [head, e.method === "CLI" ? e.url : `${e.method} ${e.url}`, secondsLabel(e.ms), relTime(e.at)].join(" · ");
}

/**
 * 主进程 cli_models 的错误原因是中文原句：认得出的按当前界面语言重说一遍（CLI 自己的原话原样保留）。
 * 只用于本机 CLI 的错误；服务商返回的 upstream 原样显示。
 */
const CLI_REASONS: [RegExp, string, string[]][] = [
  [/^找不到可执行文件：(.+)$/s, "找不到可执行文件：{path}", ["path"]],
  [/^请先填写可执行文件路径$/, "请先填写可执行文件路径", []],
  [/^不认识的 CLI 类型$/, "不认识的 CLI 类型", []],
  [/^已取消$/, "已取消", []],
  [/^(.+?) 没有在 (\d+) 秒内返回模型列表$/s, "{cli} 没有在 {n} 秒内返回模型列表", ["cli", "n"]],
  [/^(.+?) 提前退出（退出码 ([^）]+)）：(.+)$/s, "{cli} 提前退出（退出码 {code}）：{e}", ["cli", "code", "e"]],
  [/^(.+?) 提前退出（退出码 ([^）]+)）$/s, "{cli} 提前退出（退出码 {code}）", ["cli", "code"]],
  [/^启动 (.+?) 失败：(.+)$/s, "启动 {cli} 失败：{e}", ["cli", "e"]],
  [/^Codex 初始化失败：(.+)$/s, "Codex 初始化失败：{e}", ["e"]],
  [/^Codex 返回的模型列表格式不对$/, "Codex 返回的模型列表格式不对", []],
  [/^(Codex|Claude Code CLI) 返回错误：(.+)$/s, "{cli} 返回错误：{e}", ["cli", "e"]],
];
export function cliReasonText(text: string | undefined): string | undefined {
  if (!text) return text;
  for (const [re, key, names] of CLI_REASONS) {
    const m = text.match(re);
    if (m) return tf(key, Object.fromEntries(names.map((n, i) => [n, m[i + 1]])));
  }
  return text;
}

/** 错误里那句原话：本机 CLI 的按界面语言重说，服务商的原样 */
export const upstreamOf = (e: Pick<ProviderError, "method" | "upstream">) => (e.method === "CLI" ? cliReasonText(e.upstream) : e.upstream);

/** 服务行 / 用途警告用的健康短句：「密钥无效（HTTP 401）」 */
export function healthText(h: Pick<Health, "kind" | "status" | "local">): string {
  const label = t(healthLabel({ kind: h.kind ?? "network", local: h.local }));
  return h.status ? `${label}（HTTP ${h.status}）` : label;
}

/** 一个档位值的显示名（认不出的原样显示） */
export const effortValueLabel = (value: string) => (EFFORT_LABELS[value] ? t(EFFORT_LABELS[value]) : value);

type CliEntry = { id: string; provider: string; baseUrl: string };

/** 「跟随 Codex 配置」/「跟随 Codex 配置（极致）」：模型、档位、触发器都用这一种说法 */
export function followLabel(entry: Pick<CliEntry, "provider"> | undefined | null, value?: string): string {
  const cli = entry ? cliBrand(entry) : "CLI";
  return value ? tf("跟随 {cli} 配置（{v}）", { cli, v: value }) : tf("跟随 {cli} 配置", { cli });
}

/** 服务上保存的档位：空 = 「跟随 Codex 配置（Codex 现在的默认档位）」 */
export function effortLabel(value: string | undefined, entry: CliEntry | undefined | null): string {
  const v = value?.trim() ?? "";
  if (v) return effortValueLabel(v);
  const def = cliMetaOf(entry)?.defaultEffort;
  return followLabel(entry, def ? effortValueLabel(def) : undefined);
}

/** 「拉取模型」按钮的说明：说清楚会发生什么 */
export function pullTitle(entry: { provider: string }, isCli: boolean): string {
  if (!isCli) return t("向服务商的 /models 接口拉取全部模型，不产生费用");
  return entry.provider === "codex-cli"
    ? t("向 Codex 拉取它支持的模型：用你的 ChatGPT 登录，不调用模型、不消耗额度")
    : t("向 Claude Code CLI 拉取它支持的模型：用它自己的登录，不发消息、不消耗额度");
}

/** CLI 的默认行：「跟随 Codex 配置（gpt-…）」；还不知道默认模型时「跟随 Codex 配置」 */
export function cliDefaultLabel(entry: CliEntry | undefined | null): string {
  return followLabel(entry, cliMetaOf(entry)?.defaultModel);
}

/** 模型名（触发器、对话记录）：选了就是它；跟随 CLI 配置时和默认行同一种说法 */
export function modelLabelFor(entry: CliEntry | undefined | null, id: string): string {
  if (id) return id;
  return entry && isCliProviderType(entry.provider) ? cliDefaultLabel(entry) : t("默认模型");
}

export const newServiceId = () => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

/* ---------------- 本机 CLI 探测（一次会话只跑一次 --version） ---------------- */

let cliPromise: Promise<CliAgentInfo[]> | null = null;
let cliResult: CliAgentInfo[] | null = null;
export function detectCliOnce(force = false): Promise<CliAgentInfo[]> {
  if (!cliPromise || force) {
    cliPromise = detectCliAgents()
      .catch(() => [] as CliAgentInfo[])
      .then((list) => {
        cliResult = list;
        return list;
      });
  }
  return cliPromise;
}
export function useCliAgents(): CliAgentInfo[] | null {
  const [list, setList] = useState<CliAgentInfo[] | null>(cliResult);
  useEffect(() => {
    let alive = true;
    void detectCliOnce().then((l) => alive && setList(l));
    return () => {
      alive = false;
    };
  }, []);
  return list;
}
/** 「2.1.198 (Claude Code)」「codex-cli 0.167.2」→ 2.1.198 / 0.167.2 */
export const versionOnly = (v: string | undefined) => (v ? (v.match(/\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/)?.[0] ?? v) : v);

/** 已探测到的版本号（按可执行文件路径对上） */
export function cliVersionFor(path: string, list: CliAgentInfo[] | null): string | undefined {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\//g, "\\");
  return versionOnly(list?.find((a) => norm(a.path) === norm(path))?.version);
}
/** %APPDATA%\npm\claude.cmd 这样缩短用户目录 */
export function shortPath(path: string): string {
  return path.replace(/^[A-Za-z]:\\Users\\[^\\]+\\AppData\\Roaming/i, "%APPDATA%").replace(/^[A-Za-z]:\\Users\\[^\\]+/i, "~");
}

/** 打开外部链接（主进程把 http(s) 的新窗口交给系统浏览器） */
export function openExternal(url: string) {
  window.open(url, "_blank", "noopener");
}

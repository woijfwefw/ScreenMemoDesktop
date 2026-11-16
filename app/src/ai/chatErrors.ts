/**
 * AI 对话里给用户看的报错（对话上方的错误横幅、工具卡片、AI 调用日志）：主进程的 CLI 包装、看门狗和工具报错写的是中文原句
 * （工具报错同时是写给模型的，必须保持中文），显示时认得出的按当前界面语言重说一遍；CLI、服务商自己的原话原样保留。
 */
import { t, tf } from "../i18n";
import { cliReasonText } from "../settings/ai/util";

/** 带变量的原句：正则 → 词条（同一组占位符） */
const CHAT_REASONS: [RegExp, string, string[]][] = [
  [/^动态事件 #(\d+) 不存在$/, "动态事件 #{id} 不存在", ["id"]],
  [/^模型 (\d+) 分钟没有任何输出，已中止。多为网络\/代理链路僵死，请检查后重试。$/, "模型 {n} 分钟没有任何输出，已中止。多为网络/代理链路僵死，请检查后重试。", ["n"]],
  [/^CLI 返回失败：(.+)$/s, "CLI 返回失败：{e}", ["e"]],
  [/^CLI 返回失败（(.+)）$/s, "CLI 返回失败（{e}）", ["e"]],
  [/^CLI 输出不是 JSON：(.+)$/s, "CLI 输出不是 JSON：{e}", ["e"]],
  [/^Skill 不存在或未启用：(.+)$/s, "Skill 不存在或未启用：{name}", ["name"]],
];

/** 对话里的一句报错按当前界面语言显示；认不出的原样（有完全相同的词条时按词条） */
export function chatErrorText(text: string | null | undefined): string {
  const raw = String(text ?? "");
  if (!raw) return raw;
  const cli = cliReasonText(raw);
  if (cli !== undefined && cli !== raw) return cli;
  for (const [re, key, names] of CHAT_REASONS) {
    const m = raw.match(re);
    if (m) return tf(key, Object.fromEntries(names.map((n, i) => [n, m[i + 1]])));
  }
  return t(raw);
}

/**
 * 工具卡片上显示的结果：报错和「无法确认」的说明按界面语言显示，其余字段原样（返回副本，不改原结果）。
 * 结果里别的说明（skipped_note 等）是写给模型看的，原样留着
 */
export function toolResultForDisplay(result: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const value = result as Record<string, unknown>;
  const fields = (["error", "unverified_note"] as const).filter((key) => typeof value[key] === "string" && value[key]);
  if (fields.length === 0) return result;
  return { ...value, ...Object.fromEntries(fields.map((key) => [key, chatErrorText(value[key] as string)])) };
}

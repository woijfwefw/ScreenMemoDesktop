/**
 * 服务编辑框里不依赖界面的规则（单测见 dialogLogic.test.ts）：
 * 更换服务商时名称怎么改、哪些用途要清掉、行菜单「用于 …」能不能立刻生效、什么时候不自动发请求。
 */
import { cleanBase, hostOf, apiBase, isPrivateHost } from "../../ai/endpoint";
import { cardOf, protocolOf } from "../../ai/presets";
import { effectiveModels, PURPOSES } from "../../ai/choices";
import { followsChat, type AiSettings, type ProviderEntry, type Purpose } from "../../ai/provider";
import { signatureOf } from "../../ai/modelStore";

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * 更换服务商后的名称：还是上一个服务商的默认名（含保存时去重加的「 2」）或者空着，就换成新服务商的默认名；
 * 用户自己起的名字（例如「公司 DeepSeek」）保留。prevDefaults = 上一个服务商默认名的各种写法（原文 / 译文）。
 */
export function renameOnChange(current: string, prevDefaults: string[], nextDefault: string): string {
  const name = current.trim();
  if (!name) return nextDefault;
  for (const d of prevDefaults) {
    if (!d) continue;
    if (new RegExp(`^${escapeRe(d.trim())}(?: \\d{1,2})?$`).test(name)) return nextDefault;
  }
  return current;
}

/** 服务（草稿）现在能提供的模型 id；CLI 含默认行 "" 和从 CLI 拉到的模型 */
export function modelIdsOf(entry: ProviderEntry): Set<string> {
  return new Set(effectiveModels(entry).map((m) => m.id));
}

/** 是不是换了服务商（卡片不同：服务商或自定义协议变了） */
export const providerChanged = (original: ProviderEntry | null, draft: ProviderEntry) =>
  !!original && cardOf(original).cardId !== cardOf(draft).cardId;

/**
 * 更换服务商并保存时要清掉的用途：明确绑在这个服务上、而新服务商（草稿列表）里没有那个模型的。
 * 跟随对话的动态归纳不单独清（对话清了它就跟着空）；靠「第一个服务」兜底的对话没写过，也不用清。
 * 行菜单里刚选的（pending）以用户为准，不清。
 */
export function bindingsToClear(settings: AiSettings, original: ProviderEntry, draft: ProviderEntry, pending: Purpose[] = []): Purpose[] {
  if (!providerChanged(original, draft)) return [];
  const ids = modelIdsOf(draft);
  const out: Purpose[] = [];
  for (const p of PURPOSES) {
    if (pending.includes(p)) continue;
    if (p === "segments" && followsChat(settings)) continue;
    const sel = settings.contexts?.[p];
    if (!sel || sel.providerId !== original.id) continue;
    if (!ids.has(sel.model?.trim() ?? "")) out.push(p);
  }
  return out;
}

/**
 * 行菜单「用于 …」能不能马上写进设置：草稿和已保存的服务是同一份配置（服务商、地址、密钥都没改），
 * 而且这个模型在已保存的列表里、能力标记也一样。否则推迟到「保存」时一起生效（放弃修改就不生效）。
 */
export function canBindNow(original: ProviderEntry | null, draft: ProviderEntry, modelId: string): boolean {
  if (!original || original.id !== draft.id) return false;
  if (providerChanged(original, draft) || signatureOf(original) !== signatureOf(draft)) return false;
  if (!modelIdsOf(original).has(modelId)) return false;
  const a = (original.models ?? []).find((m) => m.id === modelId);
  const b = (draft.models ?? []).find((m) => m.id === modelId);
  return JSON.stringify(a?.override ?? null) === JSON.stringify(b?.override ?? null) && !!a?.missing === !!b?.missing;
}

/**
 * 失焦 / 改地区时的自动获取要不要先停一下（返回原因；null = 可以直接发）：
 * - 明文 http 指向公网地址：密钥会不加密地发出去，等用户看到警告后自己点「拉取模型」；
 * - 已保存的服务改到了另一个主机、密钥还是原来那把：先别把旧密钥发给新主机。
 * 本机 / 局域网地址不受影响。CLI 不发 HTTP 请求（它的列表问本机 CLI 自己）。
 */
export function autoFetchHold(draft: ProviderEntry, original: ProviderEntry | null): "plainHttp" | "hostChanged" | null {
  if (protocolOf(draft) === "cli") return null;
  const base = apiBase({ ...draft, baseUrl: cleanBase(draft.baseUrl) });
  const host = hostOf(base);
  if (!host) return null;
  const hasKey = !!draft.apiKey.trim();
  if (hasKey && /^http:\/\//i.test(base) && !isPrivateHost(host)) return "plainHttp";
  if (original && hasKey && draft.apiKey === original.apiKey && protocolOf(original) !== "cli") {
    const before = hostOf(apiBase(original));
    if (before && before !== host && !isPrivateHost(host)) return "hostChanged";
  }
  return null;
}

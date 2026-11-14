/**
 * 浏览器相关的隐私设置（config.json）：宿主落库前、采集引擎截图前都按它判断。
 *   excluded_domains           按域名排除：不记网址 / 标题，这些页面在前台时也不截图（含子域名）
 *   browser_skip_incognito     无痕 / InPrivate 窗口：默认 true，不记网址 / 标题，扩展看得见的无痕窗口也不截图
 *   browser_extension_enabled  默认 true；false 时宿主照常应答扩展但什么都不写
 * 写错的条目忽略，不影响其他设置（不像截图规则那样整份拒收）。
 */
import { normalizeDomainRule } from "./browser-url.js";

export type BrowserPolicy = {
  enabled: boolean;
  skipIncognito: boolean;
  excludedDomains: string[];
};

export function readBrowserPolicy(config: unknown): BrowserPolicy {
  const raw = config !== null && typeof config === "object" && !Array.isArray(config) ? config as Record<string, unknown> : {};
  const rules = Array.isArray(raw.excluded_domains) ? raw.excluded_domains : [];
  return {
    enabled: raw.browser_extension_enabled !== false,
    skipIncognito: raw.browser_skip_incognito !== false,
    excludedDomains: [...new Set(rules.map(normalizeDomainRule).filter((rule): rule is string => rule !== null))],
  };
}

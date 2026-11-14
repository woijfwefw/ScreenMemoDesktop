/**
 * 浏览器扩展送来的网址在落库前统一过一遍：去掉账号口令、会话 / 令牌类参数、带令牌的片段，
 * 算出用于显示和按域名排除的域名，从搜索引擎的结果页网址里取出搜索词。
 * 宿主（desktop/browser/host.ts）、采集引擎（按域名跳过截图）和数据层（抽屉显示）共用。
 */
import { domainToASCII, domainToUnicode } from "node:url";

const MAX_URL = 2048;

/** 参数名命中就整个去掉：OAuth 回调、会话 id、签名链接、一次性票据 */
const SENSITIVE_PARAM = new RegExp(
  "^(access_token|id_token|refresh_token|token|auth|authorization|code|state|session|sessionid|session_id|sid|jsessionid|phpsessid"
    + "|key|api_key|apikey|password|passwd|pwd|secret|client_secret|signature|sig|otp|ticket|nonce"
    + "|x-amz-[a-z-]+|x-goog-[a-z-]+)$",
  "i",
);
const SENSITIVE_FRAGMENT = /(^|[&#])(access_token|id_token|refresh_token|token|code)=/i;
const WEB_PROTOCOLS = new Set(["http:", "https:", "ftp:"]);
/** 这些协议的网址本身就是内容（整页 HTML、二进制），只留协议名 */
const OPAQUE_PROTOCOLS = new Set(["data:", "blob:", "javascript:"]);

/** 落库前的网址：无法解析返回 null；data:/blob:/javascript: 只留协议名。 */
export function sanitizeUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (OPAQUE_PROTOCOLS.has(url.protocol)) return url.protocol;
  url.username = "";
  url.password = "";
  for (const name of [...new Set(url.searchParams.keys())]) {
    if (SENSITIVE_PARAM.test(name)) url.searchParams.delete(name);
  }
  if (url.hash && SENSITIVE_FRAGMENT.test(url.hash)) url.hash = "";
  const text = url.href;
  return text.length > MAX_URL ? text.slice(0, MAX_URL) : text;
}

/** 网页的域名（小写 ASCII，去掉 www.）；浏览器内部页、本地文件等返回 null。 */
export function domainOf(url: string | null | undefined): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!WEB_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) return null;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  return host.startsWith("www.") ? host.slice(4) : host;
}

/** 显示用：xn-- 形式的域名转回 Unicode（例如 中文.com） */
export function displayDomain(domain: string | null | undefined): string | null {
  if (!domain) return null;
  return domainToUnicode(domain) || domain;
}

/**
 * 用户写的排除规则 → 规范域名。接受 `example.com`、`*.example.com`、`https://www.example.com/path`、
 * Unicode 域名；去掉 www.、端口、路径。不是域名的返回 null。
 */
export function normalizeDomainRule(rule: unknown): string | null {
  if (typeof rule !== "string") return null;
  let text = rule.trim().toLowerCase();
  if (!text) return null;
  text = text.replace(/^\*\./, "");
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(text)) text = `http://${text}`;
  let host: string;
  try {
    host = new URL(text).hostname;
  } catch {
    return null;
  }
  host = domainToASCII(host).replace(/\.$/, "");
  if (!host || (!host.includes(".") && host !== "localhost")) return null;
  return host.startsWith("www.") ? host.slice(4) : host;
}

/** 域名是否命中排除清单：规则本身或它的子域名（mail.example.com 命中 example.com，notexample.com 不命中）。 */
export function domainMatches(domain: string | null | undefined, rules: readonly string[]): boolean {
  if (!domain || rules.length === 0) return false;
  const host = domain.toLowerCase();
  return rules.some((rule) => host === rule || host.endsWith(`.${rule}`));
}

type SearchRule = { engine: string; host: RegExp; path: RegExp; params: readonly string[] };

/**
 * 常见搜索引擎与站内搜索的结果页。面向全球用户：不只 Google / Bing，
 * 也有 Baidu、Yandex、Naver、Yahoo! JAPAN、Seznam、Qwant 等各地区常用的引擎。
 */
const SEARCH_RULES: readonly SearchRule[] = [
  { engine: "google", host: /(^|\.)google\.[a-z.]+$/, path: /^\/search$/, params: ["q"] },
  { engine: "bing", host: /(^|\.)bing\.com$/, path: /^\/search$/, params: ["q"] },
  { engine: "duckduckgo", host: /(^|\.)duckduckgo\.com$/, path: /^\/(html\/?)?$/, params: ["q"] },
  { engine: "baidu", host: /(^|\.)baidu\.com$/, path: /^\/s$/, params: ["wd", "word"] },
  { engine: "yandex", host: /(^|\.)(yandex\.[a-z.]+|ya\.ru)$/, path: /^\/search\/?$/, params: ["text"] },
  { engine: "yahoo", host: /^search\.yahoo\.(com|co\.jp)$/, path: /^\/search/, params: ["p"] },
  { engine: "naver", host: /^(m\.)?search\.naver\.com$/, path: /^\/search\.naver$/, params: ["query"] },
  { engine: "ecosia", host: /(^|\.)ecosia\.org$/, path: /^\/search$/, params: ["q"] },
  { engine: "brave", host: /^search\.brave\.com$/, path: /^\/search$/, params: ["q"] },
  { engine: "startpage", host: /(^|\.)startpage\.com$/, path: /^\/(sp|do)\/search$/, params: ["query", "q"] },
  { engine: "qwant", host: /(^|\.)qwant\.com$/, path: /^\/$/, params: ["q"] },
  { engine: "seznam", host: /^search\.seznam\.cz$/, path: /^\/$/, params: ["q"] },
  { engine: "sogou", host: /(^|\.)sogou\.com$/, path: /^\/(web|sogou)$/, params: ["query"] },
  { engine: "so360", host: /^(www\.)?so\.com$/, path: /^\/s$/, params: ["q"] },
  { engine: "kagi", host: /(^|\.)kagi\.com$/, path: /^\/search$/, params: ["q"] },
  { engine: "youtube", host: /(^|\.)youtube\.com$/, path: /^\/results$/, params: ["search_query"] },
  { engine: "bilibili", host: /^search\.bilibili\.com$/, path: /^\/(all|video)?$/, params: ["keyword"] },
  { engine: "github", host: /^github\.com$/, path: /^\/search$/, params: ["q"] },
  { engine: "wikipedia", host: /(^|\.)wikipedia\.org$/, path: /^\/w\/index\.php$/, params: ["search"] },
  { engine: "amazon", host: /(^|\.)amazon\.[a-z.]+$/, path: /^\/s\/?$/, params: ["k"] },
  { engine: "reddit", host: /(^|\.)reddit\.com$/, path: /^\/search\/?$/, params: ["q"] },
  { engine: "x", host: /^(x|twitter)\.com$/, path: /^\/search$/, params: ["q"] },
  { engine: "stackoverflow", host: /^stackoverflow\.com$/, path: /^\/search$/, params: ["q"] },
  { engine: "zhihu", host: /(^|\.)zhihu\.com$/, path: /^\/search$/, params: ["q"] },
];

/** 结果页网址里的搜索词；不是已知的搜索页返回 null。 */
export function searchQueryOf(url: string | null | undefined): { engine: string; query: string } | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!WEB_PROTOCOLS.has(parsed.protocol)) return null;
  const host = parsed.hostname.toLowerCase();
  for (const rule of SEARCH_RULES) {
    if (!rule.host.test(host) || !rule.path.test(parsed.pathname)) continue;
    for (const name of rule.params) {
      const value = parsed.searchParams.get(name)?.replace(/\s+/g, " ").trim();
      if (value) return { engine: rule.engine, query: value.slice(0, 500) };
    }
  }
  return null;
}

/**
 * 浏览器扩展送来的网址在落库前统一过一遍：去掉账号口令、会话 / 令牌 / 个人标识类参数、带这些参数的片段，
 * 非网页协议只留协议和主机（本地文件只留文件名），算出用于显示和按域名排除的域名，从搜索结果页网址里取出搜索词。
 * 宿主（desktop/browser/host.ts）、采集引擎（按域名跳过截图）和数据层（抽屉显示）共用。
 */
import { domainToASCII, domainToUnicode } from "node:url";

const MAX_URL = 2048;

/** 参数名完全等于这些就去掉：OAuth 回调、会话 id、签名链接、一次性票据、个人标识（login_hint 是 OAuth / OIDC 登录页带的邮箱或账号） */
const SENSITIVE_EXACT = new Set([
  "code", "state", "sid", "phpsessid", "key", "apikey", "pwd", "signature", "sig", "otp", "ticket", "nonce", "jwt",
  "csrf", "xsrf", "key-pair-id",
  "uid", "userid", "user_id", "username", "login_hint", "msisdn",
]);
/**
 * 名字里含这些（不分大小写）：access_token、resetPasswordToken、client_secret、JSESSIONID、oauth_verifier、Authorization…；
 * 个人标识也按片段认：email、emailAddress、user_email、mailbox、phone、phoneNumber、mobile、mobileNumber、mobileNo、userMobile，
 * 别的语言的电话号码：telefono、telefone、telefonnummer、celular、shouji（手机）（退订链接、注册 / 验证码页常带）
 */
const SENSITIVE_PART = /token|secret|passw|session|auth|mail|phone|mobile|telefon|celular|shouji/;
/** 以这些结尾：api_key、private_key、x_sig… */
const SENSITIVE_SUFFIX = /(_key|_sig)$/;
/** 云存储的签名参数整族：X-Amz-Signature、X-Goog-Credential… */
const SENSITIVE_PREFIX = /^(x-amz-|x-goog-)/;
/**
 * 名字里有一个单词是这些（按下划线、连字符、点、驼峰断词）：tel、telNo、tel_no、tel-number、userTel、contactTel、TELNO、telnr、
 * numeroMovil。tel、movil 太短，不能按片段认（hotel、telemetry、intel、satellite、automovil 里都有）
 */
const TEL_WORDS = new Set(["tel", "telno", "telnum", "telnumber", "telnr", "movil"]);
/**
 * 值里有邮箱地址：参数名认不出（to、u、recipient、who…）也删。只认「本地部分@域名.字母顶级域」，
 * @alice、pkg@1.2.3 这类不是邮箱的不动；国际化域名也认
 */
const EMAIL_VALUE = /[^\s@<>()"',;:/?#&=]+@(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}{2,}(?![\p{L}\p{N}-])/u;
/**
 * 值里嵌着的网址 / 查询串的参数名（ReturnUrl=/connect/authorize?client_id=…&login_hint=…）。
 * 名字最长 64 个字符：base64 这类长串末尾的 = 不当参数
 */
const NESTED_PARAM = /(?:^|[?&#;])([^=&?#;/\s]{1,64})=/g;
/**
 * 最多再解开几层编码：跳转参数里嵌着的登录地址常常整个再编码一次（login_hint=alice%40contoso.com 进了 ReturnUrl 就成了 %2540），
 * 再跳一次又多一层
 */
const MAX_EXTRA_DECODES = 3;

function hasTelWord(name: string): boolean {
  return name.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/).some((word) => TEL_WORDS.has(word));
}

/** 这个查询参数名是不是令牌、口令、会话或个人标识（落库前要删掉） */
export function isSensitiveParam(name: string): boolean {
  const n = name.trim().toLowerCase();
  if (!n) return false;
  return SENSITIVE_EXACT.has(n) || SENSITIVE_PART.test(n) || SENSITIVE_SUFFIX.test(n) || SENSITIVE_PREFIX.test(n)
    || hasTelWord(name.trim());
}

/** 文字（已解码）里带着邮箱地址 */
function carriesEmail(value: string): boolean {
  return value.includes("@") && EMAIL_VALUE.test(value);
}

const WEB_PROTOCOLS = new Set(["http:", "https:", "ftp:"]);
/** 这些协议的网址本身就是内容（整页 HTML、二进制），只留协议名 */
const OPAQUE_PROTOCOLS = new Set(["data:", "blob:", "javascript:"]);

/**
 * 解开一层 %XX 编码（+ 当空格）。坏掉的 % 序列（50%off、截断的多字节字符）原样留着，别处照样解开：
 * 整串交给 decodeURIComponent 的话，一处坏了整串都不解，后面编码过的邮箱就认不出来
 */
function decodeOnce(value: string): string {
  return value.replace(/\+/g, " ").replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      // 这一串里有坏掉的多字节字符：只解开其中的 ASCII
      return run.replace(/%[0-7][0-9a-f]/gi, (byte) => String.fromCharCode(parseInt(byte.slice(1), 16)));
    }
  });
}

/** 原文和逐层解开的各层（只在还有 % 编码时往下解，最多再解 MAX_EXTRA_DECODES 层） */
function decodedLayers(text: string): string[] {
  const layers = [text];
  let current = text;
  for (let round = 0; round < MAX_EXTRA_DECODES && current.includes("%"); round += 1) {
    const next = decodeOnce(current);
    if (next === current) break;
    layers.push(next);
    current = next;
  }
  return layers;
}

/**
 * 参数值（URLSearchParams 已解开一层）带着个人信息：哪一层解开后有邮箱地址，或者嵌着的网址 / 查询串里有敏感参数
 * （ReturnUrl 里的 login_hint、state、id_token…）。整个参数都删
 */
function sensitiveValue(value: string): boolean {
  return decodedLayers(value).some((layer) => {
    if (carriesEmail(layer)) return true;
    for (const match of layer.matchAll(NESTED_PARAM)) {
      if (isSensitiveParam(match[1])) return true;
    }
    return false;
  });
}

/**
 * 片段里像查询串一样带了敏感参数（#access_token=…、#/cb?code=…），或者带着邮箱地址：整个片段都不要。
 * 片段原样带着编码，逐层解开都看一遍（#/verify?addr=alice%2540example.com）
 */
function sensitiveFragment(hash: string): boolean {
  return decodedLayers(hash).some((layer) => {
    for (const match of layer.matchAll(/(?:^|[#&?;/])([^=&?#;/]+)=/g)) {
      if (isSensitiveParam(decodeOnce(match[1]))) return true;
    }
    return carriesEmail(layer);
  });
}

/** 非网页协议：只留协议加主机（chrome://settings、chrome-extension://<id>）；本地文件只留文件名；没有主机的只留协议名（about: 留页面名） */
function reduceNonWeb(url: URL): string {
  if (url.protocol === "file:") {
    // 目录（以 / 结尾）的名字可能就是用户名（file:///C:/Users/alice/），只留协议
    const name = url.pathname.endsWith("/") ? "" : url.pathname.split("/").filter(Boolean).pop() ?? "";
    return `file:${name}`;
  }
  if (url.host) return `${url.protocol}//${url.host}`;
  if (url.protocol === "about:" && /^[a-z0-9-]{1,40}$/i.test(url.pathname)) return `about:${url.pathname}`;
  return url.protocol;
}

/**
 * 落库前的网址：无法解析返回 null；data:/blob:/javascript: 只留协议名；其他非网页协议见 reduceNonWeb。
 * 网页地址去掉 user:password@、敏感参数（isSensitiveParam）、值里带邮箱地址或嵌着敏感参数的参数（sensitiveValue，
 * 多编码了几层也解开看）和带这些的片段，超长截断。
 */
export function sanitizeUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (OPAQUE_PROTOCOLS.has(url.protocol)) return url.protocol;
  if (!WEB_PROTOCOLS.has(url.protocol)) return reduceNonWeb(url).slice(0, MAX_URL);
  url.username = "";
  url.password = "";
  for (const name of [...new Set(url.searchParams.keys())]) {
    if (isSensitiveParam(name) || url.searchParams.getAll(name).some(sensitiveValue)) url.searchParams.delete(name);
  }
  if (url.hash && sensitiveFragment(url.hash)) url.hash = "";
  const text = url.href;
  return text.length > MAX_URL ? text.slice(0, MAX_URL) : text;
}

/** 只记域名（browser_url_detail = 'domain'）：网页地址只留「协议://主机/」，非网页地址 sanitizeUrl 已经缩短过，原样返回 */
export function originOnly(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return WEB_PROTOCOLS.has(parsed.protocol) && parsed.host ? `${parsed.protocol}//${parsed.host}/` : url;
  } catch {
    return url;
  }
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

/**
 * 非网页地址里嵌着的网页地址的域名，只用来做排除判断：
 * chrome-extension://<PDF 查看器>/viewer.html?file=https%3A%2F%2Fbank.example%2Fa.pdf、view-source:https://…、blob:https://…。
 * 网页地址本身、没有嵌入地址的返回 null。要传原始网址（清洗后路径已经没了）。
 */
export function embeddedDomainOf(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (WEB_PROTOCOLS.has(url.protocol)) return null;
  let text = `${url.pathname}${url.search}${url.hash}`;
  for (let round = 0; round < 3; round += 1) {
    const decoded = decodeOnce(text);
    if (decoded === text) break;
    text = decoded;
  }
  const match = /(?:https?|ftp):\/\/[^\s"'<>\\^`{|}]+/i.exec(text);
  return match ? domainOf(match[0]) : null;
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

/**
 * params：从前往后取第一个有值的作为搜索词；strip：「记录搜索词」关闭时要从网址里删掉的参数
 * （除了搜索词本身，还有引擎自己带的「原始输入」「上一次搜索」这类同样是搜索词的参数）；
 * keep：只留这些参数，别的参数连同片段一起删。给参数多、还在不断加新参数的结果页用：Google 的 gs_lp、gs_ssp、si、stick
 * 这类参数把输入内容编码在里面（base64 的 protobuf），百度的 rsv_* 一族，要删的列不全，只能列要留的。
 */
type SearchRule = {
  engine: string;
  host: RegExp;
  path: RegExp;
  params: readonly string[];
  strip?: readonly string[];
  keep?: readonly string[];
};

/** Google 结果页关掉「记录搜索词」后留下的参数：界面语言、地区、结果类型（图片 / 新闻…）、翻页、安全搜索这类，都不含输入内容 */
const GOOGLE_KEEP = ["hl", "gl", "lr", "cr", "tbm", "udm", "start", "num", "safe", "filter", "nfpr", "pws", "ie", "oe", "sourceid", "client"];
/**
 * 百度网页搜索同理：rsv_* 一族参数多（rsv_pq、rsv_t、rsv_sug1…），prefixsug 是选联想词前敲到一半的输入，
 * 只留编码、来源、结果页类型、翻页、时间筛选这些不含输入内容的参数
 */
const BAIDU_KEEP = ["ie", "f", "tn", "ch", "pn", "rn", "ct", "cl", "lm", "gpc", "rqlang"];
/**
 * 所有搜索页上都按名字删的「原始输入」「上一次搜索」参数：oq（Yahoo、Seznam、搜狗、YouTube…：输入法里转换前的读音、打错的字）、
 * pq（Bing、360、DuckDuckGo 的上一次搜索）、oquery、acq（Naver）、prefixsug（百度）、sprefix（Amazon）。
 * 这些值常常不是搜索词的开头（carriesTerm 认不出），只能按名字删；只在已知搜索页上删，误删的只是不要紧的参数
 */
const RAW_INPUT_PARAMS = ["oq", "pq", "oquery", "acq", "prefixsug", "sprefix"];

/**
 * 常见搜索引擎与站内搜索的结果页。面向全球用户：不只 Google / Bing，
 * 也有 Baidu、Yandex、Naver、Yahoo! JAPAN、Seznam、Qwant 等各地区常用的引擎；图片、视频、新闻搜索也算。
 */
const SEARCH_RULES: readonly SearchRule[] = [
  { engine: "google", host: /(^|\.)google\.[a-z.]+$/, path: /^\/search$/, params: ["q"], keep: GOOGLE_KEEP },
  {
    // 结果页，以及从视频结果点进去的播放页（/videos/riverview/relatedvideo?q=…&qpvt=…）
    engine: "bing", host: /(^|\.)bing\.com$/, path: /^\/(((images|videos|news)\/)?search|shop)$|^\/videos\/riverview\//,
    params: ["q"], strip: ["q", "pq", "qpvt"],
  },
  // html.duckduckgo.com/html/、lite.duckduckgo.com/lite/（不跑脚本的版本）
  { engine: "duckduckgo", host: /(^|\.)duckduckgo\.com$/, path: /^\/((html|lite)\/?)?$/, params: ["q"] },
  { engine: "baidu", host: /(^|\.)baidu\.com$/, path: /^\/s$/, params: ["wd", "word"], keep: BAIDU_KEEP },
  {
    engine: "baidu", host: /^image\.baidu\.com$/, path: /^\/search\/(index|flip|detail)$/, params: ["word", "queryWord"],
    strip: ["word", "queryWord", "oq", "prefixsug"],
  },
  { engine: "yandex", host: /(^|\.)(yandex\.[a-z.]+|ya\.ru)$/, path: /^\/((images|video)\/)?search\/?$/, params: ["text"] },
  {
    engine: "yahoo", host: /^([a-z]{2}\.)?((images|video|news)\.)?search\.yahoo\.(com|co\.jp)$/,
    path: /^\/((image|video)\/)?search/, params: ["p"],
  },
  // acq：选自动补全之前敲进去的内容
  { engine: "naver", host: /^(m\.)?search\.naver\.com$/, path: /^\/search\.naver$/, params: ["query"], strip: ["query", "oquery", "acq"] },
  { engine: "ecosia", host: /(^|\.)ecosia\.org$/, path: /^\/(search|images|videos|news)$/, params: ["q"] },
  { engine: "brave", host: /^search\.brave\.com$/, path: /^\/(search|images|videos|news)$/, params: ["q"] },
  { engine: "startpage", host: /(^|\.)startpage\.com$/, path: /^\/(sp|do)\/search$/, params: ["query", "q"] },
  { engine: "qwant", host: /(^|\.)qwant\.com$/, path: /^\/$/, params: ["q"] },
  { engine: "seznam", host: /^search\.seznam\.cz$/, path: /^\/$/, params: ["q"], strip: ["q", "oq"] },
  { engine: "sogou", host: /(^|\.)sogou\.com$/, path: /^\/(web|sogou)$/, params: ["query"], strip: ["query", "oq"] },
  { engine: "sogou", host: /^pic\.sogou\.com$/, path: /^\/(pics|d)$/, params: ["query"], strip: ["query", "oq"] },
  { engine: "so360", host: /^(www\.)?so\.com$/, path: /^\/s$/, params: ["q"], strip: ["q", "pq"] },
  { engine: "so360", host: /^image\.so\.com$/, path: /^\/(i|view)$/, params: ["q"], strip: ["q", "pq"] },
  { engine: "kagi", host: /(^|\.)kagi\.com$/, path: /^\/(search|images|videos|news)$/, params: ["q"] },
  { engine: "youtube", host: /(^|\.)youtube\.com$/, path: /^\/results$/, params: ["search_query"], strip: ["search_query", "oq"] },
  { engine: "bilibili", host: /^search\.bilibili\.com$/, path: /^\/(all|video)?$/, params: ["keyword"] },
  { engine: "github", host: /^github\.com$/, path: /^\/search$/, params: ["q"] },
  // /w/index.php?search=…，以及 /wiki/Special:Search?search=…（页名各语言不同：Spezial:Suche、特別:検索…，
  // 所以 /wiki/ 下的页面都看 search 参数；普通条目没有这个参数，不受影响）
  { engine: "wikipedia", host: /(^|\.)wikipedia\.org$/, path: /^\/(w\/index\.php|wiki\/[^/]+)$/, params: ["search"] },
  // sprefix：选联想词之前敲进去的内容，后面跟着「,aps,耗时」（sprefix=hiv+te%2Caps%2C312）；
  // 老式地址 /s/ref=nb_sb_noss?…&field-keywords=…
  {
    engine: "amazon", host: /(^|\.)amazon\.[a-z.]+$/, path: /^\/s(\/|$)/, params: ["k", "field-keywords"],
    strip: ["k", "field-keywords", "sprefix"],
  },
  // 全站搜索和版块内搜索（/r/<版块>/search）
  { engine: "reddit", host: /(^|\.)reddit\.com$/, path: /^\/(r\/[^/]+\/)?search\/?$/, params: ["q"] },
  { engine: "x", host: /^(x|twitter)\.com$/, path: /^\/search$/, params: ["q"] },
  { engine: "stackoverflow", host: /^stackoverflow\.com$/, path: /^\/search$/, params: ["q"] },
  { engine: "zhihu", host: /(^|\.)zhihu\.com$/, path: /^\/search$/, params: ["q"] },
];

function searchPage(url: string | null | undefined): { parsed: URL; rule: SearchRule } | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!WEB_PROTOCOLS.has(parsed.protocol)) return null;
  const host = parsed.hostname.toLowerCase();
  const rule = SEARCH_RULES.find((r) => r.host.test(host) && r.path.test(parsed.pathname));
  return rule ? { parsed, rule } : null;
}

const searchText = (value: string) => value.replace(/\s+/g, " ").trim();

/** 这一页的搜索词（整理过空白，没截断）；没有返回 null */
function searchTermOf(parsed: URL, rule: SearchRule): string | null {
  for (const name of rule.params) {
    const value = searchText(parsed.searchParams.get(name) ?? "");
    if (value) return value;
  }
  return null;
}

/** 结果页网址里的搜索词；不是已知的搜索页返回 null。 */
export function searchQueryOf(url: string | null | undefined): { engine: string; query: string } | null {
  const hit = searchPage(url);
  if (!hit) return null;
  const query = searchTermOf(hit.parsed, hit.rule);
  return query ? { engine: hit.rule.engine, query: query.slice(0, 500) } : null;
}

/**
 * 参数值是不是搜索词的一份或一截：和搜索词相同（Bing 图片的 qpvt）、是它的开头（敲到一半就选了联想词：百度的 prefixsug、
 * Naver 的 acq、Bing 的 pq），或者把整个搜索词包在里面（两个字以上才比，免得一个字母的搜索词把什么都删了）。
 * 敲到一半的输入后面还可能跟着引擎自己加的后缀（Amazon 的 sprefix=hiv+te,aps,312）：逗号前面那段是搜索词的开头也算。
 * 值有时多编码了一层（prefixsug=hiv%2520te），解开一层再比一次。只在已知搜索页上用，误删的只是不要紧的参数。
 */
function carriesTerm(value: string, term: string): boolean {
  for (const raw of new Set([value, decodeOnce(value)])) {
    const text = searchText(raw).toLowerCase();
    if (!text) continue;
    if (term.startsWith(text) || (term.length >= 2 && text.includes(term))) return true;
    const head = searchText(text.split(",")[0]);
    if (head && head !== text && term.startsWith(head)) return true;
  }
  return false;
}

/**
 * 「记录搜索词」关闭时：从已知搜索结果页的网址里删掉搜索词参数；别的网址原样返回。宿主落库和数据层读取都用这一个。
 * 有 keep 的规则只留 keep 里的参数、去掉片段；别的规则删 strip（没有就是 params）里的参数和「原始输入」类参数
 * （RAW_INPUT_PARAMS），再删值带着搜索词的参数（carriesTerm：引擎另带的一份、敲到一半的输入）。
 */
export function stripSearchQuery(url: string | null): string | null {
  const hit = searchPage(url);
  if (!hit) return url;
  const { parsed, rule } = hit;
  const term = searchTermOf(parsed, rule)?.toLowerCase() ?? null;
  const named = new Set([...(rule.strip ?? rule.params), ...RAW_INPUT_PARAMS]);
  const keep = rule.keep ? new Set(rule.keep) : null;
  let changed = false;
  for (const name of [...new Set(parsed.searchParams.keys())]) {
    const drop = keep
      ? !keep.has(name)
      : named.has(name) || (term !== null && parsed.searchParams.getAll(name).some((value) => carriesTerm(value, term)));
    if (drop) {
      parsed.searchParams.delete(name);
      changed = true;
    }
  }
  if (keep && parsed.hash) {
    parsed.hash = "";
    changed = true;
  }
  return changed ? parsed.href : url;
}

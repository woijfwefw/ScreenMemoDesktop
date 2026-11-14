import { describe, expect, it } from "vitest";
import { displayDomain, domainMatches, domainOf, normalizeDomainRule, sanitizeUrl, searchQueryOf } from "./browser-url.js";
import { readBrowserPolicy } from "./browser-policy.js";

describe("sanitizeUrl", () => {
  it("去掉账号口令、令牌类参数和带令牌的片段，别的参数原样保留", () => {
    expect(sanitizeUrl("https://user:pw@example.com/a?b=1&access_token=xyz&page=2")).toBe("https://example.com/a?b=1&page=2");
    expect(sanitizeUrl("https://app.example/cb?code=abc&state=s1")).toBe("https://app.example/cb");
    expect(sanitizeUrl("https://app.example/#access_token=abc&expires=1")).toBe("https://app.example/");
    expect(sanitizeUrl("https://mail.example/#inbox/123")).toBe("https://mail.example/#inbox/123");
    expect(sanitizeUrl("https://s3.example/f.pdf?X-Amz-Signature=deadbeef&X-Amz-Date=1")).toBe("https://s3.example/f.pdf");
    expect(sanitizeUrl("https://example.com/search?q=a+b")).toBe("https://example.com/search?q=a+b");
  });

  it("data: / blob: / javascript: 只留协议名；解析不了的返回 null；超长截断", () => {
    expect(sanitizeUrl("data:text/html,<h1>secret</h1>")).toBe("data:");
    expect(sanitizeUrl("blob:https://example.com/123")).toBe("blob:");
    expect(sanitizeUrl("not a url")).toBeNull();
    expect(sanitizeUrl(42)).toBeNull();
    expect(sanitizeUrl(`https://example.com/${"x".repeat(5000)}`)?.length).toBe(2048);
  });
});

describe("domainOf / displayDomain", () => {
  it("小写、去掉 www.；浏览器内部页和本地文件没有域名", () => {
    expect(domainOf("https://WWW.Example.COM/path")).toBe("example.com");
    expect(domainOf("http://localhost:3000/")).toBe("localhost");
    expect(domainOf("chrome://settings/")).toBeNull();
    expect(domainOf("file:///C:/notes.txt")).toBeNull();
    expect(domainOf(null)).toBeNull();
  });

  it("国际化域名存 punycode、显示转回 Unicode", () => {
    const domain = domainOf("https://例子.测试/");
    expect(domain).toBe("xn--fsqu00a.xn--0zwm56d");
    expect(displayDomain(domain)).toBe("例子.测试");
  });
});

describe("normalizeDomainRule / domainMatches", () => {
  it("用户写网址、*.、大小写、Unicode 都规范成域名；不是域名的丢掉", () => {
    expect(normalizeDomainRule("https://www.Bank.example/login")).toBe("bank.example");
    expect(normalizeDomainRule("*.bank.example")).toBe("bank.example");
    expect(normalizeDomainRule(" Mail.Example.com ")).toBe("mail.example.com");
    expect(normalizeDomainRule("例子.测试")).toBe("xn--fsqu00a.xn--0zwm56d");
    expect(normalizeDomainRule("not-a-domain")).toBeNull();
    expect(normalizeDomainRule("")).toBeNull();
    expect(normalizeDomainRule(3)).toBeNull();
  });

  it("命中规则本身和子域名，不命中只是后缀相同的别的域名", () => {
    const rules = ["bank.example"];
    expect(domainMatches("bank.example", rules)).toBe(true);
    expect(domainMatches("online.bank.example", rules)).toBe(true);
    expect(domainMatches("notbank.example", rules)).toBe(false);
    expect(domainMatches(null, rules)).toBe(false);
    expect(domainMatches("bank.example", [])).toBe(false);
  });

  it("readBrowserPolicy：默认跳过无痕、接收扩展；写错的规则忽略并去重", () => {
    expect(readBrowserPolicy({})).toEqual({ enabled: true, skipIncognito: true, excludedDomains: [] });
    expect(readBrowserPolicy({
      excluded_domains: ["Bank.example", "*.bank.example", 7, "nope"],
      browser_skip_incognito: false,
      browser_extension_enabled: false,
    })).toEqual({ enabled: false, skipIncognito: false, excludedDomains: ["bank.example"] });
    expect(readBrowserPolicy(null).enabled).toBe(true);
  });
});

describe("searchQueryOf", () => {
  it("各地区常用的搜索引擎和站内搜索", () => {
    expect(searchQueryOf("https://www.google.co.jp/search?q=%E6%9D%B1%E4%BA%AC&hl=ja")).toEqual({ engine: "google", query: "東京" });
    expect(searchQueryOf("https://www.bing.com/search?q=rust+lifetimes")).toEqual({ engine: "bing", query: "rust lifetimes" });
    expect(searchQueryOf("https://www.baidu.com/s?wd=%E5%A4%A9%E6%B0%94")).toEqual({ engine: "baidu", query: "天气" });
    expect(searchQueryOf("https://yandex.ru/search/?text=погода")).toEqual({ engine: "yandex", query: "погода" });
    expect(searchQueryOf("https://search.naver.com/search.naver?query=날씨")).toEqual({ engine: "naver", query: "날씨" });
    expect(searchQueryOf("https://duckduckgo.com/?q=privacy")).toEqual({ engine: "duckduckgo", query: "privacy" });
    expect(searchQueryOf("https://www.youtube.com/results?search_query=lofi")).toEqual({ engine: "youtube", query: "lofi" });
    expect(searchQueryOf("https://github.com/search?q=sqlite+wal&type=code")).toEqual({ engine: "github", query: "sqlite wal" });
  });

  it("不是搜索页、没有搜索词的返回 null", () => {
    expect(searchQueryOf("https://www.google.com/maps?q=paris")).toBeNull();
    expect(searchQueryOf("https://www.bing.com/search?q=")).toBeNull();
    expect(searchQueryOf("https://example.com/search?q=x")).toBeNull();
    expect(searchQueryOf("chrome://history/?q=x")).toBeNull();
    expect(searchQueryOf(null)).toBeNull();
  });
});

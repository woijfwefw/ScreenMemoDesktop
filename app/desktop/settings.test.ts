import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./shared/db.js", () => ({ openDatabase: () => ({ prepare: () => ({ get: () => ({ count: 0 }) }), close() {} }) }));
// 写盘测试用的临时数据目录（不碰真实的 %APPDATA%）
const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("./shared/paths.js", () => ({ dataDir: () => tmp.dir }));

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aiSettingsFromJson, MAX_EXCLUDED_DOMAINS, normalizeDomainInput, parseAiSettings, settingsCommands } from "./settings.js";
import { readBrowserPolicy } from "./shared/browser-policy.js";
import { domainMatches, domainOf, normalizeDomainRule } from "./shared/browser-url.js";

const full = {
  version: 2,
  providers: [
    {
      id: "p1",
      name: "Mock",
      provider: "custom",
      apiKey: "sk-test-good",
      baseUrl: "http://127.0.0.1:18080/v1",
      effort: "",
      protocol: "anthropic",
      models: [
        { id: "gpt-5.1", caps: { kind: "chat", vision: true, imageOut: false, toolCall: true, reasoning: true, contextTokens: 400000 } },
        { id: "my-model", manual: true, override: { vision: true } },
        { id: "old", missing: true },
      ],
      modelsAt: 1762930000000,
      noList: true,
    },
    { id: "c", name: "Claude Code CLI", provider: "claude-cli", apiKey: "", baseUrl: "C:\\npm\\claude.cmd", effort: "medium" },
  ],
  contexts: {
    chat: { providerId: "p1", model: "gpt-5.1", inputPricePerMillion: 1.25, outputPricePerMillion: 10 },
    segments: { providerId: "", model: "", inputPricePerMillion: null, outputPricePerMillion: null },
  },
  promptAddons: { chat: "x" },
};

describe("ai.json 白名单解析", () => {
  it("v2 整份往返不丢字段", () => {
    const once = parseAiSettings(full);
    expect(once).toEqual(full);
    expect(parseAiSettings(JSON.parse(JSON.stringify(once)))).toEqual(full);
  });

  it("旧文件原样读入，并带上 version: 2；缺失的单价写成 null", () => {
    const legacy = {
      providers: [{ id: "a", name: "A", provider: "openai", apiKey: "k", baseUrl: "", effort: "" }],
      contexts: { chat: { providerId: "a", model: "gpt-4o" } },
      promptAddons: { segments: "y" },
    };
    const out = parseAiSettings(legacy);
    expect(out.version).toBe(2);
    expect(out.providers[0]).toEqual({ id: "a", name: "A", provider: "openai", apiKey: "k", baseUrl: "", effort: "" });
    expect(out.contexts.chat).toEqual({ providerId: "a", model: "gpt-4o", inputPricePerMillion: null, outputPricePerMillion: null });
    expect(out.promptAddons).toEqual({ segments: "y" });
  });

  it("丢掉坏条目：非字符串 id、超长 id、重复、坏 kind、负的上下文、未知协议", () => {
    const out = parseAiSettings({
      providers: [
        {
          id: "p",
          protocol: "grpc",
          modelsAt: -5,
          noList: "yes",
          models: [
            { id: 42 },
            { id: "x".repeat(201) },
            { id: " dup " },
            { id: "dup", manual: true },
            { id: "k", caps: { kind: "weird", contextTokens: -1, vision: "yes" } },
            { id: "z", override: { vision: "maybe" } },
            null,
          ],
        },
        { id: "q", models: "nope" },
      ],
    });
    expect(out.providers[0]).toEqual({ id: "p", name: "", provider: "", apiKey: "", baseUrl: "", effort: "", models: [{ id: "dup" }, { id: "k" }, { id: "z" }] });
    expect(out.providers[1]).toEqual({ id: "q", name: "", provider: "", apiKey: "", baseUrl: "", effort: "" });
  });

  it("模型列表最多 2000 条", () => {
    const models = Array.from({ length: 2100 }, (_, i) => ({ id: `m${i}` }));
    expect(parseAiSettings({ providers: [{ id: "p", models }] }).providers[0].models).toHaveLength(2000);
  });

  it("旧版平铺字段迁到 default 服务", () => {
    const out = aiSettingsFromJson({ provider: "deepseek", apiKey: "sk-x", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", segmentsModel: "deepseek-vl" });
    expect(out.providers).toEqual([{ id: "default", name: "默认提供商", provider: "deepseek", apiKey: "sk-x", baseUrl: "https://api.deepseek.com/v1", effort: "" }]);
    expect(out.contexts.chat).toEqual({ providerId: "default", model: "deepseek-chat", inputPricePerMillion: null, outputPricePerMillion: null });
    expect(out.contexts.segments.model).toBe("deepseek-vl");
    expect(out).not.toHaveProperty("apiKey");
    expect(out.version).toBe(2);
  });

  it("browserContext（动态归纳里的浏览器扩展信息）：只留布尔值，坏值和空对象不写", () => {
    expect(parseAiSettings({ ...full, browserContext: { use: false, searchesAndDownloads: true } }).browserContext)
      .toEqual({ use: false, searchesAndDownloads: true });
    expect(parseAiSettings({ browserContext: { use: "no", searchesAndDownloads: true, extra: 1 } }).browserContext)
      .toEqual({ searchesAndDownloads: true });
    for (const bad of [{ use: "no", searchesAndDownloads: 1 }, {}, [true], "on", null, true]) {
      expect(parseAiSettings({ browserContext: bad })).not.toHaveProperty("browserContext");
    }
    // 旧版平铺字段迁移时也不丢
    expect(aiSettingsFromJson({ apiKey: "sk-x", model: "m", browserContext: { use: false } }).browserContext).toEqual({ use: false });
  });

  it("save_ai_settings → ai_settings：browserContext 读写往返不丢", () => {
    tmp.dir = mkdtempSync(join(tmpdir(), "sm-ai-browser-"));
    try {
      settingsCommands.save_ai_settings({ settings: { ...full, browserContext: { use: false, searchesAndDownloads: true, junk: "x" } } });
      const written = JSON.parse(readFileSync(join(tmp.dir, "ai.json"), "utf8"));
      expect(written.browserContext).toEqual({ use: false, searchesAndDownloads: true });
      const read = settingsCommands.ai_settings({});
      expect(read.browserContext).toEqual({ use: false, searchesAndDownloads: true });
      // 渲染端整份读出再整份存回（只改别的字段）：browserContext 照样保留
      settingsCommands.save_ai_settings({ settings: { ...read, promptAddons: { chat: "y" } } });
      expect(settingsCommands.ai_settings({})).toMatchObject({ promptAddons: { chat: "y" }, browserContext: { use: false, searchesAndDownloads: true } });
      // 只开子开关、主开关没写过
      settingsCommands.save_ai_settings({ settings: { ...read, browserContext: { searchesAndDownloads: true } } });
      expect(settingsCommands.ai_settings({}).browserContext).toEqual({ searchesAndDownloads: true });
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  it("没有文件 → 空设置", () => {
    expect(aiSettingsFromJson(undefined)).toEqual({ providers: [], contexts: {}, promptAddons: {}, version: 2 });
  });

  it("save_ai_settings 先写临时文件再改名：落盘的是解析后的整份 v2，不留 .tmp；ai_settings 读回一致", () => {
    tmp.dir = mkdtempSync(join(tmpdir(), "sm-ai-"));
    try {
      settingsCommands.save_ai_settings({ settings: { ...full, junk: 1 } });
      const file = join(tmp.dir, "ai.json");
      expect(existsSync(file)).toBe(true);
      expect(existsSync(`${file}.tmp`)).toBe(false);
      const written = JSON.parse(readFileSync(file, "utf8"));
      expect(written.version).toBe(2);
      expect(written).not.toHaveProperty("junk");
      expect(written.providers[0].models).toHaveLength(3);
      expect(settingsCommands.ai_settings({})).toEqual(written);
      // 再存一次（目标已存在）也是整份替换
      settingsCommands.save_ai_settings({ settings: { providers: [], contexts: {} } });
      expect(JSON.parse(readFileSync(file, "utf8")).providers).toEqual([]);
      expect(existsSync(`${file}.tmp`)).toBe(false);
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });
});

describe("浏览器设置（config.json 的 browser_* / excluded_domains）", () => {
  beforeEach(() => { tmp.dir = mkdtempSync(join(tmpdir(), "sm-browser-")); });
  afterEach(() => { rmSync(tmp.dir, { recursive: true, force: true }); });
  const configFile = () => join(tmp.dir, "config.json");
  const config = () => JSON.parse(readFileSync(configFile(), "utf8"));
  const defaults = { enabled: true, skipIncognito: true, excludedDomains: [], recordSearch: true, recordDownloads: false, urlDetail: "full" };

  it("没有配置文件 → 默认值（接收开、跳过无痕、记录搜索词、不记下载、完整网址、不排除任何网站）", () => {
    expect(settingsCommands.browser_settings({})).toEqual(defaults);
  });

  it("写错类型的键按默认值读；手写的排除规则按宿主同一套规则规范化", () => {
    writeFileSync(configFile(), JSON.stringify({
      browser_extension_enabled: "no", browser_skip_incognito: 0, browser_record_search: null,
      browser_record_downloads: "yes", browser_url_detail: "path",
      excluded_domains: ["*.Example.COM", "https://www.bank.example/login", 42, "not a domain"],
    }));
    expect(settingsCommands.browser_settings({})).toEqual({ ...defaults, excludedDomains: ["example.com", "bank.example"] });
  });

  it("只改传进来的键，其余设置原样保留，不留临时文件", () => {
    const other = { capture_interval_ms: 3000, excluded_apps: ["keepass.exe"], apps: { "chrome.exe": { use_custom: true } }, browser_record_search: false };
    writeFileSync(configFile(), JSON.stringify(other));
    const saved = settingsCommands.save_browser_settings({ enabled: false, urlDetail: "domain" });
    expect(saved).toEqual({ ...defaults, enabled: false, recordSearch: false, urlDetail: "domain" });
    expect(config()).toEqual({ ...other, browser_extension_enabled: false, browser_url_detail: "domain" });
    expect(readdirSync(tmp.dir)).toEqual(["config.json"]);
  });

  it("也接受 { settings } 包一层的写法；全部字段往返", () => {
    const all = { enabled: false, skipIncognito: false, excludedDomains: ["bank.example"], recordSearch: false, recordDownloads: true, urlDetail: "domain" };
    expect(settingsCommands.save_browser_settings({ settings: all })).toEqual(all);
    expect(config()).toEqual({
      browser_extension_enabled: false, browser_skip_incognito: false, excluded_domains: ["bank.example"],
      browser_record_search: false, browser_record_downloads: true, browser_url_detail: "domain",
    });
    expect(settingsCommands.browser_settings({})).toEqual(all);
    // 宿主和引擎读出来的是同一份
    expect(readBrowserPolicy(config())).toMatchObject({ enabled: false, skipIncognito: false, excludedDomains: ["bank.example"] });
  });

  it("类型不对直接报错，config.json 不动", () => {
    writeFileSync(configFile(), JSON.stringify({ capture_interval_ms: 3000 }));
    expect(() => settingsCommands.save_browser_settings({ enabled: "false" })).toThrow("enabled");
    expect(() => settingsCommands.save_browser_settings({ urlDetail: "path" })).toThrow("urlDetail");
    expect(() => settingsCommands.save_browser_settings({ excludedDomains: "a.com" })).toThrow("excludedDomains");
    expect(() => settingsCommands.save_browser_settings(null)).toThrow();
    expect(config()).toEqual({ capture_interval_ms: 3000 });
  });

  it("排除清单保存前规范化、去重，丢掉无效条目；超过上限报错", () => {
    const saved = settingsCommands.save_browser_settings({
      excludedDomains: ["https://www.Example.com/x?y", "example.com", "中文.com", "chrome://settings", "localhost:3000", ""],
    });
    expect(saved.excludedDomains).toEqual(["example.com", "xn--fiq228c.com", "localhost"]);
    expect(config().excluded_domains).toEqual(["example.com", "xn--fiq228c.com", "localhost"]);
    const many = Array.from({ length: MAX_EXCLUDED_DOMAINS + 1 }, (_, i) => `site${i}.example`);
    expect(() => settingsCommands.save_browser_settings({ excludedDomains: many })).toThrow(String(MAX_EXCLUDED_DOMAINS));
  });
});

describe("normalize_domain_rule：主机名或粘贴的网址 → 规范域名", () => {
  const ok = (input: string) => {
    const result = settingsCommands.normalize_domain_rule({ input });
    expect(result.ok).toBe(true);
    return result as { ok: true; domain: string; display: string; subdomains: boolean };
  };
  const fail = (input: unknown) => {
    const result = settingsCommands.normalize_domain_rule({ input });
    expect(result.ok).toBe(false);
    return result as { ok: false; code: string; error: string };
  };

  it("主机名、网址、端口、www.、末尾的点、通配符、大小写和全角字符", () => {
    for (const [input, domain] of [
      ["example.com", "example.com"],
      ["  Example.COM  ", "example.com"],
      ["https://www.example.com:8443/path?q=1#x", "example.com"],
      ["http://user:pass@mail.example.com/", "mail.example.com"],
      ["*.example.com", "example.com"],
      ["example.com.", "example.com"],
      ["ｅｘａｍｐｌｅ．ｃｏｍ", "example.com"],
      ["bank.example/login", "bank.example"],
      ["ftp://files.example.org/pub", "files.example.org"],
      ["localhost:3000", "localhost"],
    ]) expect(ok(input).domain).toBe(domain);
  });

  it("国际化域名存 punycode，display 用 Unicode", () => {
    expect(ok("中文.com")).toEqual({ ok: true, domain: "xn--fiq228c.com", display: "中文.com", subdomains: true });
    expect(ok("https://www.bücher.de/")).toMatchObject({ domain: "xn--bcher-kva.de", display: "bücher.de" });
    expect(ok("xn--fiq228c.com").display).toBe("中文.com");
  });

  it("IPv4 接受（只精确匹配，不含子域名）；IPv6 拒绝", () => {
    expect(ok("http://192.168.1.1:8080/admin")).toEqual({ ok: true, domain: "192.168.1.1", display: "192.168.1.1", subdomains: false });
    expect(fail("[::1]").code).toBe("ipv6");
    expect(fail("http://[2001:db8::1]/").code).toBe("ipv6");
  });

  it("本地文件、浏览器内置页、邮件链接、单段主机名、空输入、乱码都拒绝，带中文原文的错误", () => {
    for (const input of ["file:///C:/Users/a/doc.pdf", "chrome://settings", "edge://extensions", "about:blank", "mailto:a@example.com", "javascript:alert(1)", "chrome-extension://abc/page.html", "view-source:https://example.com"]) {
      expect(fail(input)).toEqual({ ok: false, code: "not_web", error: "本地文件和浏览器内置页面不能按网站排除" });
    }
    expect(fail("intranet").code).toBe("incomplete");
    expect(fail("www.com").code).toBe("incomplete");
    expect(fail("").code).toBe("empty");
    expect(fail("   ").code).toBe("empty");
    expect(fail(undefined).code).toBe("empty");
    expect(fail("bank example").code).toBe("invalid");
    expect(fail("a..b.com").code).toBe("invalid");
    expect(fail(`${"a".repeat(64)}.com`).code).toBe("invalid");
  });

  it("结果是宿主 normalizeDomainRule 的不动点，并且能命中宿主算出的域名（含子域名）", () => {
    for (const input of ["https://www.example.com/x", "中文.com", "192.168.1.1", "localhost", "mail.example.co.uk"]) {
      const result = normalizeDomainInput(input);
      if (!result.ok) throw new Error(input);
      expect(normalizeDomainRule(result.domain)).toBe(result.domain);
    }
    const rule = ok("https://www.中文.com/").domain;
    expect(domainMatches(domainOf("https://mail.中文.com/inbox"), [rule])).toBe(true);
    expect(domainMatches(domainOf("https://not中文.com/"), [rule])).toBe(false);
  });
});

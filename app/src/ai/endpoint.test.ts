import { describe, expect, it } from "vitest";
import { apiBase, cleanBase, endpointHints, hasVersionSegment, hostOf, isLocalHost, isPrivateHost } from "./endpoint";
import { GROUPS, PRESETS, PRESET_CARDS, cardOf, keysUrlOf, presetOf, protocolOf, regionOf } from "./presets";

const e = (provider: string, baseUrl: string, protocol?: "openai-compatible" | "anthropic") => ({ provider, baseUrl, protocol });

describe("预设目录", () => {
  it("30 张卡、id 唯一、分组合法", () => {
    expect(PRESET_CARDS).toHaveLength(30);
    expect(new Set(PRESET_CARDS.map((c) => c.cardId)).size).toBe(30);
    expect(new Set(PRESETS.map((p) => p.id)).size).toBe(PRESETS.length);
    const groups = new Set(GROUPS.map((g) => g.id));
    for (const p of PRESETS) expect(groups.has(p.group)).toBe(true);
    // 分组内连续、分组顺序与 GROUPS 一致
    const order = PRESET_CARDS.map((c) => GROUPS.findIndex((g) => g.id === c.preset.group));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(PRESET_CARDS.filter((c) => c.preset.group === "cn")).toHaveLength(10);
  });

  it("地址与控制台链接都是合法 URL", () => {
    for (const p of PRESETS) {
      if (p.protocol === "cli" || p.id === "custom") {
        expect(p.baseUrl).toBe("");
        continue;
      }
      expect(() => new URL(p.baseUrl)).not.toThrow();
      expect(p.baseUrl).toMatch(/^https?:\/\//);
      if (p.keysUrl) expect(() => new URL(p.keysUrl!)).not.toThrow();
      for (const r of p.regions ?? []) {
        expect(() => new URL(r.baseUrl)).not.toThrow();
        if (r.keysUrl) expect(() => new URL(r.keysUrl as string)).not.toThrow();
      }
      if (p.regions) expect(p.baseUrl).toBe(p.regions[0].baseUrl);
    }
  });

  it("除本地与自定义外都要密钥；旧 id 仍然有效", () => {
    for (const p of PRESETS) {
      if (p.protocol === "cli") continue;
      expect(!!p.keyOptional).toBe(!!p.local || p.id === "custom");
    }
    for (const id of ["openai", "claude", "gemini", "deepseek", "siliconflow", "moonshot", "ollama", "custom", "claude-cli", "codex-cli"]) {
      expect(presetOf(id).id).toBe(id);
    }
  });

  it("未知类型当自定义 OpenAI 兼容；协议推断", () => {
    expect(presetOf("nope").id).toBe("custom");
    expect(protocolOf({ provider: "nope" })).toBe("openai-compatible");
    expect(protocolOf({ provider: "custom", protocol: "anthropic" })).toBe("anthropic");
    expect(protocolOf({ provider: "custom" })).toBe("openai-compatible");
    expect(protocolOf({ provider: "claude" })).toBe("anthropic");
    expect(protocolOf({ provider: "gemini" })).toBe("google");
    expect(protocolOf({ provider: "openai" })).toBe("openai");
    expect(protocolOf({ provider: "codex-cli" })).toBe("cli");
    expect(cardOf({ provider: "custom", protocol: "anthropic" }).cardId).toBe("custom-anthropic");
    expect(cardOf({ provider: "qwen" }).cardId).toBe("qwen");
  });

  it("地区按地址推断，控制台链接跟随地区", () => {
    expect(regionOf(e("qwen", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/"))?.id).toBe("intl");
    expect(regionOf(e("qwen", ""))?.id).toBe("cn");
    expect(regionOf(e("qwen", "https://gw.example.com/v1"))).toBeNull();
    expect(keysUrlOf(e("moonshot", "https://api.moonshot.ai/v1"))).toBe("https://platform.moonshot.ai/console/api-keys");
    expect(keysUrlOf(e("moonshot", "https://api.moonshot.cn/v1"))).toBe("https://platform.moonshot.cn/console/api-keys");
  });
});

describe("cleanBase", () => {
  it("去掉粘进来的端点、查询串与尾斜杠", () => {
    expect(cleanBase("  https://api.x.com/v1/  ")).toBe("https://api.x.com/v1");
    expect(cleanBase("https://api.x.com/v1/chat/completions")).toBe("https://api.x.com/v1");
    expect(cleanBase("https://api.x.com/v1/Chat/Completions?x=1#y")).toBe("https://api.x.com/v1");
    expect(cleanBase("https://api.x.com/v1/completions")).toBe("https://api.x.com/v1");
    expect(cleanBase("https://api.x.com/v1/responses")).toBe("https://api.x.com/v1");
    expect(cleanBase("https://gw/anthropic/v1/messages")).toBe("https://gw/anthropic/v1");
    expect(cleanBase("https://api.x.com/v1/models")).toBe("https://api.x.com/v1");
    expect(cleanBase("")).toBe("");
    expect(cleanBase("   ")).toBe("");
  });
});

describe("apiBase", () => {
  it("Anthropic 缺版本段补 /v1，已有不重复", () => {
    expect(apiBase(e("claude", "https://api.anthropic.com"))).toBe("https://api.anthropic.com/v1");
    expect(apiBase(e("claude", ""))).toBe("https://api.anthropic.com/v1");
    expect(apiBase(e("custom", "http://127.0.0.1:18080/anthropic", "anthropic"))).toBe("http://127.0.0.1:18080/anthropic/v1");
    expect(apiBase(e("custom", "http://127.0.0.1:18080/anthropic/v1", "anthropic"))).toBe("http://127.0.0.1:18080/anthropic/v1");
    expect(apiBase(e("claude", "http://127.0.0.1:18080/anthropic/v1/"))).toBe("http://127.0.0.1:18080/anthropic/v1");
  });
  it("OpenAI 风格原样（不在运行时补 /v1）", () => {
    expect(apiBase(e("zhipu", ""))).toBe("https://open.bigmodel.cn/api/paas/v4");
    expect(apiBase(e("custom", "http://127.0.0.1:18080/root"))).toBe("http://127.0.0.1:18080/root");
    expect(apiBase(e("gemini", ""))).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(apiBase(e("claude-cli", "C:/bin/claude.cmd"))).toBe("");
  });
});

describe("版本段与主机", () => {
  it("hasVersionSegment", () => {
    expect(hasVersionSegment("/compatible-mode/v1")).toBe(true);
    expect(hasVersionSegment("/api/paas/v4")).toBe(true);
    expect(hasVersionSegment("/v2/tokenplan/x")).toBe(true);
    expect(hasVersionSegment("/v1beta")).toBe(true);
    expect(hasVersionSegment("/api/openrouter")).toBe(false);
    expect(hasVersionSegment("/root")).toBe(false);
    expect(hasVersionSegment("https://x.com/vapi")).toBe(false);
  });
  it("hostOf / 本机 / 局域网", () => {
    expect(hostOf("http://127.0.0.1:18080/v1")).toBe("127.0.0.1:18080");
    expect(hostOf("not a url")).toBe("");
    expect(isLocalHost("127.0.0.1:11434")).toBe(true);
    expect(isLocalHost("localhost")).toBe(true);
    expect(isLocalHost("api.openai.com")).toBe(false);
    expect(isPrivateHost("192.168.1.2:8000")).toBe(true);
    expect(isPrivateHost("example.com")).toBe(false);
  });
});

describe("实际请求提示", () => {
  it("按协议给出对话与列表端点", () => {
    expect(endpointHints(e("custom", "http://127.0.0.1:18080/v1"))).toMatchObject({
      chat: { method: "POST", url: "http://127.0.0.1:18080/v1/chat/completions", short: "…/v1/chat/completions" },
      list: { method: "GET", url: "http://127.0.0.1:18080/v1/models", short: "…/v1/models" },
    });
    expect(endpointHints(e("openai", ""))?.chat.url).toBe("https://api.openai.com/v1/responses");
    expect(endpointHints(e("openai", "http://127.0.0.1:18080/v1"))?.chat.url).toBe("http://127.0.0.1:18080/v1/chat/completions");
    expect(endpointHints(e("claude", ""))?.chat.short).toBe("…/v1/messages");
    expect(endpointHints(e("gemini", ""))?.chat.short).toBe("…/v1beta/models/{model}:generateContent");
    expect(endpointHints(e("qwen", ""))?.chat.short).toBe("…/compatible-mode/v1/chat/completions");
    expect(endpointHints(e("claude-cli", "x"))).toBeNull();
  });
});

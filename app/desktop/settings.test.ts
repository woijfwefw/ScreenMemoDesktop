import { describe, expect, it, vi } from "vitest";

vi.mock("./shared/db.js", () => ({ openDatabase: () => ({ prepare: () => ({ get: () => ({ count: 0 }) }), close() {} }) }));
// 写盘测试用的临时数据目录（不碰真实的 %APPDATA%）
const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("./shared/paths.js", () => ({ dataDir: () => tmp.dir }));

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aiSettingsFromJson, parseAiSettings, settingsCommands } from "./settings.js";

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

import { describe, expect, it } from "vitest";
import {
  effortForRun,
  isUnsupportedEffortError,
  mapClaudeInit,
  mapCodexModelList,
  mergeEfforts,
  newestList,
  parseClaudeHelpEfforts,
  parseClaudeSettingsModel,
  parseCodexCache,
  parseCodexConfig,
  parseListMemo,
  withCacheToolModes,
  withCodexDefaults,
} from "./cliModels.js";

const level = (effort: string) => ({ effort, description: `${effort} desc` });

/** 合成的缓存：带一份假的 identity，解析结果里不能出现 */
const cache = {
  fetched_at: "2026-11-12T11:03:50Z",
  etag: "W/\"fake\"",
  client_version: "0.0.0-fake",
  identity: { account_id: "SECRET-ACCOUNT", email: "secret@example.invalid" },
  models: [
    { slug: "fx-terra", display_name: "FX Terra", description: "t", priority: 3, visibility: "list", context_window: 500000, input_modalities: ["text", "image"], default_reasoning_level: "low", supported_reasoning_levels: [level("low"), level("medium"), level("ultra")] },
    { slug: "fx-hidden", display_name: "Hidden", priority: 2, visibility: "hide", context_window: 1 },
    { slug: "fx-sol", display_name: "FX Sol", priority: 1, visibility: "list", context_window: 272000, input_modalities: ["text"], default_reasoning_level: "medium", supported_reasoning_levels: [level("low"), level("medium"), level("high")] },
    { slug: "fx-luna", display_name: "FX Luna", priority: 6, context_window: "bad", supported_reasoning_levels: [level("low"), level("high")] },
    { slug: "", priority: 0 },
    null,
    { slug: "fx-sol", priority: 9 },
  ],
};

describe("Codex 模型缓存", () => {
  it("只取可见的、按 priority 升序；带上下文 / 看图 / 档位 / 默认档位；不碰 identity", () => {
    const r = parseCodexCache(JSON.stringify(cache))!;
    expect(r.models.map((m) => m.id)).toEqual(["fx-sol", "fx-terra", "fx-luna"]);
    expect(r.models[0]).toEqual({
      id: "fx-sol",
      name: "FX Sol",
      contextTokens: 272000,
      vision: false,
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
    });
    expect(r.models[1]).toMatchObject({ id: "fx-terra", vision: true, contextTokens: 500000, efforts: ["low", "medium", "ultra"], defaultEffort: "low" });
    expect(r.models[2].contextTokens).toBeUndefined();
    expect(r.models[2].vision).toBeUndefined();
    expect(r.fetchedAt).toBe(Date.parse("2026-11-12T11:03:50Z"));
    expect(JSON.stringify(r)).not.toMatch(/SECRET|secret@/);
  });
  it("带 BOM 也能读；坏 JSON / 没有 models 返回 null", () => {
    expect(parseCodexCache(`﻿${JSON.stringify(cache)}`)?.models).toHaveLength(3);
    expect(parseCodexCache("{not json")).toBeNull();
    expect(parseCodexCache(JSON.stringify({ fetched_at: "x" }))).toBeNull();
    expect(parseCodexCache(JSON.stringify({ models: [] }))).toEqual({ models: [] });
  });
});

describe("Codex config.toml", () => {
  it("顶层 model / 档位 / provider；注释、表、单引号", () => {
    const text = [
      "# comment",
      'model = "fx-sol" # trailing',
      "model_reasoning_effort = 'ultra'",
      "model_provider = openai",
      "",
      "[mcp_servers.x]",
      'model = "not-top-level"',
      "[[array.of.tables]]",
      'model = "nope"',
    ].join("\r\n");
    expect(parseCodexConfig(text)).toEqual({ model: "fx-sol", effort: "ultra", provider: "openai" });
  });
  it("profile 覆盖顶层值", () => {
    const text = ['profile = "work"', 'model = "fx-sol"', 'model_reasoning_effort = "low"', '[profiles."work"]', 'model = "fx-terra"', "[profiles.other]", 'model = "x"'].join("\n");
    expect(parseCodexConfig(text)).toEqual({ model: "fx-terra", effort: "low", profile: "work" });
  });
  it("多行字符串里的 model = … 不算；引号里带点的 profile 名；顶层点分键 profiles.x.model", () => {
    const multi = ['model = "real"', 'developer_instructions = """', 'model = "fake"', '"""', 'other = ' + "'" + "'" + "'" + "x", 'model = "fake2"', "'" + "'" + "'"].join("\n");
    expect(parseCodexConfig(multi)).toEqual({ model: "real" });
    expect(parseCodexConfig('inline = """one line"""\nmodel = "after"')).toEqual({ model: "after" });
    const dotted = ['profile = "my.p"', 'model = "top"', '[profiles."my.p"]', 'model = "inner"', 'model_reasoning_effort = "high"'].join("\n");
    expect(parseCodexConfig(dotted)).toEqual({ model: "inner", effort: "high", profile: "my.p" });
    const dottedKey = ['profile = "w"', 'model = "top"', 'profiles.w.model = "inner"', 'profiles . "w" . model_provider = "azure"'].join("\n");
    expect(parseCodexConfig(dottedKey)).toEqual({ model: "inner", provider: "azure", profile: "w" });
    // 别的表里的点分键不算顶层
    expect(parseCodexConfig('[features]\nmodel = "nope"\n[profiles]\nw.model = "p"\n')).toEqual({});
  });
  it("空文件 / BOM", () => {
    expect(parseCodexConfig("")).toEqual({});
    expect(parseCodexConfig('﻿model = "a"')).toEqual({ model: "a" });
  });
});

describe("Codex app-server model/list", () => {
  const cached = parseCodexCache(JSON.stringify(cache))!.models;
  it("去掉 hidden、保持顺序；上下文按 slug 从缓存补；档位是开放字符串", () => {
    const data = [
      { id: "fx-terra", model: "fx-terra", displayName: "Terra", description: "d", hidden: false, isDefault: true, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }, { reasoningEffort: "future-level" }], inputModalities: ["text", "image"] },
      { id: "x", model: "fx-secret", displayName: "Secret", hidden: true, isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [] },
      { id: "fx-new", model: "fx-new", displayName: "New", description: "", hidden: false, isDefault: false, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }], inputModalities: ["text"] },
      { id: "fx-sol", model: "fx-sol", displayName: "Sol", description: "", hidden: false, isDefault: false, defaultReasoningEffort: "medium", supportedReasoningEfforts: [] },
    ];
    const out = mapCodexModelList(data, cached);
    expect(out.map((m) => m.id)).toEqual(["fx-terra", "fx-new", "fx-sol"]);
    expect(out[0]).toEqual({ id: "fx-terra", name: "Terra", description: "d", contextTokens: 500000, vision: true, efforts: ["low", "ultra", "future-level"], defaultEffort: "low", isDefault: true });
    expect(out[1]).toMatchObject({ id: "fx-new", vision: false, efforts: ["medium"] });
    expect(out[1].contextTokens).toBeUndefined();
    // 服务端没给档位：用缓存里的；没给模态：用缓存里的
    expect(out[2]).toMatchObject({ efforts: ["low", "medium", "high"], vision: false, contextTokens: 272000 });
    expect(mapCodexModelList("nope")).toEqual([]);
  });
  it("默认值：config.toml 优先，其次上游标的默认模型和它的默认档位；档位取并集", () => {
    const models = mapCodexModelList(
      [
        { model: "a", hidden: false, isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] },
        { model: "b", hidden: false, isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "ultra" }] },
      ],
      [],
    );
    const base = { models, source: "app-server" as const };
    expect(withCodexDefaults(base, {})).toMatchObject({ defaultModel: "b", defaultEffort: "medium", effortLevels: ["low", "medium", "high", "ultra"] });
    expect(withCodexDefaults(base, { model: "a", effort: "ultra" })).toMatchObject({ defaultModel: "a", defaultEffort: "ultra" });
    const none = withCodexDefaults({ models: [], source: "none" }, {});
    expect(none.defaultModel).toBeUndefined();
    expect(none.effortLevels).toBeUndefined();
  });
});

describe("档位", () => {
  it("合并保持相对顺序", () => {
    expect(mergeEfforts([["low", "high"], ["low", "medium", "high"], ["minimal", "low"], ["high", "ultra"]])).toEqual(["minimal", "low", "medium", "high", "ultra"]);
    expect(mergeEfforts([undefined, []])).toEqual([]);
  });
  it("运行时：模型明确不支持时改用它的默认档位；数据不全就原样", () => {
    const luna = { id: "luna", efforts: ["low", "medium", "high"], defaultEffort: "medium" };
    expect(effortForRun(luna, "ultra")).toBe("medium");
    expect(effortForRun(luna, "", "ultra")).toBe("medium"); // 跟随配置，但配置的档位它不支持
    expect(effortForRun(luna, "", "high")).toBe("");
    expect(effortForRun(luna, "high")).toBe("high");
    expect(effortForRun(undefined, "ultra")).toBe("ultra");
    // 模型没报默认档位：不传，交给 CLI（和界面提示「会改用 CLI 的默认档位」一致）
    expect(effortForRun({ id: "x", efforts: ["low"] }, "ultra")).toBe("");
    // 默认档位不在它自己的列表里（数据不一致）：照样用它的默认档位
    expect(effortForRun({ id: "y", efforts: ["low"], defaultEffort: "medium" }, "ultra")).toBe("medium");
    expect(effortForRun(luna, "")).toBe("");
  });
  it("识别档位被拒绝的报错", () => {
    expect(isUnsupportedEffortError("Unsupported value: 'ultra' is not supported with this model for 'reasoning.effort'")).toBe(true);
    expect(isUnsupportedEffortError("invalid model_reasoning_effort")).toBe(true);
    expect(isUnsupportedEffortError("not logged in")).toBe(false);
  });
});

describe("Claude Code initialize", () => {
  it("default 行不进列表、记下它解析到的模型；不读 account；跳过 disabled；档位并集", () => {
    const r = mapClaudeInit({
      models: [
        { value: "default", displayName: "Default (recommended)", description: "Use the default model", resolvedModel: "fx-claude-resolved", supportedEffortLevels: ["low", "medium", "high"] },
        { value: "fx-a", displayName: "FX A", description: "a", supportedEffortLevels: ["low", "medium", "high", "xhigh"] },
        { value: "fx-b", displayName: "fx-b", supportsEffort: false, supportedEffortLevels: ["low"] },
        { value: "fx-off", displayName: "Off", disabled: true },
        { value: "" },
        "junk",
      ],
      account: { email: "secret@example.invalid" },
    });
    // supportsEffort: false → 空列表（明确不支持，界面显示「—」）
    expect(r.models).toEqual([{ id: "fx-a", name: "FX A", description: "a", efforts: ["low", "medium", "high", "xhigh"] }, { id: "fx-b", efforts: [] }]);
    expect(r.resolvedDefault).toBe("fx-claude-resolved");
    expect(r.effortLevels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(JSON.stringify(r)).not.toContain("secret");
  });
  it("current_model 优先；没有 models 就是空列表", () => {
    expect(mapClaudeInit({ models: [{ value: "default", resolvedModel: "x" }], current_model: "y" }).resolvedDefault).toBe("y");
    expect(mapClaudeInit(null)).toEqual({ models: [] });
  });
  it("--help 里的 --effort 可选值（折行）", () => {
    const help = "  --effort <level>                      Effort level for the current session\n                                        (low, medium, high, xhigh, max)\n  --fallback-model <model>   e.g. 'fable'";
    expect(parseClaudeHelpEfforts(help)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(parseClaudeHelpEfforts("Usage: claude")).toBeUndefined();
    // commander 的 .choices() 格式
    expect(parseClaudeHelpEfforts('--effort <level>  Effort level (choices: "low", "medium", "high")')).toEqual(["low", "medium", "high"]);
  });
  it("settings.json 的 model", () => {
    expect(parseClaudeSettingsModel('{"model":"fx-a","permissions":{}}')).toBe("fx-a");
    expect(parseClaudeSettingsModel('{"permissions":{}}')).toBeUndefined();
    expect(parseClaudeSettingsModel("{bad")).toBeUndefined();
  });
});

describe("上次拉到的列表（cli-models.json）", () => {
  it("取较新的那份；空列表不算", () => {
    const a = { models: [{ id: "a" }], source: "app-server" as const, fetchedAt: 10 };
    const b = { models: [{ id: "b" }], source: "cache" as const, fetchedAt: 5 };
    expect(newestList(a, b)).toBe(a);
    expect(newestList({ ...a, fetchedAt: 1 }, b)).toBe(b);
    expect(newestList({ ...a, models: [] }, b)).toBe(b);
    expect(newestList(null, undefined)).toBeNull();
  });
  it("只认 codex / claude 的键和 app-server / cli 来源；字段按白名单清洗；坏文件当没有", () => {
    const text = JSON.stringify({
      version: 1,
      lists: {
        "codex|c:\\x\\codex.cmd": {
          at: 7,
          result: { source: "app-server", fetchedAt: 7, models: [{ id: "m", name: "M", efforts: ["low"], secret: "x" }, { id: "" }], identity: { email: "e" } },
        },
        "claude|c:\\y": { at: 8, result: { source: "cli", models: [{ id: "k" }], defaultModel: "k", effortLevels: ["low", "max"] } },
        "evil|x": { result: { source: "cli", models: [{ id: "z" }] } },
        "codex|cache": { result: { source: "cache", models: [{ id: "z" }] } },
      },
    });
    const out = parseListMemo(text);
    expect([...out.keys()]).toEqual(["codex|c:\\x\\codex.cmd", "claude|c:\\y"]);
    expect(out.get("codex|c:\\x\\codex.cmd")).toEqual({ at: 7, result: { source: "app-server", fetchedAt: 7, models: [{ id: "m", name: "M", efforts: ["low"] }] } });
    expect(out.get("claude|c:\\y")?.result).toMatchObject({ defaultModel: "k", effortLevels: ["low", "max"] });
    expect(JSON.stringify([...out.values()])).not.toMatch(/secret|identity|email/);
    expect(parseListMemo("").size).toBe(0);
    expect(parseListMemo("{bad").size).toBe(0);
  });
});

describe("Codex 的 tool_mode（「模型上下文」认 code mode，spec F1）", () => {
  const withModes = {
    models: [
      { slug: "fx-sol", priority: 1, tool_mode: "code_mode_only" },
      { slug: "fx-terra", priority: 2, tool_mode: "direct" },
      { slug: "fx-luna", priority: 3 },
      { slug: "fx-odd", priority: 4, tool_mode: "x".repeat(65) },
    ],
  };
  it("缓存里的 tool_mode 原样带上（不认识的值也留着，太长的丢掉）；app-server 不报时按 slug 从缓存补", () => {
    const cached = parseCodexCache(JSON.stringify(withModes))!.models;
    expect(cached.map((m) => [m.id, m.toolMode])).toEqual([["fx-sol", "code_mode_only"], ["fx-terra", "direct"], ["fx-luna", undefined], ["fx-odd", undefined]]);
    const listed = mapCodexModelList([{ model: "fx-sol", hidden: false }, { model: "fx-new", hidden: false, toolMode: "code_mode_only" }], cached);
    expect(listed.map((m) => [m.id, m.toolMode])).toEqual([["fx-sol", "code_mode_only"], ["fx-new", "code_mode_only"]]);
  });
  it("上次拉到的列表（这个字段出现之前存的）：从缓存补，已有的不改；cli-models.json 里存的照样读回来", () => {
    const cached = parseCodexCache(JSON.stringify(withModes))!.models;
    const old = { models: [{ id: "fx-sol" }, { id: "fx-terra", toolMode: "kept" }, { id: "fx-x" }], source: "app-server" as const };
    expect(withCacheToolModes(old, cached).models).toEqual([{ id: "fx-sol", toolMode: "code_mode_only" }, { id: "fx-terra", toolMode: "kept" }, { id: "fx-x" }]);
    const unchanged = { models: [{ id: "fx-x" }], source: "app-server" as const };
    expect(withCacheToolModes(unchanged, cached)).toBe(unchanged);
    expect(withCacheToolModes(unchanged, undefined)).toBe(unchanged);
    const memo = parseListMemo(JSON.stringify({ lists: { "codex|p": { at: 1, result: { source: "app-server", models: [{ id: "fx-sol", toolMode: "code_mode_only" }] } } } }));
    expect(memo.get("codex|p")?.result.models).toEqual([{ id: "fx-sol", toolMode: "code_mode_only" }]);
  });
});

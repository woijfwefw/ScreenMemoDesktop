/**
 * 本机 CLI 模型经工具桥调用 ScreenMemo 工具（cliTools.ts）：
 * - executeTool：白名单（不认识的、不在这一轮白名单里的、要确认的都不执行）→ 用工具自己的 zod 校验参数 → execute → toModelOutput；
 *   CLI 拿到的是 toModelOutput 的版本（重筛过、没有 exclusion_key），界面的原始结果留着筛查指纹；
 * - cliToolNames：CLI 永远拿不到改设置 / 要确认 / 委派的工具；看不了图时没有 get_images；Codex 动作工具实测前只给只读工具；名字超长的跳过；
 * - toBridgeResult：ToolResultOutput 的每一种 → MCP content；toolSpecsFromCallOptions；chatToolCapabilities；
 * - 系统提示：CLI 版和 API 版同一份，CLI 版没有委派、没有 configure_mcp_server，多了「只能经工具读屏幕记录」，没有任何「只依据这些片段」。
 * 用假的数据层跑真实的工具，不调任何模型。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  provider: "claude-cli",
  images: true,
  excluded: new Set<number>(),
  frames: [] as Record<string, unknown>[],
  invoke: [] as { cmd: string; args: Record<string, any> }[],
}));

vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, any> = {}) => {
    host.invoke.push({ cmd, args });
    const byIds = (ids: number[]) => host.frames.filter((fr) => ids.includes(fr.id as number));
    switch (cmd) {
      case "browser_settings":
        return { enabled: true, skipIncognito: true, excludedDomains: ["bank.example"] };
      case "segment_browser_context":
        return { pages: [], searches: [], downloads: [], excludedFrameIds: (args.frameIds as number[]).filter((id) => host.excluded.has(id)) };
      case "frames_by_ids":
        return byIds(args.ids);
      case "search_frames":
        return host.frames;
      case "ai_frame_times":
        return byIds(args.ids).map((fr) => ({ id: fr.id, capturedAt: fr.capturedAt }));
      case "ai_deleted_frames":
        return { nonBrowser: [] };
      case "frame_image_base64":
        return `img-${args.id}`;
      default:
        return null;
    }
  }),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

vi.mock("../i18n", () => ({
  currentLang: () => "zh",
  t: (s: string) => s,
  tf: (s: string, vars: Record<string, unknown>) => s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)),
}));

vi.mock("./provider", async (importOriginal) => {
  const real = await importOriginal<typeof import("./provider")>();
  return {
    ...real,
    resolveContext: () => ({
      entry: { id: "cli", name: "cli", provider: host.provider, baseUrl: "C:/fake/cli.cmd", models: undefined },
      model: "",
      inputPricePerMillion: 0,
      outputPricePerMillion: 0,
    }),
    isCliProviderType: (provider: string) => provider === "claude-cli" || provider === "codex-cli",
    isContextConfigured: (_settings: unknown, purpose: string) => purpose !== "images" || host.images,
    buildModel: () => ({}),
  };
});

import { buildChatAgent } from "./agent";
import { clearScreeningCache, exclusionKey } from "./browserExclusion";
import {
  CLI_NEVER_TOOLS,
  HISTORY_ONLY_TOOLS,
  READ_ONLY_TOOLS,
  bridgeFailureCopy,
  chatToolCapabilities,
  CODEX_ACTION_TOOLS_VERIFIED,
  cliToolNames,
  executeTool,
  meaningfulDetail,
  toBridgeResult,
  toolSpecsFromCallOptions,
  type ExecResult,
} from "./cliTools";
import type { AiSettings } from "./provider";
import type { McpServerConfig } from "./integrations";
import type { FrameRow } from "../types";

const SETTINGS = { providers: [], contexts: {} } as unknown as AiSettings;
const T = (m: number) => new Date(2026, 10, 12, 14, m).getTime();
const frame = (id: number, ocr: string): FrameRow =>
  ({ id, capturedAt: T(id), absPath: `/f/${id}.webp`, appId: "chrome.exe", windowTitle: `w${id}`, ocrText: ocr, note: null, starred: false }) as FrameRow;
const POLICY = { enabled: true, skipIncognito: true, excludedDomains: ["bank.example"] };

const MCP: McpServerConfig[] = [
  {
    id: "s1",
    name: "notes",
    transport: "streamable_http",
    url: "http://x",
    headers: {},
    enabled: true,
    tools: [
      { name: "find", dynamicName: "mcp__notes__find", description: "find notes", inputSchema: { type: "object", properties: {} }, enabled: true },
      {
        name: "long",
        dynamicName: `mcp__notes__${"x".repeat(40)}`,
        description: "long name",
        inputSchema: { type: "object", properties: {} },
        enabled: true,
      },
    ],
  },
];

let cached: FrameRow[] = [];
const agent = () =>
  buildChatAgent(SETTINGS, {
    appName: (id) => id ?? "?",
    onFrames: (frames) => {
      cached.push(...frames);
    },
    skills: [{ name: "weekly", description: "weekly report", enabled: true, files: [], updatedAt: 0 }],
    mcpServers: MCP,
  }) as any;
const toolsOf = () => agent().tools as Record<string, any>;
const ALL = (tools: Record<string, any>) => new Set(Object.keys(tools));
const textOf = (r: ExecResult) =>
  toBridgeResult(r)
    .content.flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("");

beforeEach(() => {
  host.provider = "claude-cli";
  host.images = true;
  host.excluded = new Set([2]);
  host.frames = [frame(1, "eigenvalues lecture"), frame(2, "account balance 4,812.33"), frame(3, "eigenvectors notes")];
  host.invoke.length = 0;
  cached = [];
  clearScreeningCache();
});

describe("executeTool：白名单 → 校验 → execute → toModelOutput", () => {
  it("不认识的工具名、不在这一轮白名单里的、要用户确认的：都不执行", async () => {
    const tools = toolsOf();
    const unknown = await executeTool(tools, "rm_rf", {}, { toolCallId: "a", allowed: ALL(tools) });
    expect(unknown).toMatchObject({ ok: false, error: "Unknown tool: rm_rf", invalid: true });

    const outside = await executeTool(tools, "get_frame_text", { ids: [1] }, { toolCallId: "b", allowed: new Set(["search_segments"]) });
    expect(outside).toMatchObject({ ok: false, invalid: true });
    expect(host.invoke.some((c) => c.cmd === "frames_by_ids")).toBe(false);

    // configure_mcp_server 要在界面上确认：就算被放进白名单也不执行
    const approval = await executeTool(tools, "configure_mcp_server", { action: "remove", id: "s1" }, { toolCallId: "c", allowed: ALL(tools) });
    expect(approval).toMatchObject({ ok: false, invalid: true });
    expect(host.invoke.some((c) => c.cmd === "delete_mcp_client_server" || c.cmd === "list_mcp_client_servers")).toBe(false);

    // 原型链上的名字也不认
    const proto = await executeTool(tools, "toString", {}, { toolCallId: "d", allowed: new Set(["toString"]) });
    expect(proto).toMatchObject({ ok: false, invalid: true });
  });

  it("参数没通过工具自己的 zod 校验：不执行，说明写清哪个参数", async () => {
    const tools = toolsOf();
    const r = await executeTool(tools, "get_frame_text", { ids: [] }, { toolCallId: "a", allowed: ALL(tools) });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.invalid).toBe(true);
    // 说清哪个参数、要什么、怎么办（toolArgs.ts validationDetail）
    expect(r.error).toBe("Invalid input for get_frame_text: ids 至少要 1 项。按工具说明改好参数后再调用");
    expect(r.input).toEqual({ ids: [] });
    expect(host.invoke.some((c) => c.cmd === "frames_by_ids")).toBe(false);
    expect(toBridgeResult(r)).toEqual({ content: [{ type: "text", text: r.error }], isError: true });
  });

  it("成功：界面拿原始结果（带 exclusion_key），CLI 拿 toModelOutput 的版本（没有 exclusion_key、没有排除网站的文字）", async () => {
    const tools = toolsOf();
    const r = await executeTool(tools, "get_frame_text", { ids: [1, 2, 3] }, { toolCallId: "a", allowed: ALL(tools) });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const raw = r.output as any;
    expect(raw.exclusion_key).toBe(exclusionKey(POLICY));
    expect(raw.frames.map((f: any) => f.id)).toEqual([1, 3]);
    expect(raw.skipped_excluded).toBe(1);
    const sent = JSON.parse(textOf(r));
    expect(sent.exclusion_key).toBeUndefined();
    expect(sent.frames.map((f: any) => f.id)).toEqual([1, 3]);
    expect(JSON.stringify(toBridgeResult(r))).not.toContain("4,812.33");
    expect(toBridgeResult(r).isError).toBe(false);
    // UI 证据缓存只拿到能发的帧
    expect(cached.map((f) => f.id)).toEqual([1, 3]);
  });

  it("参数按 schema 解析后的值交给 execute（缺省值、类型都是 zod 的结果）", async () => {
    const seen: unknown[] = [];
    const tools = { echo: { inputSchema: (await import("zod")).z.object({ n: (await import("zod")).z.number().default(7) }), execute: async (input: unknown) => (seen.push(input), { ok: 1 }) } };
    const r = await executeTool(tools, "echo", {}, { toolCallId: "a", allowed: new Set(["echo"]) });
    expect(seen).toEqual([{ n: 7 }]);
    expect(r).toMatchObject({ ok: true, input: { n: 7 }, modelOutput: { type: "json", value: { ok: 1 } } });
  });

  it("execute 抛错：ok=false（不是无效调用）；toModelOutput 抛错：CLI 只拿到错误说明，绝不退回原始结果", async () => {
    const tools: Record<string, any> = {
      boom: { execute: async () => { throw new Error("data worker busy"); } },
      leak: {
        execute: async () => ({ secret: "4,812.33" }),
        toModelOutput: async () => { throw new Error("rescreen failed"); },
      },
      plain: { execute: async () => "just text" },
    };
    const allowed = new Set(Object.keys(tools));
    const boom = await executeTool(tools, "boom", {}, { toolCallId: "a", allowed });
    expect(boom).toEqual({ ok: false, error: "data worker busy", input: {} });
    const leak = await executeTool(tools, "leak", {}, { toolCallId: "b", allowed });
    expect(leak.ok).toBe(true);
    expect(toBridgeResult(leak)).toEqual({ content: [{ type: "text", text: "rescreen failed" }], isError: true });
    expect(JSON.stringify(toBridgeResult(leak))).not.toContain("4,812.33");
    // 没有 toModelOutput：字符串当 text、别的当 json（同 AI SDK）
    const plain = await executeTool(tools, "plain", {}, { toolCallId: "c", allowed });
    expect(plain).toMatchObject({ ok: true, modelOutput: { type: "text", value: "just text" } });
  });

  it("get_images：排除网站的截图不读、不发，能发的截图成为 MCP 图片项", async () => {
    const tools = toolsOf();
    const r = await executeTool(tools, "get_images", { ids: [1, 2, 3] }, { toolCallId: "a", allowed: ALL(tools) });
    const sent = toBridgeResult(r);
    expect(host.invoke.filter((c) => c.cmd === "frame_image_base64").map((c) => c.args.id)).toEqual([1, 3]);
    expect(sent.content[0].type).toBe("text");
    expect(sent.content.slice(1)).toEqual([
      { type: "image", data: "img-1", mimeType: "image/jpeg" },
      { type: "image", data: "img-3", mimeType: "image/jpeg" },
    ]);
    expect(JSON.stringify(sent)).not.toContain("img-2");
  });
});

describe("cliToolNames：这一轮给 CLI 的工具", () => {
  it("改设置、要确认、委派的工具永远不给；只为旧对话留着的（update_todos）也不给；只读工具都在", () => {
    const tools = toolsOf();
    const names = cliToolNames(tools, { canSee: undefined, actionTools: true, kind: "claude" });
    for (const name of CLI_NEVER_TOOLS) expect(names).not.toContain(name);
    expect(HISTORY_ONLY_TOOLS.has("update_todos")).toBe(true);
    // 定义还在（旧对话重放要用），只是不给模型；Codex、只读的一轮同样不给
    expect(Object.keys(tools)).toContain("update_todos");
    for (const name of HISTORY_ONLY_TOOLS) {
      expect(names).not.toContain(name);
      expect(cliToolNames(tools, { canSee: undefined, actionTools: false, kind: "codex" })).not.toContain(name);
    }
    for (const name of READ_ONLY_TOOLS) expect(names).toContain(name);
    expect(names).toContain("generate_image");
    expect(names).toContain("mcp__notes__find");
  });

  it("模型明确不能看图：没有 get_images（说不准的照常给）", () => {
    expect(cliToolNames(toolsOf(), { canSee: false, actionTools: true })).not.toContain("get_images");
    expect(cliToolNames(toolsOf(), { canSee: true, actionTools: true })).toContain("get_images");
  });

  it("不给动作工具时只剩只读工具；没选图片模型时没有 generate_image", () => {
    const readOnly = cliToolNames(toolsOf(), { canSee: undefined, actionTools: false });
    expect(readOnly.every((name) => READ_ONLY_TOOLS.has(name))).toBe(true);
    expect(readOnly).not.toContain("generate_image");
    expect(readOnly).not.toContain("mcp__notes__find");
    expect(cliToolNames(toolsOf(), { canSee: undefined, actionTools: true, images: false })).not.toContain("generate_image");
  });

  it("加上 CLI 的前缀后超过 64 个字符的跳过（Codex 的服务名更长，按更严的算）", () => {
    const long = `mcp__notes__${"x".repeat(40)}`; // 52 个字符
    expect(long.length).toBe(52);
    expect(cliToolNames(toolsOf(), { canSee: undefined, actionTools: true, kind: "claude" })).not.toContain(long);
    const tools = { [`t${"y".repeat(46)}`]: { execute: async () => ({}) }, [`t${"y".repeat(47)}`]: { execute: async () => ({}) } };
    const claude = cliToolNames(tools, { canSee: undefined, actionTools: true, kind: "claude" });
    expect(claude).toEqual([`t${"y".repeat(46)}`]); // 17 + 47 = 64
    expect(cliToolNames(tools, { canSee: undefined, actionTools: true, kind: "codex" })).toEqual([]);
  });

  it("没有 execute 的、要确认的（needsApproval）不给", () => {
    const tools = { a: { execute: async () => ({}) }, b: {}, c: { execute: async () => ({}), needsApproval: true } };
    expect(cliToolNames(tools, { canSee: undefined, actionTools: true })).toEqual(["a"]);
  });
});

describe("toBridgeResult：ToolResultOutput 的每一种", () => {
  const ok = (modelOutput: unknown): ExecResult => ({ ok: true, input: {}, output: { raw: "never sent" }, modelOutput: modelOutput as any });
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  it("text / json / error-text / error-json / execution-denied", () => {
    expect(toBridgeResult(ok({ type: "text", value: "hi" }))).toEqual({ content: [{ type: "text", text: "hi" }], isError: false });
    expect(toBridgeResult(ok({ type: "json", value: { a: 1 } }))).toEqual({ content: [{ type: "text", text: '{"a":1}' }], isError: false });
    expect(toBridgeResult(ok({ type: "json", value: null }))).toEqual({ content: [{ type: "text", text: "null" }], isError: false });
    expect(toBridgeResult(ok({ type: "error-text", value: "bad" }))).toEqual({ content: [{ type: "text", text: "bad" }], isError: true });
    expect(toBridgeResult(ok({ type: "error-json", value: { e: 1 } }))).toEqual({ content: [{ type: "text", text: '{"e":1}' }], isError: true });
    expect(toBridgeResult(ok({ type: "execution-denied", reason: "no" }))).toEqual({ content: [{ type: "text", text: "no" }], isError: true });
    expect(toBridgeResult(ok({ type: "execution-denied" })).isError).toBe(true);
    expect(toBridgeResult(ok({ type: "weird" }))).toEqual({ content: [{ type: "text", text: "invalid tool result" }], isError: true });
    // 原始结果从不出现
    expect(JSON.stringify(toBridgeResult(ok({ type: "json", value: { a: 1 } })))).not.toContain("never sent");
  });

  it("content：文字项、各种写法的图片项；不是图片的文件只写占位", () => {
    const out = toBridgeResult(
      ok({
        type: "content",
        value: [
          { type: "text", text: "loaded 1, 3" },
          { type: "file", data: { type: "data", data: "/9j/AAAA" }, mediaType: "image/jpeg" },
          { type: "file", data: { type: "data", data: new Uint8Array([1, 2, 3]) }, mediaType: "image/webp" },
          { type: "file", data: { type: "data", data: `data:image/png;base64,${PNG}` }, mediaType: "image/png" },
          { type: "file", data: { type: "data", data: PNG }, mediaType: "image" },
          { type: "file-data", data: "/9j/BBBB", mediaType: "image/jpeg" },
          { type: "image-data", data: "UklGRgg", mediaType: "image/webp" },
          { type: "file", data: { type: "data", data: "R0lGOD" }, mediaType: "image/gif" },
          { type: "file", data: { type: "data", data: "JVBERi0" }, mediaType: "application/pdf" },
          { type: "file", data: { type: "url", url: new URL("https://example.com/a.png") }, mediaType: "image/png" },
          { type: "file", data: { type: "text", text: "inline doc" }, mediaType: "text/plain" },
          { type: "image-url", url: "https://example.com/b.png" },
        ],
      }),
    );
    expect(out.isError).toBe(false);
    expect(out.content).toEqual([
      { type: "text", text: "loaded 1, 3" },
      { type: "image", data: "/9j/AAAA", mimeType: "image/jpeg" },
      { type: "image", data: "AQID", mimeType: "image/webp" },
      { type: "image", data: PNG, mimeType: "image/png" },
      { type: "image", data: PNG, mimeType: "image/png" },
      { type: "image", data: "/9j/BBBB", mimeType: "image/jpeg" },
      { type: "image", data: "UklGRgg", mimeType: "image/webp" },
      { type: "text", text: "[file omitted: image/gif]" },
      { type: "text", text: "[file omitted]" },
      { type: "text", text: "[file omitted]" },
      { type: "text", text: "inline doc" },
      { type: "text", text: "[file omitted]" },
    ]);
  });

  it("执行失败：错误说明 + isError", () => {
    expect(toBridgeResult({ ok: false, error: "Unknown tool: x", invalid: true })).toEqual({
      content: [{ type: "text", text: "Unknown tool: x" }],
      isError: true,
    });
  });
});

describe("toolSpecsFromCallOptions", () => {
  it("function 工具 → spec：去掉顶层 $schema，标只读，带超时；别的跳过", () => {
    const specs = toolSpecsFromCallOptions(
      [
        { type: "function", name: "search_segments", description: "find", inputSchema: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { q: { type: "string" } }, additionalProperties: false } },
        { type: "function", name: "generate_image", inputSchema: { type: "object", properties: {} } },
        { type: "provider", id: "openai.web_search", name: "web_search", args: {} },
        { type: "function", name: "bad name", inputSchema: {} },
      ],
      READ_ONLY_TOOLS,
    );
    expect(specs).toEqual([
      { name: "search_segments", description: "find", inputSchema: { type: "object", properties: { q: { type: "string" } }, additionalProperties: false }, readOnly: true, timeoutMs: 120_000 },
      { name: "generate_image", description: "", inputSchema: { type: "object", properties: {} }, readOnly: false, timeoutMs: 280_000 },
    ]);
    expect(toolSpecsFromCallOptions(undefined, READ_ONLY_TOOLS)).toEqual([]);
  });
});

describe("chatToolCapabilities（界面「它能替你做的事」）", () => {
  it("API 模型：能改 MCP 设置（先问你）；选了图片模型才能生成图片", () => {
    expect(chatToolCapabilities(SETTINGS, { isCli: false })).toEqual({ generateImage: true, mcpSettings: true });
    host.images = false;
    expect(chatToolCapabilities(SETTINGS, { isCli: false })).toEqual({ generateImage: false, mcpSettings: true });
  });

  it("本机 CLI：不能在对话里改 MCP 设置；Claude Code 和 Codex 都能生成图片（Codex 的动作工具已实测，见 CODEX_ACTION_TOOLS_VERIFIED）", () => {
    expect(CODEX_ACTION_TOOLS_VERIFIED).toBe(true);
    expect(chatToolCapabilities(SETTINGS, { isCli: true, kind: "claude" })).toEqual({ generateImage: true, mcpSettings: false });
    expect(chatToolCapabilities(SETTINGS, { isCli: true, kind: "codex" })).toEqual({ generateImage: true, mcpSettings: false });
    host.images = false;
    expect(chatToolCapabilities(SETTINGS, { isCli: true, kind: "claude" })).toEqual({ generateImage: false, mcpSettings: false });
    expect(chatToolCapabilities(SETTINGS, { isCli: true, kind: "codex" })).toEqual({ generateImage: false, mcpSettings: false });
  });
});

describe("bridgeFailureCopy：工具没能启动时那一行的说明（说清哪一环、怎么修，不说模型不行）", () => {
  it("每个原因对应规格 §7.2 的文案", () => {
    expect(bridgeFailureCopy("runtime_missing", "", "Codex").key).toBe("ScreenMemo 的工具组件不完整，重新安装 ScreenMemo 可以修复");
    expect(bridgeFailureCopy("endpoint_failed", "EADDRINUSE", "Codex")).toEqual({ key: "ScreenMemo 没能为这一轮准备工具：{detail}", vars: { detail: "EADDRINUSE" } });
    expect(bridgeFailureCopy("flags_rejected", "x", "Claude Code")).toEqual({ key: "{cli} 不支持外部工具，可能版本太旧。更新 {cli} 后重试", vars: { cli: "Claude Code" } });
    expect(bridgeFailureCopy("protocol_unsupported", "x", "Codex").key).toBe("{cli} 不支持外部工具，可能版本太旧。更新 {cli} 后重试");
    expect(bridgeFailureCopy("mcp_start_failed", "fake: MCP client failed to start", "Codex")).toEqual({
      key: "{cli} 没能启动 ScreenMemo 的工具：{detail}",
      vars: { cli: "Codex", detail: "fake: MCP client failed to start" },
    });
    expect(bridgeFailureCopy("mcp_start_timeout", "", "Codex")).toEqual({ key: "{cli} 等了 {s} 秒也没连上 ScreenMemo 的工具", vars: { cli: "Codex", s: 20 } });
    expect(bridgeFailureCopy("runner_outdated", "the CLI runner did not start ScreenMemo's tools", "Codex")).toEqual({ key: "ScreenMemo 需要重启才能为这一轮启动工具", vars: {} });
    expect(bridgeFailureCopy("lockdown_unavailable", "x", "Codex").vars).toEqual({ cli: "Codex" });
    // 禁用说法拆开拼：整个 src 里 grep 不到这句（验收项）
    const banned = new RegExp(`模型|${"不能调"}${"用工具"}`);
    for (const reason of ["runtime_missing", "endpoint_failed", "flags_rejected", "protocol_unsupported", "mcp_start_failed", "mcp_start_timeout", "lockdown_unavailable", "runner_outdated"]) {
      expect(bridgeFailureCopy(reason, "", "Codex").key).not.toMatch(banned);
    }
  });

  it("光秃秃的状态词、原因代码、我们自己的英文说明不进中文句子；CLI / 系统的原话才写", () => {
    // Claude 的 init 状态（failed / absent / needs-auth / pending）、connected 但没有工具（no tools listed）
    for (const bare of ["failed", "absent", "needs-auth", "pending", "cancelled", "no tools listed", "  ", ""]) {
      expect(bridgeFailureCopy("mcp_start_failed", bare, "Claude Code"), bare).toEqual({
        key: "{cli} 没能启动 ScreenMemo 的工具。重试一次；一直这样就重启 ScreenMemo",
        vars: { cli: "Claude Code" },
      });
    }
    // cliModel 自己的英文说明（这一轮没有可用的工具）、没带原文时
    for (const bare of ["no tools for this turn", undefined, "endpoint_failed"]) {
      expect(bridgeFailureCopy("endpoint_failed", bare, "Codex"), String(bare)).toEqual({
        key: "ScreenMemo 没能为这一轮准备工具。重试一次；一直这样就重启 ScreenMemo",
        vars: {},
      });
    }
    expect(meaningfulDetail("listen EACCES: permission denied")).toBe("listen EACCES: permission denied");
    expect(meaningfulDetail("EADDRINUSE")).toBe("EADDRINUSE");
    expect(meaningfulDetail("failed")).toBeNull();
  });
});

describe("系统提示：CLI 和 API 用同一份（buildInstructions）", () => {
  const cliAgent = (provider: string) => {
    host.provider = provider;
    return agent();
  };

  it("CLI 版：只能经工具读屏幕记录；没有委派、没有 configure_mcp_server；没有「只依据这些片段」；时间和范围的说明照旧", () => {
    const a = cliAgent("claude-cli");
    const text = String(a.settings.instructions);
    expect(text).toContain("你只能通过 ScreenMemo 的工具读取用户的屏幕记录");
    expect(text).toContain("mcp__screenmemo__");
    expect(text).toContain("先简短说明你要查什么，再调用工具");
    expect(text).not.toContain("delegate_subagents");
    expect(text).not.toContain("configure_mcp_server");
    expect(text).toContain("「设置 › AI › 技能和 MCP」");
    expect(text).not.toContain("只依据这些片段");
    expect(text).not.toContain("[frame: ");
    expect(text).toContain("<turn_time>");
    expect(text).toContain("<query_context>");
    expect(text).toContain("skipped_excluded");
    expect(text).toContain("use_skill");
    expect(text).toContain("已启用 1 个外部 MCP 工具");
    expect(text).toContain("generate_image");
    expect(text).toContain("get_images 目视检查");
  });

  it("CLI 的 activeTools 就是 cliToolNames：Claude Code 和 Codex 都带动作工具（Codex 的已实测），提示词跟着写", () => {
    const claude = cliAgent("claude-cli");
    expect(claude.settings.activeTools).toEqual(cliToolNames(claude.tools, { canSee: undefined, actionTools: true, kind: "claude" }));
    expect(claude.settings.stopWhen).toBeDefined();
    const codex = cliAgent("codex-cli");
    const names: string[] = codex.settings.activeTools;
    expect(names).toEqual(cliToolNames(codex.tools, { canSee: undefined, actionTools: true, kind: "codex" }));
    expect(names.some((name) => !READ_ONLY_TOOLS.has(name))).toBe(true);
    expect(names).toContain("generate_image");
    const text = String(codex.settings.instructions);
    expect(text).toContain("generate_image");
    expect(text).toContain("外部 MCP 工具");
  });

  it("API 版：委派、configure_mcp_server 确认、generate_image 都在，没有 CLI 的那两句；不要模型定计划（不提、不给 update_todos）", () => {
    const a = cliAgent("fake-provider");
    const text = String(a.settings.instructions);
    expect(text).toContain("delegate_subagents");
    expect(text).toContain("修改设置的工具（configure_mcp_server）会先由用户在界面上确认");
    expect(text).not.toContain("update_todos");
    expect(text).not.toContain("列出简短计划");
    expect(text).toContain("generate_image");
    expect(text).toContain("已启用 2 个外部 MCP 工具");
    expect(text).not.toContain("你只能通过 ScreenMemo 的工具读取");
    // 给模型的是除 update_todos 以外的全部工具；update_todos 的定义还在（旧对话重放）
    expect(a.settings.activeTools).toEqual(Object.keys(a.tools).filter((name) => name !== "update_todos"));
    expect(Object.keys(a.tools)).toContain("update_todos");
  });

  it("CLI 版同样不提、不给 update_todos", () => {
    for (const provider of ["claude-cli", "codex-cli"]) {
      const a = cliAgent(provider);
      expect(a.settings.activeTools).not.toContain("update_todos");
      expect(String(a.settings.instructions)).not.toContain("update_todos");
    }
  });
});

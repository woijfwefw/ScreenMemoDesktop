/**
 * 「模型上下文」的抓取（contextRecorder.ts）：一次请求怎么分成各段、数字是不是手算的字节 ÷ 4，重试、续写、预算、深合并、出错不外抛。
 * 纯数据，不起模型、不碰 IPC（整条链路见 contextRecorder.flow.test.ts）。
 */
import { describe, expect, it, vi } from "vitest";
import { readUIMessageStream } from "ai";
import {
  ContextRecorder,
  ContextTextCache,
  bridgeResultSize,
  capToolCatalog,
  contextBeforeEnd,
  measureApiRequest,
  measureCliRequest,
  reasoningSent,
  resultSize,
  storedTextHashes,
  toolCatalog,
  type RecorderInit,
} from "./contextRecorder";
import {
  MANIFEST_MAX_BYTES,
  MAX_CALLS,
  MAX_GROUPS,
  SUMMARY_PREFIX,
  TEXT_CAP_BYTES,
  capContextText,
  isContextManifest,
  parseToolCatalog,
  textHash,
  type ContextManifest,
  type ContextText,
} from "./contextManifest";
import { FILE_TOKENS, IMAGE_TOKENS, tokensOfBytes, utf8Bytes } from "./tokenEstimate";
import { FLATTEN_SEPARATOR, flattenMessage, flattenPrompt, imageNote, withImageNote } from "./cliPrompt";

const b = (text: string) => utf8Bytes(text);
const tok = (text: string) => tokensOfBytes(b(text));
const json = (value: unknown) => JSON.stringify(value);
const SEP = b(FLATTEN_SEPARATOR);

const API_INIT: RecorderInit = {
  path: "api",
  cliKind: null,
  protocol: "openai-compatible",
  capTokens: 100_000,
  windowTokens: 120_000,
  windowSource: "declared",
  now: () => 1_000,
};
const CLI_INIT: RecorderInit = {
  path: "cli",
  cliKind: "codex",
  protocol: "cli",
  capTokens: 226_666,
  windowTokens: 272_000,
  windowSource: "fallback",
  now: () => 2_000,
};

/* ---------------- API：一次请求的各段 ---------------- */

const SUMMARY = `${SUMMARY_PREFIX}\n之前聊过 Figma 的排版`;
const QC = '<query_context>{"apps":["Figma"]}</query_context>\n';
const TT = "\n<turn_time>2026-11-18T09:00+08:00(Wed)</turn_time>";
const HISTORY_RESULT = { segments: [1, 2], note: "历史结果" };

/** 摘要 + 两组之前的对话（第一组带图、推理、工具调用和结果）+ 这一轮的提问（范围 + 时间）+ 这一轮第 1 步的调用和结果 */
const apiMessages = (step2 = true): any[] => [
  { role: "assistant", content: [{ type: "text", text: SUMMARY }] },
  { role: "user", content: [{ type: "text", text: "看看这张图" }, { type: "file", mediaType: "image/png", data: "AAAA" }, { type: "file", mediaType: "application/pdf", data: "PDF" }] },
  {
    role: "assistant",
    content: [
      { type: "reasoning", text: "想一想" },
      { type: "text", text: "图里是代码" },
      { type: "tool-call", toolCallId: "h1", toolName: "search_segments", input: { query: "代码" } },
    ],
  },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "h1", toolName: "search_segments", output: { type: "json", value: HISTORY_RESULT } }] },
  { role: "assistant", content: [{ type: "text", text: "结论" }] },
  { role: "user", content: "再问" },
  { role: "assistant", content: [{ type: "text", text: "再答" }] },
  { role: "user", content: [{ type: "text", text: QC }, { type: "text", text: "上周我做了什么？" }, { type: "text", text: TT }] },
  ...(step2
    ? [
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "先查" },
            { type: "text", text: "我查一下" },
            { type: "tool-call", toolCallId: "c1", toolName: "search_segments", input: { query: "Figma" } },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "c1",
              toolName: "search_segments",
              output: { type: "content", value: [{ type: "text", text: "三张截图" }, { type: "file-data", data: "x", mediaType: "image/jpeg" }] },
            },
          ],
        },
      ]
    : []),
];

const TOOL_DEFS = [
  { type: "function", name: "search_segments", description: "搜动态", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
  { type: "function", name: "use_skill", description: "读技能说明：写周报", inputSchema: { type: "object", properties: {} } },
  { type: "function", name: "mcp_notion_search", description: "[External MCP] 搜 Notion", inputSchema: { type: "object", properties: {} } },
];

describe("measureApiRequest：一次请求 → 各段（字节 ÷ 4 向上取整，图片每张 1,000）", () => {
  it("摘要、之前的对话（按 user 开新组，带图、推理、调用和结果）、这一轮你发的（正文 / 范围 / 时间）、这一轮已经走过的步骤", () => {
    const m = measureApiRequest({ instructions: "SYSTEM 规则", messages: apiMessages(), protocol: "openai-compatible", toolDefs: TOOL_DEFS, sources: { external: new Set(["mcp_notion_search"]) } });
    expect(m.system).toEqual({ tokens: tok("SYSTEM 规则"), body: "SYSTEM 规则" });
    expect(m.summary).toEqual({ tokens: tok(SUMMARY), body: SUMMARY });
    expect(m.groups).toEqual([
      [
        tok("看看这张图") + IMAGE_TOKENS + FILE_TOKENS,
        tokensOfBytes(b("想一想") + b("图里是代码") + b("结论")),
        tok(json({ query: "代码" })) + tok(json(HISTORY_RESULT)),
        1,
        1,
      ],
      [tok("再问"), tok("再答"), 0, 0, 0],
    ]);
    expect(m.user).toEqual({
      tokens: tok("上周我做了什么？") + tok(QC) + tok(TT),
      text: tok("上周我做了什么？"),
      scope: tok(QC),
      time: tok(TT),
      images: 0,
      files: 0,
    });
    expect(m.calls).toEqual([["c1", tok("三张截图") + IMAGE_TOKENS, 1]]);
    expect(m.own).toBe(tokensOfBytes(b("先查") + b("我查一下") + b(json({ query: "Figma" }))));
    expect(m.tools?.map((t) => [t.name, t.source])).toEqual([
      ["search_segments", "builtin"],
      ["use_skill", "skill"],
      ["mcp_notion_search", "mcp"],
    ]);
    expect(m.tools?.[0].tokens).toBe(tokensOfBytes(b("search_segments") + b("搜动态") + b(json(TOOL_DEFS[0].inputSchema))));
  });

  it("推理按各家适配器的实际规则算（F5）：openai 不算；anthropic 只算带签名的；openai-compatible / google 算", () => {
    const signed = { type: "reasoning", text: "x", providerOptions: { anthropic: { signature: "sig" } } };
    const redacted = { type: "reasoning", text: "x", providerOptions: { anthropic: { redactedData: "d" } } };
    const plain = { type: "reasoning", text: "x" };
    const table: [Parameters<typeof reasoningSent>[0], any, boolean][] = [
      ["openai", plain, false],
      ["openai", signed, false],
      ["openai-compatible", plain, true],
      ["google", plain, true],
      ["anthropic", plain, false],
      ["anthropic", redacted, false],
      ["anthropic", signed, true],
      ["cli", plain, false],
    ];
    for (const [protocol, part, sent] of table) expect([protocol, reasoningSent(protocol, part)]).toEqual([protocol, sent]);
    const openai = measureApiRequest({ instructions: "", messages: apiMessages(), protocol: "openai" });
    expect(openai.groups[0][1]).toBe(tokensOfBytes(b("图里是代码") + b("结论")));
    expect(openai.own).toBe(tokensOfBytes(b("我查一下") + b(json({ query: "Figma" }))));
  });

  it("工具结果的大小：json / text / error / content（图片、别的文件）；同一个 toolCallId 跨步只 stringify 一次", () => {
    expect(resultSize({ type: "text", value: "abcd" })).toEqual([1, 0]);
    expect(resultSize({ type: "error-text", value: "abcde" })).toEqual([2, 0]);
    expect(resultSize({ type: "error-json", value: { e: 1 } })).toEqual([tok(json({ e: 1 })), 0]);
    expect(resultSize({ type: "execution-denied", reason: "no" })).toEqual([1, 0]);
    expect(resultSize({ type: "content", value: [{ type: "image-data", data: "x" }, { type: "file", mediaType: "application/zip", data: { type: "data", data: "z" } }] })).toEqual([
      IMAGE_TOKENS + FILE_TOKENS,
      1,
    ]);
    expect(bridgeResultSize({ content: [{ type: "text", text: "abcdefgh" }, { type: "image", data: "x", mimeType: "image/png" }], isError: false })).toEqual([2 + IMAGE_TOKENS, 1]);

    const stringify = vi.spyOn(JSON, "stringify");
    const recorder = new ContextRecorder(() => {});
    recorder.begin(API_INIT);
    for (const stepNumber of [0, 1, 2]) recorder.apiStep({ stepNumber, instructions: "S", messages: apiMessages(), stepTools: TOOL_DEFS });
    expect(stringify.mock.calls.filter(([value]) => value === HISTORY_RESULT)).toHaveLength(1);
    stringify.mockRestore();
  });

  it("没有用户消息（不该发生）：摘要之后的全部算之前的对话，不丢", () => {
    const m = measureApiRequest({ instructions: "", messages: [{ role: "assistant", content: [{ type: "text", text: "孤零零的回答" }] }], protocol: "openai" });
    expect(m.groups).toEqual([[0, tok("孤零零的回答"), 0, 0, 0]]);
    expect(m.user.tokens).toBe(0);
  });
});

/* ---------------- CLI：交给 CLI 的文字 → 各段 ---------------- */

describe("measureCliRequest：先按消息分组、再分别压平（F7），各段加起来正好是交给 CLI 的 prompt", () => {
  const messages: any[] = [
    { role: "system", content: "SYS（单独交给 CLI，不在 prompt 里）" },
    { role: "assistant", content: [{ type: "text", text: `${SUMMARY_PREFIX}\n摘要` }] },
    { role: "assistant", content: [{ type: "text", text: "压缩后保留的尾部从回答开始" }] },
    { role: "user", content: [{ type: "text", text: "问1" }] },
    // 只有工具调用的回答、工具消息：flattenPrompt 跳过它们，不能把组弄错
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "x", toolName: "search_segments", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "x", toolName: "search_segments", output: { type: "json", value: { secret: "old" } } }] },
    { role: "assistant", content: [{ type: "text", text: "答1" }] },
    { role: "user", content: [{ type: "text", text: "问2" }, { type: "file", mediaType: "image/png", data: "AA" }] },
    // 没有回答的一轮
    { role: "user", content: [{ type: "text", text: "问3" }] },
    { role: "user", content: [{ type: "text", text: "<query_context>{}</query_context>\n" }, { type: "text", text: "现在呢？" }, { type: "file", mediaType: "image/png", data: "BB" }, { type: "text", text: "\n<turn_time>T</turn_time>" }] },
  ];
  const nonSystem = messages.slice(1);
  const chunk = (i: number) => flattenMessage(nonSystem[i]);
  const note = imageNote("codex", ["C:/sandbox/a.png"]);
  const promptText = withImageNote(flattenPrompt(nonSystem), note);
  const tools = [{ name: "search_segments", description: "搜", inputSchema: { type: "object" }, readOnly: true, timeoutMs: 1 }];

  it("摘要、四组之前的对话（只有工具调用的回答不占一段）、这一轮你发的（含附图说明和它前面的空行）", () => {
    const m = measureCliRequest({ system: "SYS", messages, promptText, tools, images: 1 });
    expect(m.system.tokens).toBe(tok("SYS"));
    expect(m.summary).toEqual({ tokens: tokensOfBytes(b(chunk(0)) + SEP), body: `${SUMMARY_PREFIX}\n摘要` });
    expect(m.groups).toEqual([
      [0, tokensOfBytes(b(chunk(1)) + SEP), 0, 0, 0],
      [tokensOfBytes(b(chunk(2)) + SEP), tokensOfBytes(b(chunk(5)) + SEP), 0, 1, 0],
      [tokensOfBytes(b(chunk(6)) + SEP), 0, 0, 0, 0],
      [tokensOfBytes(b(chunk(7)) + SEP), 0, 0, 0, 0],
    ]);
    const scope = b("<query_context>{}</query_context>\n");
    const time = b("\n<turn_time>T</turn_time>");
    const textBytes = b(chunk(8)) - scope - time + SEP + b(note);
    expect(m.user).toEqual({
      tokens: tokensOfBytes(textBytes) + tokensOfBytes(scope) + tokensOfBytes(time) + IMAGE_TOKENS,
      text: tokensOfBytes(textBytes),
      scope: tokensOfBytes(scope),
      time: tokensOfBytes(time),
      images: 1,
      files: 0,
    });
    // 字节上正好对得上：摘要 + 各组 + 这一轮 = prompt 原串
    const pieces = [b(chunk(0)) + SEP, b(chunk(1)) + SEP, b(chunk(2)) + SEP, b(chunk(5)) + SEP, b(chunk(6)) + SEP, b(chunk(7)) + SEP, b(chunk(8)) + SEP + b(note)];
    expect(pieces.reduce((a, c) => a + c, 0)).toBe(b(promptText));
    expect(m.tools?.map((t) => t.name)).toEqual(["search_segments"]);
    expect(m.calls).toEqual([]);
    expect(m.own).toBe(0);
  });
});

/* ---------------- recorder ---------------- */

describe("ContextRecorder", () => {
  it("begin 之后、第一次抓到之前是 null；rev 单调递增；按 stepNumber 覆盖（重试回调两次快照一样，F4）", () => {
    const texts: ContextText[] = [];
    const r = new ContextRecorder((text) => texts.push(text));
    r.setExternalTools(["mcp_notion_search"]);
    r.begin(API_INIT);
    expect(r.snapshot()).toBeNull();
    const revs = [r.rev];
    r.apiStep({ stepNumber: 0, instructions: "SYSTEM 规则", messages: apiMessages(false), stepTools: TOOL_DEFS });
    revs.push(r.rev);
    const step0 = r.snapshot()!;
    expect(step0.requests).toMatchObject({ count: 1, firstReported: null, lastReported: null });
    expect(step0.requests.first).toBe(step0.requests.last);
    r.stepUsage(4_321);
    revs.push(r.rev);
    r.apiStep({ stepNumber: 1, instructions: "SYSTEM 规则", messages: apiMessages(), stepTools: TOOL_DEFS });
    revs.push(r.rev);
    const once = r.snapshot()!;
    // 429 重试：同一步再回调一次
    r.apiStep({ stepNumber: 1, instructions: "SYSTEM 规则", messages: apiMessages(), stepTools: TOOL_DEFS });
    revs.push(r.rev);
    expect(r.snapshot()).toEqual(once);
    expect(revs).toEqual([...revs].sort((a, c) => a - c));
    expect(new Set(revs).size).toBe(revs.length);

    expect(once.capturedAt).toBe(1_000);
    expect(once.requests).toEqual({
      count: 2,
      first: step0.requests.first,
      last: once.requests.last,
      firstReported: 4_321,
      lastReported: 4_321,
    });
    const sections =
      once.system.tokens + once.tools.tokens + (once.summary?.tokens ?? 0) + once.history.tokens + once.user.tokens + once.results.tokens + once.results.own;
    expect(once.requests.last).toBe(sections);
    expect(once.results.calls).toEqual({ c1: [tok("三张截图") + IMAGE_TOKENS, 1] });
    expect(once.results.tokens).toBe(tok("三张截图") + IMAGE_TOKENS);
    expect(once.results.reported).toBeNull();
    expect(once.cliExtra).toBeNull();
    expect(once.history.textOnly).toBe(false);
    expect(once.summary?.text?.hash).toBe(textHash("summary", SUMMARY));
    // 原文只交给 sink 一次（同一轮），清单里只有 hash
    expect(texts.map((t) => t.kind)).toEqual(["system", "tools"]);
    expect(once.system.text).toEqual({ hash: textHash("system", "SYSTEM 规则"), truncated: false });
    expect(parseToolCatalog(texts[1].body)?.map((e) => e.source)).toEqual(["builtin", "skill", "mcp"]);
    expect(storedTextHashes(once)).toEqual([texts[0].hash, texts[1].hash]);
    expect(isContextManifest(once)).toBe(true);
    // 下一轮：原文照样再交给 sink（内存缓存可能已经挤掉了），hash 不变
    r.begin(API_INIT);
    r.apiStep({ stepNumber: 0, instructions: "SYSTEM 规则", messages: apiMessages(false), stepTools: TOOL_DEFS });
    expect(texts.map((t) => t.kind)).toEqual(["system", "tools", "system", "tools"]);
  });

  it("审批之后续写同一条消息（resumeFrom）：步数、calls 接着记，第一次请求的数字保留", () => {
    const r = new ContextRecorder(() => {});
    r.begin(API_INIT);
    r.apiStep({ stepNumber: 0, instructions: "S", messages: apiMessages(false), stepTools: TOOL_DEFS });
    r.stepUsage(100);
    r.apiStep({ stepNumber: 1, instructions: "S", messages: apiMessages(), stepTools: TOOL_DEFS });
    r.stepUsage(200);
    const before = r.snapshot()!;
    r.begin({ ...API_INIT, now: () => 9_999, resumeFrom: before });
    expect(r.snapshot()).toBeNull();
    const more = [
      ...apiMessages(),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c2", toolName: "configure_mcp_server", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c2", toolName: "configure_mcp_server", output: { type: "text", value: "ok" } }] },
    ];
    r.apiStep({ stepNumber: 0, instructions: "S", messages: more, stepTools: TOOL_DEFS });
    r.stepUsage(300);
    const after = r.snapshot()!;
    expect(after.capturedAt).toBe(before.capturedAt);
    expect(after.requests).toMatchObject({ count: 3, first: before.requests.first, firstReported: 100, lastReported: 300 });
    expect(Object.keys(after.results.calls)).toEqual(["c1", "c2"]);
  });

  it("CLI：cliRequest + 交回 CLI 的结果 + 每次请求的输入 → measured 的 cliExtra（≥ 0）、reported 增量（F2）、CLI 报的窗口", () => {
    const texts: ContextText[] = [];
    const r = new ContextRecorder((text) => texts.push(text));
    r.begin(CLI_INIT);
    const tools = [{ name: "search_segments", description: "搜", inputSchema: { type: "object" }, readOnly: true, timeoutMs: 1 }];
    r.cliRequest({ system: "SYS", messages: [{ role: "user", content: [{ type: "text", text: "问" }] }], promptText: "用户：问", tools, images: 0 });
    const first = r.snapshot()!;
    expect(first.cliExtra).toEqual({ tokens: null, basis: "unknown", text: null });
    expect(first.requests).toEqual({ count: 1, first: first.requests.first, last: first.requests.first, firstReported: null, lastReported: null });
    expect(first.history.textOnly).toBe(true);
    r.cliResult("call_1", { content: [{ type: "text", text: "x".repeat(400) }], isError: false });
    r.cliStats({ count: 3, firstInput: 5_000, lastInput: 30_000, contextWindow: 828_400 });
    const s = r.snapshot()!;
    expect(s.results).toMatchObject({ tokens: 100, calls: { call_1: [100, 0] }, own: 0, reported: 25_000 });
    expect(s.requests).toMatchObject({ count: 3, firstReported: 5_000, lastReported: 30_000 });
    expect(s.requests.last).toBe(s.requests.first + 100);
    expect(s.cliExtra).toEqual({ tokens: 5_000 - s.requests.first, basis: "measured", text: null });
    expect(s.windowTokens).toBe(828_400);
    expect(s.windowSource).toBe("cli");
    expect(s.tools.deferred).toBe(false);
    // 报的第一次比我们估的还小：不写负数
    r.cliStats({ count: 1, firstInput: 1, lastInput: 1, contextWindow: null });
    expect(r.snapshot()!.cliExtra?.tokens).toBe(0);
    expect(r.snapshot()!.results.reported).toBeNull();
    expect(r.snapshot()!.windowSource).toBe("fallback");
  });

  it("Codex code mode（F1）：工具不进第一次 / 最后一次请求，cliExtra 不少算；toolMode 不知道时 exec- 开头的调用也会认出来", () => {
    const tools = [{ name: "search_segments", description: "搜".repeat(500), inputSchema: { type: "object" }, readOnly: true, timeoutMs: 1 }];
    const request = { system: "SYS", messages: [{ role: "user", content: [{ type: "text", text: "问" }] }], promptText: "用户：问", tools, images: 0 };
    const direct = new ContextRecorder(() => {});
    direct.begin(CLI_INIT);
    direct.cliRequest(request);
    const withTools = direct.snapshot()!;
    expect(withTools.tools.deferred).toBe(false);

    const deferred = new ContextRecorder(() => {});
    deferred.begin({ ...CLI_INIT, deferred: true });
    deferred.cliRequest(request);
    deferred.cliStats({ count: 1, firstInput: 20_000, lastInput: 20_000, contextWindow: null });
    const code = deferred.snapshot()!;
    expect(code.tools.deferred).toBe(true);
    expect(code.tools.tokens).toBe(withTools.tools.tokens);
    expect(code.requests.first).toBe(withTools.requests.first - withTools.tools.tokens);
    expect(code.cliExtra?.tokens).toBe(20_000 - code.requests.first);

    const sniffed = new ContextRecorder(() => {});
    sniffed.begin(CLI_INIT);
    sniffed.cliRequest(request);
    sniffed.cliResult("exec-34ed7683-84b1-44db-8a87-edef3e603e70", { content: [{ type: "text", text: "r" }], isError: false });
    expect(sniffed.snapshot()!.tools.deferred).toBe(true);
    // Claude 的 id 不认
    const claude = new ContextRecorder(() => {});
    claude.begin({ ...CLI_INIT, cliKind: "claude" });
    claude.cliRequest(request);
    claude.cliResult("exec-1", { content: [], isError: false });
    expect(claude.snapshot()!.tools.deferred).toBe(false);
  });

  it("附图：Codex 算进第一次请求；Claude 只记张数、不算进第一次请求（它之后自己用 Read 读），CLI 自带部分不被少算", () => {
    const tools = [{ name: "search_segments", description: "d", inputSchema: { type: "object" } }] as any;
    const request = { system: "SYS", messages: [{ role: "user", content: [{ type: "text", text: "看图" }] }], promptText: "用户：看图", tools, images: 2 };
    const codex = new ContextRecorder(() => {});
    codex.begin(CLI_INIT);
    codex.cliRequest(request);
    const c = codex.snapshot()!;
    expect(c.user.images).toBe(2);
    expect(c.user.tokens).toBeGreaterThanOrEqual(2 * IMAGE_TOKENS);

    const claude = new ContextRecorder(() => {});
    claude.begin({ ...CLI_INIT, cliKind: "claude" });
    claude.cliRequest(request);
    claude.cliStats({ count: 3, firstInput: 9_000, lastInput: 14_000, contextWindow: 200_000 });
    const k = claude.snapshot()!;
    expect(k.user.images).toBe(2);
    expect(k.user.tokens).toBe(c.user.tokens - 2 * IMAGE_TOKENS);
    expect(k.requests.first).toBe(c.requests.first - 2 * IMAGE_TOKENS);
    // CLI 自带 = 第一次实际输入 − 我们交给它的；图片不再从里面被扣掉
    expect(k.cliExtra).toEqual({ tokens: 9_000 - k.requests.first, basis: "measured", text: null });
    // 读图的内容在后续请求里，由 reported 量到
    expect(k.results.reported).toBe(5_000);

    // 显式 kind 优先于 begin 时的 cliKind
    const explicit = new ContextRecorder(() => {});
    explicit.begin(CLI_INIT);
    explicit.cliRequest({ ...request, kind: "claude" });
    expect(explicit.snapshot()!.user.tokens).toBe(k.user.tokens);
  });

  it("CLI 一次请求都没发（cliRequest 没被调）：清单是 null，不会记成发了 1 次", () => {
    const r = new ContextRecorder(() => {});
    r.begin(CLI_INIT);
    expect(r.snapshot()).toBeNull();
  });

  it("超过 TEXT_CAP_BYTES 的原文按字节截短、标 truncated，hash 按存下的那份算（F13）", () => {
    const texts: ContextText[] = [];
    const r = new ContextRecorder((text) => texts.push(text));
    r.begin(API_INIT);
    const huge = "中".repeat(TEXT_CAP_BYTES / 3 + 10);
    r.apiStep({ stepNumber: 0, instructions: huge, messages: [{ role: "user", content: "q" }], stepTools: [] });
    const s = r.snapshot()!;
    const capped = capContextText(huge);
    expect(s.system.text).toEqual({ hash: textHash("system", capped.body), truncated: true });
    expect(texts[0].body).toBe(capped.body);
    expect(b(texts[0].body)).toBeLessThanOrEqual(TEXT_CAP_BYTES);
    expect(s.system.tokens).toBe(tok(huge));
    // 没有工具：没有工具目录的原文
    expect(s.tools).toEqual({ tokens: 0, count: 0, text: null, deferred: false });
  });

  it("工具目录超过 TEXT_CAP_BYTES：按整条截，存下的还是读得懂的 JSON，标 truncated，hash 按存下的那份算", () => {
    const texts: ContextText[] = [];
    const r = new ContextRecorder((text) => texts.push(text));
    r.begin(API_INIT);
    // 60 个外接 MCP 工具，每个描述 ~6 KB（带要转义的引号和中文）：合起来远超 256 KB
    const defs = Array.from({ length: 60 }, (_, i) => ({
      type: "function",
      name: `mcp_big_${i}`,
      description: `"引号"${"说明".repeat(1_000)}`,
      inputSchema: { type: "object", properties: { q: { type: "string", description: "x".repeat(500) } } },
    }));
    r.apiStep({ stepNumber: 0, instructions: "SYSTEM", messages: [{ role: "user", content: "q" }], stepTools: defs });
    const s = r.snapshot()!;
    const body = texts.find((t) => t.kind === "tools")!.body;
    expect(b(body)).toBeLessThanOrEqual(TEXT_CAP_BYTES);
    const entries = parseToolCatalog(body);
    expect(entries).not.toBeNull();
    expect(entries!.length).toBeGreaterThan(0);
    expect(entries!.length).toBeLessThan(defs.length);
    // 留下的是从头开始的整条（最后一条可能去掉了 schema、描述截短）
    expect(entries!.map((e) => e.name)).toEqual(defs.slice(0, entries!.length).map((d) => d.name));
    expect(entries!.slice(0, -1).every((e, i) => e.description === defs[i].description)).toBe(true);
    expect(s.tools.text).toEqual({ hash: textHash("tools", body), truncated: true });
    // 个数、tokens 照样按全部工具记
    expect(s.tools.count).toBe(defs.length);

    // 放得下的不动；一条都放不下也给合法的空数组
    const small = toolCatalog(defs.slice(0, 2));
    expect(capToolCatalog(small)).toEqual({ body: JSON.stringify(small), truncated: false });
    const none = capToolCatalog(small, 10);
    expect(none.truncated).toBe(true);
    expect(parseToolCatalog(none.body)).toEqual([]);
    const one = capToolCatalog(small, b(JSON.stringify([{ ...small[0], description: "", inputSchema: {} }])) + 7);
    expect(parseToolCatalog(one.body)?.map((e) => [e.name, e.inputSchema])).toEqual([[small[0].name, {}]]);
  });

  it("出错一律吞掉、只计数（F25）：sink 抛错、事件是垃圾、没 begin 就调；不打日志", () => {
    const error = vi.spyOn(console, "error");
    const warn = vi.spyOn(console, "warn");
    const r = new ContextRecorder(() => {
      throw new Error("secret system prompt text");
    });
    expect(() => r.apiStep({ stepNumber: 0 })).not.toThrow();
    r.begin(API_INIT);
    expect(() => r.apiStep({ stepNumber: 0, instructions: "S", messages: apiMessages(), stepTools: TOOL_DEFS })).not.toThrow();
    expect(() => r.apiStep({ stepNumber: 1, instructions: "S", messages: { not: "an array" }, stepTools: "nope" })).not.toThrow();
    expect(() => r.apiStep({ stepNumber: 2, instructions: "S", messages: [{ role: "user", content: [null, 5, { type: "tool-result" }] }] })).not.toThrow();
    expect(() => r.cliResult("x", null as any)).not.toThrow();
    expect(() => r.cliStats(null as any)).not.toThrow();
    expect(r.errors).toBeGreaterThan(0);
    expect(r.snapshot()).not.toBeNull();
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    error.mockRestore();
    warn.mockRestore();
  });

  it("走错路径的回调不记：API 轮次的 cliRequest、CLI 轮次的 apiStep / stepUsage", () => {
    const r = new ContextRecorder(() => {});
    r.begin(CLI_INIT);
    r.apiStep({ stepNumber: 0, instructions: "S", messages: apiMessages() });
    r.stepUsage(5);
    expect(r.snapshot()).toBeNull();
    r.begin(API_INIT);
    r.cliRequest({ system: "S", messages: [], promptText: "", tools: [], images: 0 });
    r.cliStats({ count: 1, firstInput: 1, lastInput: 1, contextWindow: 1 });
    expect(r.snapshot()).toBeNull();
  });
});

/* ---------------- 预算和深合并（F6） ---------------- */

/** 41 字符的 Codex 调用 id（exec-<uuid>） */
const execId = (i: number) => `exec-${String(i).padStart(8, "0")}-84b1-44db-8a87-edef3e603e70`;

describe("清单的大小：加入时判断预算，从不删已经发出去的键；客户端深合并之后就是最后一份快照", () => {
  it("API：150 次调用、300 组之前的对话 → calls 不超过 100 条（其余进 more），groups 不超过 100 组（其余进 earlier），≤ 8 KB", () => {
    const history: any[] = [];
    for (let i = 0; i < 300; i += 1) {
      history.push({ role: "user", content: [{ type: "text", text: `问题 ${i}` }] });
      history.push({ role: "assistant", content: [{ type: "text", text: `回答 ${i}` }] });
    }
    const steps: any[] = [];
    for (let i = 0; i < 150; i += 1) {
      steps.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: execId(i), toolName: "search_segments", input: { query: `q${i}` } }] });
      steps.push({ role: "tool", content: [{ type: "tool-result", toolCallId: execId(i), toolName: "search_segments", output: { type: "text", value: "r".repeat(400 + i) } }] });
    }
    const r = new ContextRecorder(() => {});
    r.begin(API_INIT);
    r.apiStep({ stepNumber: 0, instructions: "S", messages: [...history, { role: "user", content: "now" }, ...steps], stepTools: TOOL_DEFS });
    const s = r.snapshot()!;
    const calls = Object.keys(s.results.calls).length;
    expect(calls).toBeLessThanOrEqual(MAX_CALLS);
    expect(s.results.more?.calls).toBe(150 - calls);
    const all = Array.from({ length: 150 }, (_, i) => tokensOfBytes(400 + i)).reduce((a, c) => a + c, 0);
    expect(Object.values(s.results.calls).reduce((a, [t]) => a + t, 0) + (s.results.more?.tokens ?? 0)).toBe(all);
    expect(s.results.tokens).toBe(all);
    expect(s.history.groups.length).toBeLessThanOrEqual(MAX_GROUPS);
    expect(s.history.earlier?.groups).toBe(300 - s.history.groups.length);
    const groupTokens = (g: number[]) => g[0] + g[1] + g[2];
    expect(s.history.groups.reduce((a, g) => a + groupTokens(g), 0) + (s.history.earlier?.tokens ?? 0)).toBe(s.history.tokens);
    // 从旧到新：留下的是最近的那些
    expect(s.history.groups.at(-1)).toEqual([tok("问题 299"), tok("回答 299"), 0, 0, 0]);
    expect(b(JSON.stringify(s))).toBeLessThanOrEqual(MANIFEST_MAX_BYTES);
  });

  it("CLI 一轮里每个结果一份快照，全部按 message-metadata 喂给 readUIMessageStream：合并出来的就是最后一份，≤ 8 KB", async () => {
    const r = new ContextRecorder(() => {});
    r.begin(CLI_INIT);
    const history: any[] = [];
    for (let i = 0; i < 300; i += 1) history.push({ role: "user", content: [{ type: "text", text: `问 ${i}` }] }, { role: "assistant", content: [{ type: "text", text: `答 ${i}` }] });
    history.push({ role: "user", content: [{ type: "text", text: "现在" }] });
    r.cliRequest({ system: "SYS", messages: history, promptText: flattenPrompt(history), tools: [], images: 0 });
    const chunks: any[] = [{ type: "start", messageId: "m1", messageMetadata: { startedAt: 1 } }];
    let sentRev = -1;
    const emit = () => {
      if (r.rev === sentRev) return;
      sentRev = r.rev;
      chunks.push({ type: "message-metadata", messageMetadata: { context: r.snapshot() } });
    };
    emit();
    for (let i = 0; i < 150; i += 1) {
      r.cliResult(execId(i), { content: [{ type: "text", text: "x".repeat(100 + i) }], isError: false });
      if (i % 10 === 0) r.cliStats({ count: i + 1, firstInput: 30_000, lastInput: 30_000 + i * 100, contextWindow: 828_400 });
      emit();
    }
    chunks.push({ type: "finish", messageMetadata: { finishedAt: 2, context: r.snapshot() } });
    const last = r.snapshot()!;
    let message: any;
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    for await (const m of readUIMessageStream({ stream })) message = m;
    expect(message.metadata.context).toEqual(last);
    expect(b(JSON.stringify(message.metadata.context))).toBeLessThanOrEqual(MANIFEST_MAX_BYTES);
    expect(Object.keys(last.results.calls).length).toBeLessThanOrEqual(MAX_CALLS);
    expect(last.results.more).not.toBeNull();
    expect(last.history.earlier).not.toBeNull();
  });
});

/* ---------------- 其余 ---------------- */

describe("工具目录、原文缓存", () => {
  it("toolCatalog：没有名字的跳过；异步的 schema（Promise）按没有参数记，不把 Promise 当 schema 存", () => {
    const entries = toolCatalog([{ name: "" }, { name: "a", inputSchema: Promise.resolve({ type: "object" }) }, { name: "b", description: "d", inputSchema: { type: "object" } }]);
    expect(entries.map((e) => [e.name, e.inputSchema])).toEqual([
      ["a", {}],
      ["b", { type: "object" }],
    ]);
  });

  it("ContextTextCache：按 hash、最近用过的留下（LRU）", () => {
    const cache = new ContextTextCache(2);
    const text = (hash: string): ContextText => ({ hash, kind: "system", body: hash });
    cache.set(text("a"));
    cache.set(text("b"));
    expect(cache.get("a")?.body).toBe("a");
    cache.set(text("c"));
    expect(cache.has("b")).toBe(false);
    expect(cache.has("a")).toBe(true);
    expect(cache.size).toBe(2);
  });

  it("storedTextHashes：说明、工具目录、CLI 基础说明（摘要不另存）", () => {
    const m = { system: { text: { hash: "s" } }, tools: { text: null }, cliExtra: { text: { hash: "c" } }, summary: { text: { hash: "x" } } } as unknown as ContextManifest;
    expect(storedTextHashes(m)).toEqual(["s", "c"]);
  });
});

/* ---------------- 请求被拒：清单要进消息 ---------------- */

describe("contextBeforeEnd：请求被拒（error 块）时，被拒那次请求的清单合并进这条回答", () => {
  const usage = (n: number) => ({ inputTokens: { total: n, noCache: n, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } });

  /** 真的 AbstractChat + DirectChatTransport + ToolLoopAgent；第 failAt 次请求被服务商拒（400 上下文太长）。withContext 和 Ai.tsx 一样 */
  async function run(failAt: number, wrap: boolean) {
    const ai = await import("ai");
    const { MockLanguageModelV4, convertArrayToReadableStream } = await import("ai/test");
    let call = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        const n = call++;
        if (n === failAt) {
          throw new ai.APICallError({ message: "context_length_exceeded", url: "http://x", requestBodyValues: {}, statusCode: 400, isRetryable: false });
        }
        const parts = [
          { type: "stream-start", warnings: [] },
          { type: "tool-call", toolCallId: `c${n}`, toolName: "t", input: "{}" },
          { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: usage(100 * (n + 1)) },
        ];
        return { stream: convertArrayToReadableStream<any>(parts) };
      },
    });
    const recorder = new ContextRecorder(() => {});
    let sentRev = -1;
    const withContext = (out: Record<string, unknown> | undefined, always = false) => {
      if (!always && recorder.rev === sentRev) return out;
      const context = recorder.snapshot();
      if (!context) return out;
      sentRev = recorder.rev;
      return { ...(out ?? {}), context };
    };
    const agent = new ai.ToolLoopAgent({
      model,
      tools: { t: ai.tool({ description: "t", inputSchema: ai.jsonSchema({ type: "object", properties: {} }), execute: async () => ({ ok: 1 }) }) },
      stopWhen: ai.stepCountIs(5),
      onStepStart: (ev: unknown) => recorder.apiStep(ev),
    } as any);
    class Transport extends ai.DirectChatTransport<any, any> {
      override async sendMessages(options: any) {
        recorder.begin(API_INIT);
        const stream = await super.sendMessages(options);
        return wrap ? contextBeforeEnd(stream, () => withContext(undefined, true)) : stream;
      }
    }
    const transport = new Transport({
      agent,
      onError: (e: unknown) => String((e as Error)?.message ?? e),
      messageMetadata: ({ part }: any) => {
        if (part.type === "start") return withContext({ startedAt: 1 });
        if (part.type === "finish") return withContext({ finishedAt: 2 }, true);
        return withContext(undefined);
      },
    } as any);
    class State {
      messages: any[] = [];
      status: any = "ready";
      error: any = undefined;
      pushMessage(m: any) {
        this.messages = [...this.messages, m];
      }
      popMessage() {
        this.messages = this.messages.slice(0, -1);
      }
      replaceMessage(i: number, m: any) {
        this.messages = [...this.messages.slice(0, i), m, ...this.messages.slice(i + 1)];
      }
      snapshot<T>(v: T): T {
        return structuredClone(v);
      }
    }
    class Chat extends ai.AbstractChat<any> {
      constructor() {
        super({ transport, state: new State() as any, onError: () => {} } as any);
      }
    }
    const chat = new Chat();
    await chat.sendMessage({ text: "q" });
    const last = chat.messages[chat.messages.length - 1];
    return { recorded: recorder.snapshot()?.requests.count, metadata: last?.role === "assistant" ? (last.metadata as any) : null };
  }

  it("第 0 次请求被拒：消息里有这次请求的清单（以前只有 startedAt，界面说「没有记录」）", async () => {
    const before = await run(0, false);
    expect(before.metadata?.context).toBeUndefined();
    const after = await run(0, true);
    expect(after.recorded).toBe(1);
    expect(after.metadata?.context?.requests.count).toBe(1);
    expect(after.metadata?.startedAt).toBe(1);
  });

  it("第 2 次请求被拒：消息里是第 3 次请求（被拒的那次）的清单，不是上一次的", async () => {
    const before = await run(2, false);
    expect(before.metadata?.context?.requests.count).toBe(2);
    const after = await run(2, true);
    expect(after.recorded).toBe(3);
    expect(after.metadata?.context?.requests.count).toBe(3);
  });

  it("只多加 message-metadata 块；没有清单时不多发；latest 抛错照样转发", async () => {
    const read = async (s: ReadableStream<any>) => {
      const out: any[] = [];
      const reader = s.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return out;
        out.push(value);
      }
    };
    const chunks = [{ type: "start" }, { type: "text-delta", id: "t", delta: "a" }, { type: "error", errorText: "x" }];
    const src = () => new ReadableStream<any>({ start: (c) => (chunks.forEach((x) => c.enqueue(x)), c.close()) });
    expect(await read(contextBeforeEnd(src(), () => ({ context: { k: 1 } })))).toEqual([
      chunks[0],
      chunks[1],
      { type: "message-metadata", messageMetadata: { context: { k: 1 } } },
      chunks[2],
    ]);
    expect(await read(contextBeforeEnd(src(), () => undefined))).toEqual(chunks);
    expect(
      await read(
        contextBeforeEnd(src(), () => {
          throw new Error("boom");
        }),
      ),
    ).toEqual(chunks);
  });
});

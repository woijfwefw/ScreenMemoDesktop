/**
 * 「模型上下文」的视图模型（contextView.ts）：
 * - 段按模型实际收到的先后排，不存在的段去掉（不是 CLI、没有摘要；预计里没有「工具结果」）；
 * - 占比 = tokens ÷ 模型窗口，<1%、「不知道」；deferred 的工具按 0 算；合计 = 各段之和（CLI 有 lastReported 用它）；
 * - not-recorded / running / preview 的状态；CLI 只带文字的说明、三种 cliExtra 的说明、reported 和「{cli} 报告」；
 * - 工具结果的行就是 buildTurnModel 的行（对话 4 的形状），tokens = Σ calls，没记到的是 null，more 原样带上；
 * - 之前的对话和清单从尾部对齐：清单的组比载入的多 → 合成一行「还没载入」；第一组没有你问；
 * - 工具参数拼成人话，不出现 JSON；摘要按 hash 认是不是当时那一份；默认选哪一轮、页脚的 id 按轮号回落。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

const i18n = await import("../../i18n");
const { SUMMARY_PREFIX, textHash, CONTEXT_SECTIONS } = await import("../../ai/contextManifest");
const { assistantTurns } = await import("./context");
const view = await import("./contextView");
const { conv4Parts, CONV4_STARTED_AT } = await import("./__fixtures__/conv4Shape");
const { buildTurnModel } = await import("./toolPresenter");

type ContextManifest = import("../../ai/contextManifest").ContextManifest;

afterEach(() => i18n.setLangPref("zh"));

function manifest(over: Partial<ContextManifest> = {}): ContextManifest {
  return {
    v: 1,
    path: "api",
    cliKind: null,
    protocol: "openai-compatible",
    capturedAt: 1,
    capTokens: 100_000,
    windowTokens: 120_000,
    windowSource: "declared",
    requests: { count: 1, first: 0, last: 0, firstReported: null, lastReported: null },
    system: { tokens: 2_300, text: { hash: "0000000000000a-10", truncated: false } },
    tools: { tokens: 2_900, count: 11, text: { hash: "0000000000000b-10", truncated: false }, deferred: false },
    summary: null,
    history: { tokens: 0, groups: [], earlier: null, textOnly: false },
    user: { tokens: 120, text: 80, scope: 0, time: 40, images: 0, files: 0 },
    results: { tokens: 0, calls: {}, more: null, own: 0, reported: null },
    cliExtra: null,
    ...over,
  };
}

const user = (id: string, text: string, extra: Record<string, unknown> = {}) => ({ id, role: "user", parts: [{ type: "text", text }], metadata: { sentAt: 1000 }, ...extra });
const answer = (id: string, text: string, parts: any[] = [], meta: Record<string, unknown> = {}) => ({
  id,
  role: "assistant",
  parts: [...parts, { type: "text", text }],
  metadata: meta,
});

describe("段的顺序和有没有", () => {
  it("API、没有摘要：说明 → 工具 → 之前的对话 → 这一轮你发的 → 工具结果；CLI 有摘要：七段都在，顺序同 CONTEXT_SECTIONS", () => {
    const visible = [user("u1", "上周做了什么？"), answer("a1", "答")];
    const [turn] = assistantTurns(visible);
    const api = view.turnContextView(turn, visible, { kind: "turn", manifest: manifest(), running: false });
    expect(api.state).toBe("recorded");
    expect(api.sections.map((s) => s.kind)).toEqual(["system", "tools", "history", "user", "results"]);
    expect(api.question).toBe("上周做了什么？");

    const cli = view.turnContextView(turn, visible, {
      kind: "turn",
      running: false,
      manifest: manifest({
        path: "cli",
        cliKind: "codex",
        protocol: "cli",
        summary: { tokens: 900, text: null },
        cliExtra: { tokens: 10_000, basis: "measured", text: null },
      }),
    });
    expect(cli.sections.map((s) => s.kind)).toEqual([...CONTEXT_SECTIONS]);
    expect(cli.cliName).toBe("Codex");
    // 相邻的段颜色档不同（4 档轮着来）
    expect(cli.sections.map((s) => s.tier)).toEqual([0, 1, 2, 3, 0, 1, 2]);
  });

  it("预计：没有「工具结果」、没有「你问」；这一轮你发的标成预计", () => {
    const visible = [user("u1", "问"), answer("a1", "答")];
    const out = view.turnContextView(null, visible, { kind: "preview", preview: { manifest: manifest(), texts: [] } });
    expect(out.state).toBe("preview");
    expect(out.key).toBe(view.NEXT_KEY);
    expect(out.question).toBe("");
    expect(out.sections.map((s) => s.kind)).toEqual(["system", "tools", "history", "user"]);
    expect(out.sections.find((s) => s.kind === "user")?.body).toMatchObject({ type: "user", preview: true, message: null });
  });

  it("没有清单：not-recorded，一段都不列；正在跑、清单还没抓到：running", () => {
    const visible = [user("u1", "问"), answer("a1", "答")];
    const [turn] = assistantTurns(visible);
    const old = view.turnContextView(turn, visible, { kind: "turn", manifest: null, running: false });
    expect(old.state).toBe("not-recorded");
    expect(old.sections).toEqual([]);
    expect(old.question).toBe("问");
    const live = view.turnContextView(turn, visible, { kind: "turn", manifest: null, running: true });
    expect(live.state).toBe("running");
    expect(view.turnContextView(turn, visible, { kind: "turn", manifest: manifest(), running: true }).state).toBe("running");
  });
});

describe("数字", () => {
  it("占比 = tokens ÷ 模型窗口；<1%；null 写「不知道」；英文用英文的紧凑写法", () => {
    expect(view.fmtShare(0.14)).toBe("14%");
    expect(view.fmtShare(0.004)).toBe("<1%");
    expect(view.fmtShare(0)).toBe("0%");
    expect(view.fmtShare(null)).toBe("不知道");
    expect(view.fmtTokens(31_000)).toBe("3.1万");
    expect(view.fmtTokens(950)).toBe("950");
    i18n.setLangPref("en");
    expect(view.fmtTokens(31_000)).toBe("31K");
    expect(view.fmtShare(null)).toBe("Unknown");
  });

  it("API 合计 = 各段之和（工具结果含 own）；自动压缩的刻度在 capTokens × 0.9 ÷ 窗口", () => {
    const visible = [user("u1", "问"), answer("a1", "答")];
    const [turn] = assistantTurns(visible);
    const out = view.turnContextView(turn, visible, {
      kind: "turn",
      running: false,
      manifest: manifest({ results: { tokens: 5_000, calls: {}, more: null, own: 700, reported: null } }),
    });
    const results = out.sections.find((s) => s.kind === "results")!;
    expect(results.tokens).toBe(5_700);
    expect(out.total).toBe(2_300 + 2_900 + 0 + 120 + 5_700);
    expect(out.share).toBeCloseTo(out.total / 120_000);
    expect(results.share).toBeCloseTo(5_700 / 120_000);
    expect(out.compactAt).toBeCloseTo((100_000 * 0.9) / 120_000);
    // 各段占比之和 = 合计的占比
    const sum = out.sections.reduce((t, s) => t + (s.share ?? 0), 0);
    expect(sum).toBeCloseTo(out.share);
  });

  it("deferred（Codex code mode）：工具这一段按 0 算，展开照样列，说明写在开头没发", () => {
    const visible = [user("u1", "问"), answer("a1", "答")];
    const [turn] = assistantTurns(visible);
    const out = view.turnContextView(turn, visible, {
      kind: "turn",
      running: false,
      manifest: manifest({ path: "cli", cliKind: "codex", protocol: "cli", tools: { tokens: 2_900, count: 11, text: null, deferred: true }, cliExtra: { tokens: null, basis: "unknown", text: null } }),
    });
    const tools = out.sections.find((s) => s.kind === "tools")!;
    expect(tools.tokens).toBe(0);
    expect(tools.body).toMatchObject({ type: "tools", deferred: true });
    expect(tools.notes[0].key).toContain("没把这些工具说明放在开头");
    // CLI 自己加的：不知道
    const cli = out.sections.find((s) => s.kind === "cli")!;
    expect(cli.tokens).toBeNull();
    expect(cli.share).toBeNull();
    expect(cli.approx).toBe(true);
    // code mode 下工具结果的说明换成「写小脚本」那句
    expect(out.sections.find((s) => s.kind === "results")!.notes[0].key).toContain("写小脚本");
  });

  it("CLI：三种 cliExtra 各一句说明；CLI 报了窗口才在这一段里写；只带文字的历史说明；有 reported 用它并标「{cli} 报告」，合计用 lastReported", () => {
    const visible = [user("u0", "早先"), answer("a0", "早先的回答"), user("u1", "问"), answer("a1", "答")];
    const turn = assistantTurns(visible)[1];
    const base = {
      path: "cli" as const,
      cliKind: "claude" as const,
      protocol: "cli" as const,
      history: { tokens: 30, groups: [[10, 20, 0, 0, 0] as [number, number, number, number, number]], earlier: null, textOnly: true },
    };
    const notes = (basis: "measured" | "previous" | "unknown", windowSource: "cli" | "declared" = "declared") =>
      view
        .turnContextView(turn, visible, {
          kind: "turn",
          running: false,
          manifest: manifest({ ...base, windowSource, cliExtra: { tokens: basis === "unknown" ? null : 5_000, basis, text: null } }),
        })
        .sections.find((s) => s.kind === "cli")!.notes.map((n) => n.key);
    expect(notes("measured")[1]).toContain("报告的第一次请求");
    expect(notes("previous")[1]).toBe("大小按上一轮实测");
    expect(notes("unknown")[1]).toContain("大小不知道");
    expect(notes("measured")).toHaveLength(2);
    expect(notes("measured", "cli")[2]).toBe("模型窗口 {n}（{cli} 报告）");

    const out = view.turnContextView(turn, visible, {
      kind: "turn",
      running: false,
      manifest: manifest({
        ...base,
        requests: { count: 3, first: 5_400, last: 9_000, firstReported: 10_400, lastReported: 35_400 },
        cliExtra: { tokens: 5_000, basis: "measured", text: null },
        results: { tokens: 1_200, calls: {}, more: null, own: 0, reported: 25_000 },
      }),
    });
    const history = out.sections.find((s) => s.kind === "history")!;
    expect(history.notes.map((n) => n.key)).toEqual(["本机 CLI 模型只收到之前对话的文字，不带之前的工具结果"]);
    expect(history.body).toMatchObject({ type: "history", textOnly: true });
    const results = out.sections.find((s) => s.kind === "results")!;
    expect(results.tokens).toBe(25_000);
    expect(results.tag).toEqual({ key: "{cli} 报告", vars: { cli: "Claude Code" } });
    expect(results.body).toMatchObject({ type: "results", cli: true, reported: 25_000 });
    expect(out.total).toBe(35_400);
  });
});

describe("工具结果：和过程列表同一份行", () => {
  it("对话 4 的形状：行就是 buildTurnModel 的行，tokens = Σ calls（失败的并进成功那一桶也算上），没记到的 null，more 原样带上", () => {
    const parts = conv4Parts();
    const visible = [user("u1", "问"), answer("a1", "答", parts, { startedAt: CONV4_STARTED_AT })];
    const [turn] = assistantTurns(visible);
    const ids = parts.filter((p) => typeof p.toolCallId === "string").map((p) => p.toolCallId as string);
    expect(ids).toHaveLength(40);
    // 只记了前 30 次（更多的进了 more）
    const calls = Object.fromEntries(ids.slice(0, 30).map((id, i) => [id, [100 + i, i === 8 ? 2 : 0] as [number, number]]));
    const out = view.turnContextView(turn, visible, {
      kind: "turn",
      running: false,
      manifest: manifest({ results: { tokens: 99_999, calls, more: { calls: 10, tokens: 4_321 }, own: 0, reported: null } }),
    });
    const body = out.sections.find((s) => s.kind === "results")!.body;
    if (body.type !== "results") throw new Error("results");
    const model = buildTurnModel(visible[1].parts as any, { running: false, keyPrefix: "a1", startedAt: CONV4_STARTED_AT });
    const rows = model.items.filter((item) => item.type === "row") as any[];
    expect(body.rows.map((r) => r.rowKey)).toEqual(rows.map((r) => r.key));
    expect(body.rows.map((r) => r.label)).toEqual(rows.map((r) => r.label));
    for (const [i, row] of body.rows.entries()) {
      const recorded = rows[i].members.map((m: any) => calls[m.part.toolCallId]).filter(Boolean) as [number, number][];
      expect(row.tokens).toBe(recorded.length ? recorded.reduce((t, c) => t + c[0], 0) : null);
      expect(row.images).toBe(recorded.reduce((t, c) => t + c[1], 0));
      expect(row.toolCallId).toBe(rows[i].members[0].part.toolCallId);
    }
    expect(body.rows.some((r) => r.tokens == null)).toBe(true);
    expect(body.more).toEqual({ calls: 10, tokens: 4_321 });
    expect(out.sections.find((s) => s.kind === "results")!.count).toEqual({ one: "1 步", many: "{n} 步", n: rows.length });
  });

  it("还在跑的那一行 running；没有工具调用的一轮：没有行、不写计数", () => {
    const running = [user("u1", "问"), answer("a1", "", [{ type: "tool-search_segments", toolCallId: "c1", state: "input-available", input: { query: "x" } }])];
    const [turn] = assistantTurns(running);
    const out = view.turnContextView(turn, running, { kind: "turn", manifest: manifest(), running: true });
    const body = out.sections.find((s) => s.kind === "results")!.body as any;
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]).toMatchObject({ running: true, tokens: null, toolCallId: "c1" });

    const plain = [user("u1", "问"), answer("a1", "答")];
    const empty = view.turnContextView(assistantTurns(plain)[0], plain, { kind: "turn", manifest: manifest(), running: false });
    const results = empty.sections.find((s) => s.kind === "results")!;
    expect((results.body as any).rows).toEqual([]);
    expect(results.count).toBeUndefined();
  });
});

describe("之前的对话：和清单从尾部对齐", () => {
  const g = (u: number, a: number, t: number, calls = 0, images = 0) => [u, a, t, calls, images] as [number, number, number, number, number];

  it("清单最后一组 = 这一轮前面那一组；轮号、提问、回答前 3 行（去掉证据标记）、第一次调用", () => {
    const visible = [
      user("u1", "第一问"),
      answer("a1", "第一答", [{ type: "tool-search_segments", toolCallId: "t1", state: "output-available", input: {}, output: { count: 1 } }]),
      user("u2", "第二问"),
      answer("a2", "## 结论\n\n本周多一些 [frame: 12]。\n- 一\n- 二\n- 三"),
      user("u3", "这一轮"),
      answer("a3", "答"),
    ];
    const turns = assistantTurns(visible);
    const m = manifest({ history: { tokens: 0, groups: [g(10, 20, 300, 1), g(11, 21, 0, 0, 2)], earlier: null, textOnly: false } });
    const out = view.historyView(turns[2], visible, m);
    expect(out.earlier).toBeNull();
    expect(out.rows.map((r) => [r.turnIndex, r.turnId, r.question, r.tokens, r.calls, r.images, r.toolCallId])).toEqual([
      [1, "a1", "第一问", 330, 1, 0, "t1"],
      [2, "a2", "第二问", 32, 0, 2, null],
    ]);
    expect(out.rows[1].answer).toBe("结论\n本周多一些。\n• 一");
  });

  it("清单的组比载入的多：多出来的（加上 earlier）合成一行「还没载入」；载入了的超过上限只是合并", () => {
    const visible = [user("u2", "第二问"), answer("a2", "第二答"), user("u3", "这一轮"), answer("a3", "答")];
    const turns = assistantTurns(visible);
    const m = manifest({ history: { tokens: 0, groups: [g(1, 1, 1), g(2, 2, 2), g(3, 3, 3)], earlier: { groups: 4, tokens: 400 }, textOnly: false } });
    const out = view.historyView(turns[1], visible, m);
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0].tokens).toBe(9);
    expect(out.earlier).toEqual({ groups: 6, tokens: 3 + 6 + 400, notLoaded: true });

    // 全都载入了，只是超过了上限进了 earlier：合成一行，不说「还没载入」
    const all = [user("u0", "0"), answer("a0", "0"), user("u1", "1"), answer("a1", "1"), ...visible];
    const m2 = manifest({ history: { tokens: 0, groups: [g(2, 2, 2), g(3, 3, 3)], earlier: { groups: 1, tokens: 50 }, textOnly: false } });
    const out2 = view.historyView(assistantTurns(all)[3], all, m2);
    expect(out2.rows.map((r) => r.question)).toEqual(["1", "第二问"]);
    expect(out2.earlier).toEqual({ groups: 1, tokens: 50, notLoaded: false });
  });

  it("第一组没有你问（压缩后保留的尾部从回答开始）；预计（turn = null）用全部可见消息；sum_ 消息不算", () => {
    const visible = [
      { id: "sum_x", role: "assistant", parts: [{ type: "text", text: `${SUMMARY_PREFIX}\n摘要` }] },
      answer("a0", "接着摘要的回答"),
      user("u1", "问"),
      answer("a1", "答"),
    ];
    const m = manifest({ history: { tokens: 0, groups: [g(0, 5, 0), g(3, 4, 0)], earlier: null, textOnly: false } });
    const out = view.historyView(null, visible, m);
    expect(out.rows.map((r) => [r.question, r.turnIndex])).toEqual([
      ["", 1],
      ["问", 2],
    ]);
  });

  it("「在过程里看 ›」用的调用：跳过 current_time（过程列表里没有它那一行），取第一个有行的；只有 current_time 时为 null", () => {
    const time = (id: string) => ({ type: "tool-current_time", toolCallId: id, state: "output-available", input: {}, output: { now: "2026-11-16 14:00" } });
    const search = (id: string) => ({ type: "tool-search_segments", toolCallId: id, state: "output-available", input: { query: "x" }, output: { count: 1 } });
    const visible = [user("u1", "第一问"), answer("a1", "第一答", [time("tm1"), search("s1")]), user("u2", "第二问"), answer("a2", "第二答", [time("tm2")]), user("u3", "这一轮"), answer("a3", "答")];
    const m = manifest({ history: { tokens: 0, groups: [g(1, 1, 1, 2), g(1, 1, 1, 1)], earlier: null, textOnly: false } });
    const out = view.historyView(assistantTurns(visible)[2], visible, m);
    expect(out.rows.map((r) => r.toolCallId)).toEqual(["s1", null]);
    // 和过程列表同一个口径：那个 id 在 buildTurnModel 的某一行里
    const rows = buildTurnModel(visible[1].parts, { running: false }).items.filter((item: any) => item.type === "row") as any[];
    expect(rows.some((row) => row.members.some((step: any) => step.part.toolCallId === out.rows[0].toolCallId))).toBe(true);
  });
});

describe("工具参数拼成人话，不出现 JSON", () => {
  it("类型、必填、范围、可选值；嵌套写「对象 / 列表」，anyOf 写「几种之一」，可空当成那一种，读不懂的写「其他类型」", () => {
    const schema = {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索词" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        apps: { type: "array", items: { type: "string" } },
        filter: { type: "object", properties: { a: { type: "string" } } },
        mode: { enum: ["fast", "deep"] },
        when: { anyOf: [{ type: "string" }, { type: "number" }] },
        maybe: { anyOf: [{ type: "boolean" }, { type: "null" }] },
        odd: { $ref: "#/x" },
      },
      required: ["query"],
    };
    const list = view.toolParams(schema);
    expect(list).toEqual([
      "query（文字，必填）",
      "limit（整数，1–50）",
      "apps（列表）",
      "filter（对象）",
      "mode（可选值：fast / deep）",
      "when（几种之一）",
      "maybe（是或否）",
      "odd（其他类型）",
    ]);
    const text = view.toolParamsText(schema);
    expect(text.startsWith("参数：query（文字，必填） · limit（整数，1–50） · ")).toBe(true);
    expect(text).not.toMatch(/[{}[\]"]|properties/);
    expect(view.toolParamsText({ type: "object", properties: {} })).toBe("没有参数");
    expect(view.toolParamsText(null)).toBe("没有参数");
    // zod .int() 的 ±MAX_SAFE_INTEGER 不是真的边界，不写
    expect(
      view.toolParams({
        type: "object",
        properties: {
          id: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
          any: { type: "integer", minimum: -Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
        },
      }),
    ).toEqual(["id（整数，≥ 0）", "any（整数）"]);
    i18n.setLangPref("en");
    expect(view.toolParams({ type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 50 } }, required: ["limit"] })).toEqual([
      "limit (whole number, required, 1–50)",
    ]);
  });
});

describe("摘要、默认选中、页脚的那一轮", () => {
  it("摘要：现在的 sum_ 文字和清单的 hash 对得上才显示原文；对不上 = 后来又压缩过", () => {
    const text = `${SUMMARY_PREFIX}\n用户这周在做发布。`;
    const messages = [{ id: "sum_1", role: "assistant", parts: [{ type: "text", text }] }, user("u1", "问")];
    expect(view.summaryTextOf(messages)).toBe(text);
    expect(view.summaryTextOf([user("u1", "问")])).toBeNull();
    const visible = [user("u1", "问"), answer("a1", "答")];
    const [turn] = assistantTurns(visible);
    const at = (summaryText: string | null) =>
      view.turnContextView(turn, visible, { kind: "turn", running: false, manifest: manifest({ summary: { tokens: 30, text: { hash: textHash("summary", text), truncated: false } } }) }, { summaryText })
        .sections.find((s) => s.kind === "summary")!.body;
    expect(at(text)).toEqual({ type: "summary", ref: { hash: textHash("summary", text), truncated: false }, text, stale: false });
    expect(at(`${SUMMARY_PREFIX}\n另一份`)).toMatchObject({ text: null, stale: true });
    expect(at(null)).toMatchObject({ text: null, stale: true });
  });

  it("默认选最新一轮有清单的（或正在跑的）；一轮都没有就选预计；页脚的 id 在这一轮任意一条里找，找不到按轮号", () => {
    const withCtx = { context: manifest() };
    const visible = [user("u1", "1"), answer("a1", "1"), user("u2", "2"), answer("a2", "2", [], withCtx), answer("a2b", "2b"), user("u3", "3"), answer("a3", "3")];
    const turns = assistantTurns(visible);
    expect(view.defaultContextKey(turns)).toBe("a2");
    expect(view.defaultContextKey(turns, "a3")).toBe("a3");
    expect(view.defaultContextKey(assistantTurns([user("u1", "1"), answer("a1", "1")]))).toBe(view.NEXT_KEY);
    expect(view.defaultContextKey([])).toBe(view.NEXT_KEY);
    expect(view.resolveTurnRef(turns, { id: "a2b", index: null })?.id).toBe("a2");
    expect(view.resolveTurnRef(turns, { id: "nanoid-gone", index: 3 })?.id).toBe("a3");
    expect(view.resolveTurnRef(turns, { id: "nanoid-gone", index: null })).toBeNull();
  });

  it("范围：时间、应用、动态标题（标 private）、上下文卡标题（private）；附件按图片 / 文件分开", () => {
    const lines = view.scopeLines({
      v: 1,
      summary: "x",
      start: null,
      end: null,
      apps: [],
      segmentIds: [],
      frameIds: [],
      attachments: [{ source: "timeline", kind: "frame", title: "Invoice – Chrome", at: 1 } as any],
      chips: [
        { id: "a", kind: "app", appId: "Figma" },
        { id: "s", kind: "segment", day: "2026-11-16", segmentId: 3, title: "改设计稿" },
      ],
      sentAt: 1000,
    });
    expect(lines).toEqual([
      { text: "这张截图和上面的文字", private: false },
      { text: "只看 Figma", private: false },
      { text: "动态「改设计稿」", private: true },
      { text: "Invoice – Chrome", private: true },
    ]);
    expect(view.scopeLines(null)).toEqual([]);
    const files = view.userFiles({ parts: [{ type: "file", mediaType: "image/png" }, { type: "file", mediaType: "application/pdf", filename: "报价.pdf" }, { type: "text", text: "x" }] });
    expect(files).toEqual({ images: 1, files: ["报价.pdf"] });
  });

  it("回答片段：去掉跟进 / 时间带块、证据标记，[app:名称|id] 留名称", () => {
    const text = "在 [app:Figma|figma.exe] 里改了稿 [seg: 12]。\n\n```timeline-v1\n{\"start\":\"x\"}\n```\n第二行\n```followups-v1\n[\"q\"]\n```\n第三行\n第四行";
    expect(view.answerSnippet(text)).toBe("在 Figma 里改了稿。\n第二行\n第三行");
  });

  it("回答片段：Markdown 记号去掉，代码块、表格行、分隔线不要，列表写成「•」", () => {
    const text = [
      "## 结论",
      "上周 **无法** 统计；`has_more=false`，见 [说明](https://example.com)。",
      "| 应用 | 时长 |",
      "| --- | --- |",
      "```chart-v1",
      '{"type":"bar"}',
      "```",
      "---",
      "- 第一条 *重点*",
      "1. 不会到这里",
    ].join("\n");
    expect(view.answerSnippet(text)).toBe("结论\n上周 无法 统计；has_more=false，见 说明。\n• 第一条 重点");
  });
});

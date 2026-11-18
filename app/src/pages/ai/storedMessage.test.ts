/**
 * 消息落库 / 还原：调用过工具的回答重新打开后，正文还在最后一个步骤之后（不会被过程行当成步骤之间的说明收起来）。
 */
import { describe, expect, it, vi } from "vitest";
import type { StoredMessage } from "./types";

// i18n（toolPresenter 引入）在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
const { mergeSavedRows, needsSave, toStored, toUiMessage } = await import("./storedMessage");
const { layoutMessageParts, partSignature, buildTurnModel } = await import("./toolPresenter");
const { convertToModelMessages } = await import("ai");

/** master（schema 16）以前的读写：content 放最前面，parts_json 里的 part 原样带上；落库时文字进 content、其余进 parts_json */
const masterRead = (r: StoredMessage) => {
  const extra = (r.partsJson ? JSON.parse(r.partsJson) : []).filter(
    (p: any) => p?.type !== "data-sm-message-meta" && p?.type !== "data-sm-context-id",
  );
  return { id: `db_${r.id}`, role: r.role, parts: [...(r.content ? [{ type: "text", text: r.content }] : []), ...extra] };
};
const masterWrite = (m: any, meta: unknown): Pick<StoredMessage, "content" | "partsJson"> => {
  const others = m.parts.filter((p: any) => p.type !== "text");
  others.push({ type: "data-sm-message-meta", data: meta });
  return { content: m.parts.filter((p: any) => p.type === "text").map((p: any) => p.text).join(""), partsJson: JSON.stringify(others) };
};

const answer = {
  id: "msg_1",
  role: "assistant",
  metadata: { startedAt: 1, finishedAt: 2 },
  parts: [
    { type: "step-start" },
    { type: "reasoning", text: "先查动态", state: "done" },
    { type: "tool-search_segments", toolCallId: "c1", state: "output-available", input: { query: "上午" }, output: { segments: [] } },
    { type: "text", text: "我先查一下。", state: "done" },
    { type: "tool-get_frame_text", toolCallId: "c2", state: "output-available", input: { id: 3 }, output: { text: "x" } },
    { type: "text", text: "上午主要在写代码。", state: "done", providerMetadata: { openai: { itemId: "msg_abc" } } },
  ],
};

/** 正文 = layoutMessageParts 选进正文的文字（它吃 assistant-ui 的线程 part：工具是 tool-call + toolName） */
const bodyText = (message: any) => {
  const threadParts = message.parts.map((p: any) =>
    typeof p.type === "string" && p.type.startsWith("tool-") ? { type: "tool-call", toolName: p.type.slice(5) } : p,
  );
  const { body } = layoutMessageParts(partSignature(threadParts));
  return body.map((i) => message.parts[i]).filter((p: any) => p.type === "text").map((p: any) => p.text).join("");
};

describe("toStored / toUiMessage", () => {
  it("新格式：文字按原顺序存进 parts_json，还原后正文仍在最后一个步骤之后，步骤之间的说明仍是说明", () => {
    const stored = toStored(answer);
    expect(stored.content).toBe("我先查一下。上午主要在写代码。");
    const parts = JSON.parse(stored.partsJson!);
    expect(parts.map((p: any) => p.type)).toEqual([
      "step-start",
      "reasoning",
      "tool-search_segments",
      "data-sm-text",
      "tool-get_frame_text",
      "data-sm-text",
      "data-sm-message-meta",
    ]);
    // 文字只留内容（流式状态、服务商条目 id 不落库）
    expect(parts[5]).toEqual({ type: "data-sm-text", data: "上午主要在写代码。" });

    const ui = toUiMessage({ ...stored, id: 8 });
    expect(ui.id).toBe("db_8");
    expect(ui.metadata).toEqual({ startedAt: 1, finishedAt: 2 });
    expect(bodyText(ui)).toBe("上午主要在写代码。");
    const model = buildTurnModel(ui.parts, { running: false } as any);
    expect(model.answerText).toBe("上午主要在写代码。");
    expect(model.items.some((item: any) => item.type === "note" && item.text === "我先查一下。")).toBe(true);
  });

  it("旧格式（parts_json 里没有文字）的回答：content 放在最后一个步骤之后当正文", () => {
    const legacy: StoredMessage = {
      id: 8,
      role: "assistant",
      content: "上午主要围绕 ScreenMemo 展开。",
      partsJson: JSON.stringify([
        { type: "step-start" },
        { type: "reasoning", text: "想", state: "done" },
        { type: "tool-search_segments", toolCallId: "c1", state: "output-available", input: {}, output: {} },
        { type: "data-sm-message-meta", data: { startedAt: 1 } },
      ]),
      createdAt: 1,
    };
    const ui = toUiMessage(legacy);
    expect(ui.parts.map((p: any) => p.type)).toEqual(["step-start", "reasoning", "tool-search_segments", "text"]);
    expect(bodyText(ui)).toBe("上午主要围绕 ScreenMemo 展开。");
    expect(buildTurnModel(ui.parts, { running: false } as any).answerText).toBe("上午主要围绕 ScreenMemo 展开。");
  });

  it("旧格式的用户消息 / 没有步骤的回答：文字照旧在最前面", () => {
    const user: StoredMessage = {
      id: 7,
      role: "user",
      content: "今天上午我在做什么？",
      partsJson: JSON.stringify([{ type: "data-sm-attachment", data: { id: 1 } }, { type: "data-sm-message-meta", data: { sentAt: 1 } }]),
      createdAt: 1,
    };
    expect(toUiMessage(user).parts.map((p: any) => p.type)).toEqual(["text", "data-sm-attachment"]);
    const plain: StoredMessage = { id: 9, role: "assistant", content: "你好", partsJson: null, createdAt: 1 };
    expect(toUiMessage(plain).parts).toEqual([{ type: "text", text: "你好" }]);
  });

  it("只有文字的消息不写 parts_json；压缩摘要保留 id；坏的 parts_json 不崩", () => {
    expect(toStored({ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }).partsJson).toBeNull();
    const summary = toStored({ id: "sum_3", role: "user", parts: [{ type: "text", text: "【此前对话摘要】…" }] });
    expect(toUiMessage({ ...summary, id: 11 }).id).toBe("sum_3");
    expect(toUiMessage({ id: 12, role: "assistant", content: "ok", partsJson: "{not json", createdAt: 1 }).parts).toEqual([{ type: "text", text: "ok" }]);
  });

  it("落库再还原再落库，结果不变（不会每次打开都重写）", () => {
    const once = toStored(answer, { id: 8, role: "assistant", content: "", partsJson: null, createdAt: 5 });
    const twice = toStored(toUiMessage(once), once);
    expect(twice).toEqual(once);
  });

  it("「模型上下文」的清单（metadata.context）落库再还原完全一样：null / false / 0 原样（客户端是深合并，不靠省略字段）", () => {
    const context = {
      v: 1,
      path: "cli",
      cliKind: "codex",
      protocol: "cli",
      capturedAt: 1_763_400_000_000,
      capTokens: 226_666,
      windowTokens: 828_400,
      windowSource: "cli",
      requests: { count: 13, first: 3_210, last: 26_000, firstReported: 12_640, lastReported: 31_118 },
      system: { tokens: 2_365, text: { hash: "0123456789abcd-9459", truncated: false } },
      tools: { tokens: 2_900, count: 11, text: { hash: "fedcba98765432-10477", truncated: false }, deferred: true },
      summary: null,
      history: { tokens: 640, groups: [[30, 580, 0, 40, 0]], earlier: null, textOnly: true },
      user: { tokens: 45, text: 21, scope: 0, time: 13, images: 0, files: 0 },
      results: { tokens: 22_000, calls: { "exec-34ed7683-84b1-44db-8a87-edef3e603e70": [1_200, 0] }, more: null, own: 0, reported: 18_478 },
      cliExtra: { tokens: 9_430, basis: "measured", text: null },
    };
    const message = { ...answer, metadata: { startedAt: 1, finishedAt: 2, context } };
    const stored = toStored(message);
    const ui = toUiMessage({ ...stored, id: 9 });
    expect(ui.metadata).toEqual({ startedAt: 1, finishedAt: 2, context });
    expect(toStored(ui, { ...stored, id: 9 })).toEqual({ ...stored, id: 9 });
  });

  it("更早的版本打开新格式的行：文字只显示一遍，存回去也不变（不会把两遍的文字写进 content）", () => {
    const stored = toStored(answer, { id: 8, role: "assistant", content: "", partsJson: null, createdAt: 5 });
    const old = masterRead(stored);
    expect(old.parts.filter((p: any) => p.type === "text").map((p: any) => p.text)).toEqual(["我先查一下。上午主要在写代码。"]);
    const rewritten = masterWrite(old, answer.metadata);
    expect(rewritten).toEqual({ content: stored.content, partsJson: stored.partsJson });
    // 它存回去的行，这一版照样按原顺序还原
    expect(bodyText(toUiMessage({ ...stored, ...rewritten }))).toBe("上午主要在写代码。");
  });

  it("parts_json 里直接存 text 的行（这个分支早先的开发版写的）照样按顺序还原；文字和 content 对不上时以 content 为准", () => {
    const interim: StoredMessage = {
      id: 8,
      role: "assistant",
      content: "先说一句。正文。",
      partsJson: JSON.stringify([
        { type: "step-start" },
        { type: "text", text: "先说一句。" },
        { type: "tool-search_segments", toolCallId: "c1", state: "output-available", input: {}, output: {} },
        { type: "text", text: "正文。" },
        { type: "data-sm-message-meta", data: { startedAt: 1 } },
      ]),
      createdAt: 1,
    };
    expect(bodyText(toUiMessage(interim))).toBe("正文。");
    // 别的版本改了 content、parts_json 里的文字没跟着改：丢掉旧文字，content 按旧格式放在最后一个步骤之后
    const changed = toUiMessage({ ...interim, content: "改过的回答。" });
    expect(changed.parts.filter((p: any) => p.type === "text").map((p: any) => p.text)).toEqual(["改过的回答。"]);
    expect(bodyText(changed)).toBe("改过的回答。");
  });

  it("旧格式的多步回答：最后一步的 step-start 在文字前面，重放给模型时正文在工具结果之后单独成一步", async () => {
    const legacy: StoredMessage = {
      id: 8,
      role: "assistant",
      content: "ANSWER",
      partsJson: JSON.stringify([
        { type: "step-start" },
        { type: "tool-search_segments", toolCallId: "c1", state: "output-available", input: { query: "q" }, output: { segments: [] } },
        { type: "step-start" },
        { type: "data-sm-message-meta", data: { startedAt: 1 } },
      ]),
      createdAt: 1,
    };
    const ui = toUiMessage(legacy);
    expect(ui.parts.map((p: any) => p.type)).toEqual(["step-start", "tool-search_segments", "step-start", "text"]);
    const model = await convertToModelMessages([{ role: "user", parts: [{ type: "text", text: "Q" }] }, ui]);
    expect(model.map((m: any) => [m.role, (Array.isArray(m.content) ? m.content : [m.content]).map((c: any) => c.type ?? "text")])).toEqual([
      ["user", ["text"]],
      ["assistant", ["tool-call"]],
      ["tool", ["tool-result"]],
      ["assistant", ["text"]],
    ]);
  });
});

describe("needsSave / mergeSavedRows", () => {
  const legacyRow = (id: number): StoredMessage => ({
    id,
    role: "assistant",
    content: `answer ${id}`,
    partsJson: JSON.stringify([
      { type: "step-start" },
      { type: "tool-search_segments", toolCallId: `c${id}`, state: "output-available", input: {}, output: {} },
      { type: "data-sm-message-meta", data: { startedAt: id } },
    ]),
    createdAt: id,
  });

  it("旧格式的行没改就不写回；改了 / 没存过才写", () => {
    const row = legacyRow(3);
    expect(needsSave(toUiMessage(row), row)).toBe(false);
    const user: StoredMessage = { id: 4, role: "user", content: "hi", partsJson: JSON.stringify([{ type: "data-sm-message-meta", data: { sentAt: 1 } }]), createdAt: 4 };
    expect(needsSave(toUiMessage(user), user)).toBe(false);
    const edited = toUiMessage(row);
    edited.parts = edited.parts.map((p: any) => (p.type === "text" ? { ...p, text: "changed" } : p));
    expect(needsSave(edited, row)).toBe(true);
    expect(needsSave(toUiMessage(row), undefined)).toBe(true);
  });

  it("存好的行：历史里有的原地替换，新插入的接到末尾，比已载入那页更早的旧行不接（不会乱序）", () => {
    // 已载入最后 50 条（db_11..db_60）
    const history = Array.from({ length: 50 }, (_, i) => toUiMessage(legacyRow(i + 11)));
    const rowIdOf = (m: any) => Number(String(m.id).slice(3));
    const saved = [legacyRow(2), { ...legacyRow(20), content: "updated 20" }, legacyRow(61), legacyRow(62)];
    const merged = mergeSavedRows(history, saved, new Set([61, 62]), rowIdOf);
    expect(merged.map((m: any) => m.id)).toEqual([...history.map((m: any) => m.id), "db_61", "db_62"]);
    expect(merged[9].parts.find((p: any) => p.type === "text").text).toBe("updated 20");
    // 没标成新插入、但比历史里最新一条还新的也接上
    expect(mergeSavedRows(history, [legacyRow(70)], new Set(), rowIdOf).at(-1).id).toBe("db_70");
  });
});

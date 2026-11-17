/**
 * 正文截图编号（图 1、图 2…）：正文文字和过程模型的 answerText 同一个规则；删了的 / 不显示的不编号；
 * 查看器 / 标记 / 大图 / 来源块共用的 figureList 顺序；「图 4–5」「图 4、6」写法；动态标题去掉开头重复的时间段。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

const i18n = await import("../../i18n");
const { bodyTextOf, cleanSegTitle, figureIdsOf, figureListOf, messageRefs } = await import("./useEvidence");
const { buildTurnModel } = await import("./toolPresenter");
const { figureMarkText, figureNumbersText } = await import("./EvidenceChip");

afterEach(() => i18n.setLangPref("zh"));

let seq = 0;
const tool = (name: string, id = `c${++seq}`) => ({ type: `tool-${name}`, toolCallId: id, state: "output-available", input: {}, output: { count: 1 } });
const text = (value: string) => ({ type: "text", text: value });
const reasoning = (value: string) => ({ type: "reasoning", text: value, state: "done" });
const answerOf = (messages: any[]) => buildTurnModel(messages.flatMap((m) => m.parts), { running: false }).answerText;

describe("bodyTextOf：和 buildTurnModel(...).answerText 一致", () => {
  const cases: [string, any[]][] = [
    ["只有正文", [{ role: "assistant", parts: [text("答案 [frame:1]")] }]],
    ["工具之后的文字是正文，之前的是说明", [{ role: "assistant", parts: [text("先查一下"), tool("search_segments"), reasoning("想"), text("结论 [frame:2]"), text("，补充 [frame:3]")] }]],
    [
      "几条消息合成一轮",
      [
        { role: "assistant", parts: [{ type: "step-start" }, tool("search_screenshots_ocr"), text("中间说明")] },
        { role: "assistant", parts: [tool("get_images"), { type: "data-x", data: 1 }, text("最后 [frame:9]")] },
      ],
    ],
    [
      "同一个 toolCallId 再出现时留在第一次的位置",
      [
        { role: "assistant", parts: [tool("search_segments", "dup"), text("答 [frame:4]")] },
        { role: "assistant", parts: [{ ...tool("search_segments", "dup"), state: "output-available" }] },
      ],
    ],
    ["最后是工具：没有正文", [{ role: "assistant", parts: [text("说明"), tool("get_images")] }]],
  ];
  for (const [name, messages] of cases) {
    it(name, () => {
      expect(bodyTextOf(messages)).toBe(answerOf(messages));
    });
  }
});

describe("编号和查看器列表", () => {
  const frame = (id: number, capturedAt: number) => ({ id, capturedAt, absPath: "", appId: null, ocrText: null, deviceId: "d", starred: false, note: null, ocrRegions: null, fileSize: 0 });

  it("按第一次出现的顺序编号；删了的 / 不显示的不编号；还在确认的照样编号", () => {
    const body = "甲 [frame:30]，乙 [frame:10, 20]，丙 [frame:30] [frame:40]，丁 [frame:50]";
    const status: Record<number, any> = { 30: "ok", 10: "deleted", 20: undefined, 40: "hidden", 50: "ok" };
    const ids = figureIdsOf(body, (id) => status[id]);
    expect(ids).toEqual([30, 20, 50]);
    // 代码里的不算
    expect(figureIdsOf("`[frame:1]` 和 [frame:2]", () => "ok")).toEqual([2]);
  });

  it("figureList：先有编号且能显示的（按编号），再放这一轮其余能显示的（按时间）", () => {
    const frames = new Map([
      [30, frame(30, 3000)],
      [20, frame(20, 2000)],
      [50, frame(50, 5000)],
      [7, frame(7, 700)],
      [8, frame(8, 100)],
    ]);
    const status = (id: number) => (id === 20 ? undefined : "ok") as any;
    const list = figureListOf([50, 30, 20], [frames.get(7)!, frames.get(30)!, frames.get(8)!, frames.get(50)!], (id) => frames.get(id), status);
    // 50（图 1）、30（图 2）；20 还在确认不进列表；其余按时间：8、7
    expect(list.map((f) => f.id)).toEqual([50, 30, 8, 7]);
  });

  it("「图 4–5」「图 4、6」「图 3–5、8」；英文 Fig. / Figs.", () => {
    expect(figureMarkText([1])).toBe("图 1");
    expect(figureMarkText([5, 4])).toBe("图 4–5");
    expect(figureMarkText([4, 6])).toBe("图 4、6");
    expect(figureNumbersText([3, 4, 5, 8])).toBe("3–5、8");
    i18n.setLangPref("en");
    expect(figureMarkText([1])).toBe("Fig. 1");
    expect(figureMarkText([4, 5])).toBe("Figs. 4–5");
    expect(figureMarkText([4, 6])).toBe("Figs. 4, 6");
    expect(i18n.tf("图 {n} · 截图 {time} · {app}", { n: 2, time: "17:25", app: "Claude" })).toBe("Figure 2 · Screenshot 17:25 · Claude");
  });
});

describe("动态标题去掉开头重复的时间段", () => {
  it("cleanSegTitle", () => {
    expect(cleanSegTitle("17:46:36-19:49:48，主要跟进逆向防护研究")).toBe("主要跟进逆向防护研究");
    expect(cleanSegTitle("11/12 17:46–19:49 在 Codex 跟进")).toBe("在 Codex 跟进");
    expect(cleanSegTitle("13:05 ~ 14:20：开会")).toBe("开会");
    // 不以时间段开头的原样
    expect(cleanSegTitle("在 17:46 开始写代码")).toBe("在 17:46 开始写代码");
    expect(cleanSegTitle("17:46 开始写代码")).toBe("17:46 开始写代码");
  });

  it("search_segments 的标题：去掉时间前缀、最长 120 字", () => {
    const long = "很长".repeat(80);
    const message = {
      role: "assistant",
      parts: [
        {
          type: "tool-search_segments",
          toolCallId: "s1",
          state: "output-available",
          input: {},
          output: {
            segments: [
              { segment_id: 7, start_local: "2026-11-12 17:46", end_local: "2026-11-12 19:49", summary: "17:46:36-19:49:48，主要跟进研究\n第二行" },
              { segment_id: 8, start_local: "2026-11-12 20:00", end_local: "2026-11-12 21:00", summary: long },
            ],
          },
        },
      ],
    };
    const refs = messageRefs(message);
    expect(refs.segments.map((s) => s.title)).toEqual(["主要跟进研究", `${long.slice(0, 120)}…`]);
  });
});

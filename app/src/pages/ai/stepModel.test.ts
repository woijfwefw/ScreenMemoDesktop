/**
 * S05「表格」的行模型（stepModel.ts，纯逻辑）：翻动态几页的合并去重和有没有摘要；截图文字按词 / 按截图的读数
 * （按词的读数和过程行 QueryGrid 的 row.queries 同一个口径——拿对话 4 的结构：21 次调用、2 次失败、一个 0 命中的词）；
 * 命中处（KWIC）；这一轮的动态标题；失败那一句是不是就是原话。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
vi.stubGlobal("navigator", { language: "en-US" });
vi.mock("../../platform", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (p: string) => p, Channel: class {} }));

const { buildTurnModel, stepErrorText } = await import("./toolPresenter");
const { stepContext } = await import("./toolContext");
const model = await import("./stepModel");
const { CONV4_STARTED_AT, conv4Parts } = await import("./__fixtures__/conv4Shape");

type ProcessRow = import("./toolPresenter").ProcessRow;
type Gate = import("./stepModel").Gate;

const realResolved = Intl.DateTimeFormat.prototype.resolvedOptions;
let restoreLocale: () => void = () => {};
beforeAll(() => {
  const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...realResolved.call(this), locale: "zh-CN" };
  });
  restoreLocale = () => spy.mockRestore();
});
afterAll(() => restoreLocale());

const done = (name: string, input: unknown, output: unknown, id = `${name}-${Math.random().toString(36).slice(2)}`) => ({
  type: `tool-${name}`,
  toolCallId: id,
  state: "output-available",
  input,
  output,
});
const rowsOf = (parts: any[], startedAt: number | null = null) =>
  buildTurnModel(parts, { running: false, startedAt }).items.filter((item): item is ProcessRow => item.type === "row");
const ctxsOf = (row: ProcessRow) => row.members.map((step) => stepContext(step.part, { cli: false, rulesChanged: false }));
const callsOf = (row: ProcessRow) => model.callsOf(row.members, ctxsOf(row));

const seg = (id: number, extra: Record<string, unknown> = {}) => ({
  segment_id: id,
  start_local: "2026-11-16 13:00:00",
  end_local: "2026-11-16 13:30:00",
  apps: ["Chrome"],
  ...extra,
});

describe("翻动态：几页拼起来", () => {
  it("按 id 去重（翻页重叠时留第一次）；有没有摘要、离开、摘要没发；守卫 gone 的只计数", () => {
    const page1 = done("search_segments", { start_local: "2026-11-09", end_local: "2026-11-15", limit: 2, offset: 0 }, {
      count: 2,
      total_count: 4,
      has_more: true,
      segments: [seg(1, { summary: "看网课\n线代", sample_count: 12, categories: ["学习"] }), seg(2, { summary: "离开电脑", sample_count: 1, categories: ["离开"] })],
    });
    const page2 = done("search_segments", { start_local: "2026-11-09", end_local: "2026-11-15", limit: 2, offset: 2 }, {
      count: 3,
      total_count: 4,
      has_more: false,
      skipped_segments: 1,
      segments: [seg(2, { summary: "重复的一段" }), seg(3, { summary_status: "pending", sample_count: 5, apps: [] }), seg(4, { summary_withheld: true })],
    });
    const [row] = rowsOf([page1, page2]);
    expect(row.members).toHaveLength(2);
    const calls = callsOf(row);
    const gate = (withheld: boolean, mark: string): Gate => (withheld || !mark ? "show" : mark === "离开电脑" ? "show" : mark.startsWith("看网课") ? "show" : "gone");
    const { rows, gone } = model.segmentRows(calls, gate);
    expect(rows.map((r) => r.id)).toEqual([1, 2, 3, 4]);
    expect(gone).toBe(0);
    expect(rows[0]).toMatchObject({ title: "看网课", body: "线代", samples: 12, status: "summarized", away: false, minutes: 30 });
    expect(rows[1]).toMatchObject({ title: "离开电脑", away: true });
    expect(rows[2]).toMatchObject({ status: "pending", samples: 5, appNames: [] });
    expect(rows[3]).toMatchObject({ withheld: true, status: "summarized", title: "" });
    // 守卫：不干净的一段不进行
    const strict = model.segmentRows(calls, (withheld, mark) => (withheld || !mark ? "show" : mark === "看网课" ? "show" : "gone"));
    expect(strict.rows.map((r) => r.id)).toEqual([1, 3, 4]);
    expect(strict.gone).toBe(1);
    expect(model.segmentFacts(calls)).toEqual({ given: 5, total: 4, pages: 2, skipped: 1 });
  });
});

describe("截图文字：按词和过程行的关键词表同一个口径（对话 4 的结构）", () => {
  const rows = rowsOf(conv4Parts(), CONV4_STARTED_AT);
  const ocr = rows.find((r) => r.name === "search_screenshots_ocr" && !!r.queries)!;

  it("21 次（2 次失败）合成一行；每个词的命中 / 交给 AI / 次数 = row.queries", () => {
    expect(ocr.members).toHaveLength(21);
    expect(ocr.members.filter((m) => m.status === "error")).toHaveLength(2);
    const searches = model.ocrSearches(callsOf(ocr), CONV4_STARTED_AT);
    const terms = model.ocrTermRows(searches);
    const byQ = new Map(terms.map((t) => [t.q, t]));
    expect(terms).toHaveLength(ocr.queries!.length);
    for (const q of ocr.queries!) {
      expect(byQ.get(q.q), q.q).toMatchObject({ hits: q.hits, given: q.given, calls: q.calls });
    }
    // 0 命中的词也在（「占全部记录」）
    expect(terms.some((t) => t.hits === 0)).toBe(true);
    // 每次搜索的范围都读得出来；多个范围的词有最早 / 最晚
    for (const t of terms) {
      expect(t.searches.length).toBeGreaterThan(0);
      expect(t.s0).not.toBeNull();
    }
  });

  it("按截图 = 各次结果的帧并集，带上返回过它的词（按出现先后）", () => {
    const searches = model.ocrSearches(callsOf(ocr), CONV4_STARTED_AT);
    const items = model.frameUnion(searches.map((s) => ({ frames: s.frames, q: s.q })));
    const ids = new Set(searches.flatMap((s) => s.frames.map((f) => f.id)));
    expect(items).toHaveLength(ids.size);
    for (const item of items) {
      for (const q of item.queries) expect(searches.some((s) => s.q === q && s.frames.some((f) => f.id === item.id))).toBe(true);
    }
  });
});

describe("frameUnion / 签名", () => {
  it("同一帧被两个词返回：queries 两个，文字留第一次的", () => {
    const frame = (id: number, text: string) => ({ id, timeLocal: "2026-11-16 13:05:00", app: "Chrome", text, note: "" });
    const items = model.frameUnion([
      { frames: [frame(1, "a"), frame(2, "b")], q: "本周" },
      { frames: [frame(2, "c"), frame(3, "d")], q: "上周" },
    ]);
    expect(items.map((i) => [i.id, i.queries, i.text])).toEqual([
      [1, ["本周"], "a"],
      [2, ["本周", "上周"], "b"],
      [3, ["上周"], "d"],
    ]);
    expect(items[0].at).toBe(new Date(2026, 10, 16, 13, 5).getTime());
  });

  it("翻页认同一次查询：签名去掉 offset / limit", () => {
    const [row] = rowsOf([
      done("search_screenshots_ocr", { query: "x", limit: 20, offset: 0 }, { count: 20, total_count: 30, frames: [] }),
      done("search_screenshots_ocr", { query: "x", limit: 20, offset: 20 }, { count: 10, total_count: 30, frames: [] }),
    ]);
    const searches = model.ocrSearches(callsOf(row), null);
    expect(searches).toHaveLength(1);
    expect(searches[0]).toMatchObject({ q: "x", given: 30, total: 30, calls: 2 });
  });
});

describe("命中处（KWIC）", () => {
  it("命中在中间：前文最多 16 字、后文最多 24 字；空白折成一个空格；数出现几次", () => {
    const text = "开头一些无关的字   很长很长很长很长的前文 近7天 合计 7小时49分 后面还有很多很多很多的字 近7天 再一次";
    const k = model.kwicOf(text, ["近7天"]);
    expect(k.match).toBe("近7天");
    expect(k.before.length).toBeLessThanOrEqual(16);
    expect(k.before.endsWith("的前文 ")).toBe(true);
    expect(k.after.startsWith(" 合计 7小时49分")).toBe(true);
    expect(k.after.length).toBeLessThanOrEqual(24);
    expect(k.count).toBe(2);
    expect(text.replace(/\s+/g, " ")).toContain(`${k.before}${k.match}${k.after}`);
  });

  it("命中在开头：前文是空的（不加省略号）", () => {
    expect(model.kwicOf("Usage overview today", ["usage"])).toEqual({ before: "", match: "Usage", after: " overview today", count: 1 });
  });

  it("拉丁字母不分大小写；按 queries 的顺序找第一个出现的词", () => {
    const k = model.kwicOf("Weekly REPORT for Claude", ["missing", "report"]);
    expect(k).toMatchObject({ match: "REPORT", before: "Weekly ", count: 1 });
  });

  it("都找不到：退回摘录前 40 字，count 0", () => {
    const excerpt = "x".repeat(60);
    expect(model.kwicOf("完全无关", ["近7天"], excerpt)).toEqual({ before: "", match: "", after: "x".repeat(40), count: 0 });
  });

  it("excerptHas：摘录里有没有这个词", () => {
    expect(model.excerptHas("使用 概况 页", "概况")).toBe(true);
    expect(model.excerptHas("Overview", "overview")).toBe(true);
    expect(model.excerptHas("别的", "概况")).toBe(false);
    expect(model.excerptHas("别的", undefined)).toBe(false);
  });
});

describe("这一轮的动态标题（所属动态）", () => {
  it("search_segments 和 get_segment_result 的标题 / 起止；摘要没发的不取标题；先出现的为准、没标题的后来补上", () => {
    const parts = [
      done("search_segments", {}, { count: 2, exclusion_key: "k", segments: [seg(1, { summary: "看网课\n正文" }), seg(2, { summary_withheld: true })], exclusion_check: { 1: [7] } }),
      done("get_segment_result", { segment_id: 2 }, { segment_id: 2, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:30:00", output_text: "补上的标题\n正文" }),
      done("get_segment_result", { segment_id: 3 }, { segment_id: 3, summary_withheld: true, start_local: "2026-11-16 14:00:00", end_local: "2026-11-16 14:10:00" }),
    ];
    const titles = model.turnSegTitles(parts as any);
    expect(titles.get(1)).toEqual({
      title: "看网课",
      check: { key: "k", ids: [7] },
      start: new Date(2026, 10, 16, 13, 0).getTime(),
      end: new Date(2026, 10, 16, 13, 30).getTime(),
    });
    expect(titles.get(2)?.title).toBe("补上的标题");
    expect(titles.get(3)).toMatchObject({ title: "", check: null, start: new Date(2026, 10, 16, 14, 0).getTime() });
  });

  it("失败的、还在跑的调用不算", () => {
    const failed = { type: "tool-search_segments", toolCallId: "f", state: "output-error", input: {}, errorText: "boom" };
    const running = { type: "tool-get_segment_result", toolCallId: "r", state: "input-available", input: { segment_id: 9 } };
    expect(model.turnSegTitles([failed, running] as any).size).toBe(0);
  });
});

describe("按画面内容找：每条描述 × 它的截图", () => {
  it("frame_ids 每张一行；老结果没有 frame_ids 时一条一行；同一段同一张不重复", () => {
    const [row] = rowsOf([
      done("search_ai_image_meta", { query: "海报" }, {
        count: 2,
        matches: [
          { segment_id: 3, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:05:00", apps: ["Chrome"], description: "海报", frame_ids: [7, 8] },
          { segment_id: 4, description: "老结果" },
        ],
      }),
    ]);
    const items = model.metaItems(callsOf(row));
    expect(items.map((i) => [i.desc.segmentId, i.frameId])).toEqual([
      [3, 7],
      [3, 8],
      [4, null],
    ]);
    expect(items[0].start).toBe(new Date(2026, 10, 16, 13, 0).getTime());
  });
});

describe("按画面内容找：行 key", () => {
  it("同一段两条描述共用边上那张截图：两条都列；同一次查询的两页重叠只列一次；换个说法再搜拿到的同一条照列", () => {
    const m = (desc: string, ids: number[], start = "13:00") => ({
      segment_id: 3,
      start_local: `2026-11-16 ${start}:00`,
      end_local: "2026-11-16 13:05:00",
      apps: ["Chrome"],
      description: desc,
      frame_ids: ids,
    });
    // 整轮的几次调用（换个说法再搜在过程列表里另起一行，这里直接给 metaItems 三次调用）
    const rows = rowsOf([
      done("search_ai_image_meta", { query: "海报", offset: 0 }, { count: 2, matches: [m("第一条", [7, 8]), m("第二条", [8, 9], "13:02")] }),
      done("search_ai_image_meta", { query: "海报", offset: 2 }, { count: 1, matches: [m("第二条", [8, 9], "13:02")] }),
      done("search_ai_image_meta", { query: "poster" }, { count: 1, matches: [m("第一条", [7, 8])] }),
    ]);
    const items = model.metaItems(rows.flatMap((row) => callsOf(row)));
    expect(items.map((i) => [i.desc.text, i.frameId])).toEqual([
      ["第一条", 7],
      ["第一条", 8],
      ["第二条", 8],
      ["第二条", 9],
      ["第一条", 7],
      ["第一条", 8],
    ]);
    expect(new Set(items.map((i) => i.key)).size).toBe(items.length);
  });
});

describe("应用用时 / 应用名", () => {
  it("appIdOfName：显示名对上候选 id；本身就是 id 也认；对不上 null", () => {
    const appName = (id: string | null) => ({ "chrome.exe": "Google Chrome", "code.exe": "VS Code" })[id ?? ""] ?? id ?? "";
    expect(model.appIdOfName("Google Chrome", ["code.exe", "chrome.exe"], appName)).toBe("chrome.exe");
    expect(model.appIdOfName("code.exe", ["code.exe"], appName)).toBe("code.exe");
    expect(model.appIdOfName("Figma", ["code.exe"], appName)).toBeNull();
    expect(model.appIdOfName("", ["code.exe"], appName)).toBeNull();
    // 不分大小写：AI 写「QQ」，应用清单没名字时显示名是「qq」
    expect(model.appIdOfName("QQ", ["qq.exe"], (id) => (id ?? "").replace(/\.exe$/, ""))).toBe("qq.exe");
    expect(model.appIdOfName("Electron", ["electron.exe"], () => "")).toBe("electron.exe");
  });

  it("pctText：Intl 百分比；>0 且 <1% 写 <1%；没有分母空", () => {
    expect(model.pctText(152.9, 746.5, "zh-CN")).toBe("20%");
    expect(model.pctText(1, 746.5, "en-US")).toBe("<1%");
    expect(model.pctText(0, 746.5, "en-US")).toBe("0%");
    expect(model.pctText(1, 0, "en-US")).toBe("");
  });

  it("应用用时的合计：表底合计就是结果里的 total_minutes / screenshots（不自己加）", () => {
    const ctx = stepContext(
      done("get_app_usage", {}, {
        start_local: "2026-11-16 00:00",
        end_local: "2026-11-17 00:00",
        screenshots: 10,
        summarized_segments: 2,
        total_minutes: 12.5,
        apps: [
          { app: "A", app_id: "a", minutes: 10, screenshots: 6, segments: 1 },
          { app: "B", app_id: "b", minutes: 2.5, screenshots: 3, segments: 1 },
        ],
        other_screenshots: 1,
      }) as any,
      { cli: false, rulesChanged: false },
    );
    expect(ctx?.kind === "text" && ctx.usage).toMatchObject({ totalMinutes: 12.5, screenshots: 10, other: 1 });
    const usage = ctx?.kind === "text" ? ctx.usage! : null;
    expect(usage!.apps.reduce((s, a) => s + (a.minutes ?? 0), 0)).toBe(usage!.totalMinutes);
    expect(usage!.apps.reduce((s, a) => s + a.screenshots, 0) + usage!.other).toBe(usage!.screenshots);
  });
});

describe("失败", () => {
  const failed = (msg: string, id: string) => ({ type: "tool-search_segments", toolCallId: id, state: "output-error", input: { query: "x" }, errorText: msg });

  it("没恢复的失败：每次一行；原话和步骤行那句人话一样时 sameRaw", () => {
    const raw = "暂时无法确认这些截图是否来自排除的网站";
    const [row] = rowsOf([failed(raw, "a")]);
    expect(row.status).toBe("error");
    const same = model.failRows(row.members, row.error, stepErrorText);
    expect(same.rows).toHaveLength(1);
    expect(same.rows[0]).toMatchObject({ n: 1, rawError: raw, input: { query: "x" } });
    expect(same.sameRaw).toBe(row.error === raw);
    // 参数没通过校验：步骤行写人话「参数不对，没有执行」，原话是校验器的英文 → 不一样，给「显示原话」
    const invalid = "Invalid input for search_segments: limit: Too big";
    const [row2] = rowsOf([failed(invalid, "b")]);
    const diff = model.failRows(row2.members, row2.error, stepErrorText);
    expect(diff.rows[0].error).toBe(stepErrorText(invalid));
    expect(diff.sameRaw).toBe(false);
    // 一行里几次失败（手拼成员）：按次编号
    const two = model.failRows([...row2.members, { ...row2.members[0], key: "k2" }], row2.error, stepErrorText);
    expect(two.rows.map((r) => r.n)).toEqual([1, 2]);
  });

  it("重试过的那几次：原话 + 是不是参数没通过校验", () => {
    const [row] = rowsOf([
      failed("Invalid input for search_segments: limit: Too big", "a"),
      done("search_segments", { query: "x" }, { count: 0, segments: [] }, "ok"),
    ]);
    expect(row.retry).toEqual({ count: 1, invalid: true });
    expect(model.retryAttempts(row.members)).toEqual([{ key: row.members[0].key, n: 1, rawError: "Invalid input for search_segments: limit: Too big", invalid: true }]);
  });
});

describe("dayGroup", () => {
  it("同一天同一组；读不出时间各自一组", () => {
    const a = new Date(2026, 10, 16, 9).getTime();
    const b = new Date(2026, 10, 16, 23).getTime();
    expect(model.dayGroup(a, "x")).toBe(model.dayGroup(b, "y"));
    expect(model.dayGroup(null, "x")).not.toBe(model.dayGroup(null, "y"));
  });
});


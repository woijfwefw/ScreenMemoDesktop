/**
 * timelineFence.ts（D03 fix2 §2.2）：```timeline-v1 块的认出、解析、校验、夹取。全部用本地时间构造，和机器时区无关。
 * - firstTimelineBlock：闭合 / 没闭合 / 空块 / 两个块取第一个 / 列表项里缩进的块 / ~~~ 围栏 / 大小写 / 别的代码块里的不算；
 *   复核 F1 / F6：漏写闭合行 + 跟进块、列表标记行上的围栏、引用块、缩进 4 格、流式中的半截闭合行——和 AnswerMarkdown 标成
 *   data-nth 0 的节点逐个对照（同样的内容、同样的「没闭合」）；
 * - parseTimelineRange：日期 + 时刻、只写日期的 end = 次日 0 点、不写 end = now、坏 JSON、缺 start、end ≤ start、start ≥ now、
 *   > 62 天夹成最后 62 天、几分钟的窗口照常（不设最短跨度）；复核 F2：end 先截到这一轮那一天结束再夹（未来的日子不占名额）；
 * - resolveStripWindow：块优先、{} 用查询窗口、都没有 null、查询窗口 > 62 天也夹、结束也截到这一轮那一天；clampStripWindow 取整后
 *   不超过数据层的 62 天；
 * - blockKey 对缩进不敏感。
 */
import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
const { TIMELINE_LANG, blockKey, capAtTurnDay, clampStripWindow, firstTimelineBlock, parseTimelineRange, resolveStripWindow } = await import("./timelineFence");
const { MAX_WINDOW_MS } = await import("./timeAxis");
const { coverageRequestOf } = await import("./timeCoverage");

const F = "```";
const at = (m: number, d: number, h = 0, min = 0) => new Date(2026, m - 1, d, h, min).getTime();
const NOW = at(11, 17, 16, 24);
const DAY = 86_400_000;

describe("firstTimelineBlock", () => {
  it("闭合的块：body = 围栏里的原文，closed = true；没有块 → null", () => {
    expect(TIMELINE_LANG).toBe("timeline-v1");
    expect(firstTimelineBlock(`前文。\n\n${F}timeline-v1\n{"start":"2026-11-09"}\n${F}\n\n后文。`)).toEqual({ body: '{"start":"2026-11-09"}', closed: true });
    expect(firstTimelineBlock("没有块。")).toBeNull();
    expect(firstTimelineBlock("正文里提到 timeline-v1 这个词，但不是围栏。")).toBeNull();
    expect(firstTimelineBlock("")).toBeNull();
  });

  it("没闭合（流式到一半）：body 是开头之后的全部文字，closed = false；只有开头一行 → body 为空", () => {
    expect(firstTimelineBlock(`前文。\n\n${F}timeline-v1\n{"start":"2026-11`)).toEqual({ body: '{"start":"2026-11', closed: false });
    expect(firstTimelineBlock(`前文。\n\n${F}timeline-v1`)).toEqual({ body: "", closed: false });
    expect(firstTimelineBlock(`前文。\n\n${F}timeline-v1\n`)).toEqual({ body: "", closed: false });
  });

  it("空块、两个块取第一个、~~~ 围栏、大小写、闭合行比开头长、CRLF", () => {
    expect(firstTimelineBlock(`${F}timeline-v1\n${F}`)).toEqual({ body: "", closed: true });
    expect(firstTimelineBlock(`${F}timeline-v1\n{"start":"a"}\n${F}\n\n${F}timeline-v1\n{"start":"b"}\n${F}`)?.body).toBe('{"start":"a"}');
    expect(firstTimelineBlock(`~~~timeline-v1\n{}\n~~~`)).toEqual({ body: "{}", closed: true });
    // ~~~ 开头的块不会被 ``` 关上
    expect(firstTimelineBlock(`~~~timeline-v1\n{}\n${F}\nx`)).toEqual({ body: `{}\n${F}\nx`, closed: false });
    expect(firstTimelineBlock(`${F} Timeline-V1\n{}\n${F}`)).toEqual({ body: "{}", closed: true });
    expect(firstTimelineBlock(`${F}timeline-v1\n{}\n${F}${"`"}`)).toEqual({ body: "{}", closed: true });
    expect(firstTimelineBlock(`${F}timeline-v1\r\n{}\r\n${F}\r\n`)).toEqual({ body: "{}", closed: true });
    // 语言只认整词：timeline-v10 不是
    expect(firstTimelineBlock(`${F}timeline-v10\n{}\n${F}`)).toBeNull();
  });

  it("列表项里缩进的块；别的代码块里写的 ```timeline-v1 是代码内容，不算", () => {
    expect(firstTimelineBlock(`- 一项\n\n  ${F}timeline-v1\n  {"start":"2026-11-09"}\n  ${F}\n`)).toEqual({ body: '{"start":"2026-11-09"}', closed: true });
    const example = `示例：\n\n${F}markdown\n${F}timeline-v1\n{}\n${F}\n\n之后。`;
    expect(firstTimelineBlock(example)).toBeNull();
    expect(firstTimelineBlock(`${example}\n\n${F}timeline-v1\n{"start":"2026-11-09"}\n${F}`)?.body).toBe('{"start":"2026-11-09"}');
  });

  it("和渲染走同一套解析（F1 / F6）：漏写闭合行后面跟着跟进块、列表标记行上的围栏、引用块、缩进 4 格", () => {
    // 漏写闭合行、后面是 followups-v1：跟进块先去掉（和 AnswerMarkdown 一样），块里只有 JSON，范围照样解析
    const unclosed = firstTimelineBlock(`结论。\n\n${F}timeline-v1\n{"start":"2026-11-09","end":"2026-11-15"}\n\n${F}followups-v1\n["a?"]\n${F}`);
    expect(unclosed).toEqual({ body: '{"start":"2026-11-09","end":"2026-11-15"}', closed: false });
    expect(parseTimelineRange(unclosed!.body, NOW)).toEqual({ start: at(11, 9), end: at(11, 16) });
    // 列表标记那一行上的围栏：认得出（它是第一个），也不把它的闭合行当成新围栏、吞掉后面的块
    expect(firstTimelineBlock(`- ${F}timeline-v1\n  {}\n  ${F}\n\n${F}timeline-v1\n{"start":"2026-11-09"}\n${F}`)).toEqual({ body: "{}", closed: true });
    expect(firstTimelineBlock(`- ${F}timeline-v1\n  {"start":"2026-11-09"}\n  ${F}`)).toEqual({ body: '{"start":"2026-11-09"}', closed: true });
    // 引用块里的：认得出，闭合行前面的「> 」不影响「闭合了」
    expect(firstTimelineBlock(`> ${F}timeline-v1\n> {"start":"2026-11-09"}\n> ${F}`)).toEqual({ body: '{"start":"2026-11-09"}', closed: true });
    // 缩进 4 格：Markdown 里是缩进代码块（没有语言），不是时间带
    expect(firstTimelineBlock(`结论。\n\n    ${F}timeline-v1\n    {"start":"2026-11-09"}\n    ${F}`)).toBeNull();
    // 流式中（running）：和渲染时一样去掉结尾写到一半的围栏——闭合行刚写出来时还算没闭合
    expect(firstTimelineBlock(`${F}timeline-v1\n{}\n${F}`, true)).toEqual({ body: "{}", closed: false });
    expect(firstTimelineBlock(`${F}timeline-v1\n{}\n${F}\n\n后`, true)).toEqual({ body: "{}", closed: true });
    expect(firstTimelineBlock(`结论。\n\n${F}timeline-v1`, true)).toBeNull();
  });

  it("认出来的块就是 AnswerMarkdown 标成 data-nth 0 的那个节点（同样的内容、同样的「没闭合」）", async () => {
    const { unified } = await import("unified");
    const remarkParse = (await import("remark-parse")).default;
    const { answerPlugins, prepareAnswerText } = await import("./AnswerMarkdown");
    const rendered = (text: string, running: boolean) => {
      const display = prepareAnswerText(text, running);
      const processor = unified().use(remarkParse).use(answerPlugins(true, running).remarkPlugins as any);
      const tree: any = processor.runSync(processor.parse(display), display);
      let hit: { body: string; closed: boolean } | null = null;
      const visit = (node: any) => {
        const props = node.data?.hProperties;
        if (!hit && node.type === "code" && props?.dataNth === "0") hit = { body: String(node.value ?? ""), closed: props.dataOpen !== "true" };
        node.children?.forEach(visit);
      };
      visit(tree);
      return hit;
    };
    for (const text of [
      `前文。\n\n${F}timeline-v1\n{"start":"2026-11-09"}\n${F}\n\n后文。`,
      `结论。\n\n${F}timeline-v1\n{"start":"2026-11-09","end":"2026-11-15"}\n\n${F}followups-v1\n["a?"]\n${F}`,
      `- ${F}timeline-v1\n  {}\n  ${F}\n\n${F}timeline-v1\n{"start":"2026-11-09"}\n${F}`,
      `> 引用\n> ${F}timeline-v1\n> {"start":"2026-11-09"}\n> ${F}\n\n${F}timeline-v1\n{"start":"2026-11-10"}\n${F}`,
      `结论。\n\n    ${F}timeline-v1\n    {}\n    ${F}`,
      `| a | b |\n|---|---|\n| 1 | 2 |\n\n${F}timeline-v1\n{}\n${F}`,
      `$$\n${F}timeline-v1\n{}\n${F}\n$$\n\n${F}timeline-v1\n{"start":"2026-11-11"}\n${F}`,
      `${F}timeline-v1\n{"start":"2026-11-09"}`,
    ]) {
      for (const running of [false, true]) expect(firstTimelineBlock(text, running), `${running} ${text}`).toEqual(rendered(text, running));
    }
  });
});

describe("parseTimelineRange", () => {
  it("日期 + 时刻（本地时间）；只写日期的 end = 那天结束（次日 0 点）；ISO 也认", () => {
    expect(parseTimelineRange('{"start":"2026-11-09 08:30","end":"2026-11-15 23:59"}', NOW)).toEqual({ start: at(11, 9, 8, 30), end: at(11, 15, 23, 59) });
    expect(parseTimelineRange('{"start":"2026-11-09","end":"2026-11-15"}', NOW)).toEqual({ start: at(11, 9), end: at(11, 16) });
    expect(parseTimelineRange('{"start":"2026-11-14T16:00","end":"2026-11-14T18:00","extra":1}', NOW)).toEqual({ start: at(11, 14, 16), end: at(11, 14, 18) });
  });

  it("不写 end（或写空）= 这一轮开始的时刻；那时 now 也不知道 → null", () => {
    expect(parseTimelineRange('{"start":"2026-11-16"}', NOW)).toEqual({ start: at(11, 16), end: NOW });
    expect(parseTimelineRange('{"start":"2026-11-16","end":""}', NOW)).toEqual({ start: at(11, 16), end: NOW });
    expect(parseTimelineRange('{"start":"2026-11-16"}', null)).toBeNull();
  });

  it("坏 JSON、不是对象、缺 start / 读不懂、end 读不懂、end ≤ start、整段在这一轮之后 → null（交给查询窗口兜底）", () => {
    for (const body of ["", "   ", "{", "[]", '"2026-11-09"', "{}", '{"end":"2026-11-15"}', '{"start":"上周一"}', '{"start":"2026-11-09","end":"下周"}', '{"start":"2026-11-09","end":3}']) {
      expect(parseTimelineRange(body, NOW), body).toBeNull();
    }
    expect(parseTimelineRange('{"start":"2026-11-15 10:00","end":"2026-11-15 09:00"}', NOW)).toBeNull();
    expect(parseTimelineRange('{"start":"2026-11-18","end":"2026-11-20"}', NOW)).toBeNull();
  });

  it("不设最短跨度：几分钟的窗口照常；超过 62 天夹成最后 62 天", () => {
    expect(parseTimelineRange('{"start":"2026-11-14 16:00","end":"2026-11-14 16:05"}', NOW)).toEqual({ start: at(11, 14, 16), end: at(11, 14, 16, 5) });
    const long = parseTimelineRange('{"start":"2026-06-01","end":"2026-11-15"}', NOW)!;
    expect(long.end).toBe(at(11, 16));
    expect(long.end - long.start).toBe(MAX_WINDOW_MS);
  });

  it("end 在这一轮之后（「本季度」「今年」写到 12/31）：先截到这一轮那一天结束，再夹 62 天——名额不花在还没发生的日子上（F2）", () => {
    // 10/01–12/31：截到 11/18 0 点后只有 48 天，整段都画（不是只剩 10/31 起的 18 天）
    expect(parseTimelineRange('{"start":"2026-10-01","end":"2026-12-31"}', NOW)).toEqual({ start: at(10, 1), end: at(11, 18) });
    expect(parseTimelineRange('{"start":"2026-10-01","end":"2028-06-30"}', NOW)).toEqual({ start: at(10, 1), end: at(11, 18) });
    // 一整年：最后 62 天，结束在这一轮那一天结束（不是 12/31 往前数的 62 天）
    const year = parseTimelineRange('{"start":"2026-01-01","end":"2026-12-31"}', NOW)!;
    expect(year.end).toBe(at(11, 18));
    expect(year.end - year.start).toBeLessThanOrEqual(MAX_WINDOW_MS);
    expect(year.end - year.start).toBeGreaterThan(MAX_WINDOW_MS - 3600_000);
    // 今天：画到今天结束（和 timeAxis 的 displayWindow 同一个口径）
    expect(parseTimelineRange('{"start":"2026-11-17","end":"2026-11-17"}', NOW)).toEqual({ start: at(11, 17), end: at(11, 18) });
    // 整段在这一轮开始之后 → null（交给查询窗口兜底）；不知道 now 时不截
    expect(parseTimelineRange('{"start":"2026-11-17 18:00","end":"2026-11-20"}', NOW)).toBeNull();
    expect(parseTimelineRange('{"start":"2026-12-01","end":"2026-12-31"}', NOW)).toBeNull();
    expect(parseTimelineRange('{"start":"2026-11-09","end":"2026-11-25"}', null)).toEqual({ start: at(11, 9), end: at(11, 26) });
  });
});

describe("resolveStripWindow / clampStripWindow", () => {
  const query = { start: at(11, 9), end: NOW };

  it("块的范围优先；没有（{} / 写错）用查询窗口；都没有 → null", () => {
    const block = { start: at(11, 14), end: at(11, 15) };
    expect(resolveStripWindow(block, query)).toEqual(block);
    expect(resolveStripWindow(null, query)).toEqual(query);
    expect(resolveStripWindow(null, null)).toBeNull();
  });

  it("查询窗口超过 62 天也夹成最后 62 天；空的 / 倒过来的 → null", () => {
    const wide = resolveStripWindow(null, { start: at(1, 1), end: at(11, 16) })!;
    expect(wide.end).toBe(at(11, 16));
    expect(wide.end - wide.start).toBe(MAX_WINDOW_MS);
    expect(clampStripWindow({ start: 5, end: 5 })).toBeNull();
    expect(clampStripWindow({ start: 9, end: 5 })).toBeNull();
    expect(clampStripWindow({ start: NaN, end: 5 })).toBeNull();
    expect(clampStripWindow(null)).toBeNull();
  });

  it("查询窗口的结束也截到这一轮那一天结束（工具的 end_local 常写到周末 / 月底）；截完是空的 → null（F2）", () => {
    expect(resolveStripWindow(null, { start: at(10, 1), end: at(12, 31) }, NOW)).toEqual({ start: at(10, 1), end: at(11, 18) });
    expect(resolveStripWindow(null, { start: at(11, 16), end: at(11, 22) }, NOW)).toEqual({ start: at(11, 16), end: at(11, 18) });
    expect(resolveStripWindow(null, { start: at(11, 19), end: at(11, 25) }, NOW)).toBeNull();
    // 块的范围已经截过；不知道 now 时原样
    expect(resolveStripWindow({ start: at(11, 14), end: at(11, 15) }, query, NOW)).toEqual({ start: at(11, 14), end: at(11, 15) });
    expect(capAtTurnDay({ start: at(11, 9), end: at(12, 31) }, null)).toEqual({ start: at(11, 9), end: at(12, 31) });
    expect(capAtTurnDay(null, NOW)).toBeNull();
  });

  it("覆盖请求按桶取整后也不超过数据层的 62 天上限（结束不在桶边界上时把起点往后挪）", () => {
    for (const range of [
      { start: at(9, 1), end: NOW + 7 * 60_000 + 13_000 },
      { start: NOW - MAX_WINDOW_MS + 1000, end: NOW + 1234 },
      { start: at(9, 15, 9, 7), end: at(11, 16, 0, 3) },
    ]) {
      const window = clampStripWindow(range)!;
      expect(window.end).toBe(range.end);
      expect(window.end - window.start).toBeLessThanOrEqual(MAX_WINDOW_MS);
      // 只在取整后真的超了时才挪（挪动不超过一个桶）；没超的原样
      if (range.end - range.start > MAX_WINDOW_MS - 3600_000) expect(window.end - window.start).toBeGreaterThan(MAX_WINDOW_MS - 3600_000);
      else expect(window).toEqual(range);
      const request = coverageRequestOf(window);
      expect(request.end - request.start).toBeLessThanOrEqual(MAX_WINDOW_MS);
    }
    // 短窗口不动
    expect(clampStripWindow({ start: at(11, 14, 16, 1), end: at(11, 14, 16, 4) })).toEqual({ start: at(11, 14, 16, 1), end: at(11, 14, 16, 4) });
    expect(DAY).toBe(86_400_000);
  });
});

describe("blockKey", () => {
  it("去掉全部空白：Markdown 给代码块的缩进 / 换行和正文里抠出来的不同也对得上", () => {
    expect(blockKey('  {"start": "2026-11-09",\n   "end":"2026-11-15"}\n')).toBe(blockKey('{"start":"2026-11-09","end":"2026-11-15"}'));
    expect(blockKey("")).toBe("");
  });
});

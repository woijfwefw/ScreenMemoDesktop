/**
 * render.tsx（规格 §14.3 render.tsx 行、§15 #22）：chart-v1 的 app-share 类型、流式骨架用的类型识别、时长格式。
 */
import { describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
const { Chart, ChartSkeleton, deltaLabel, deltaText, formatDuration, parseChart, sniffChartType } = await import("./render");
const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");

describe("parseChart：app-share（应用使用时长）", () => {
  it("应用按时长从多到少；分钟 / 秒 / 毫秒都认；时段按本地时间解析；other 合计", () => {
    const spec = parseChart(
      JSON.stringify({
        type: "app-share",
        title: "应用使用时长",
        range: "昨天 13:00–17:00",
        start: "2026-11-15 13:00",
        end: "2026-11-15 17:00",
        apps: [
          { name: "Figma", app_id: "com.figma", minutes: 55 },
          { name: "Coursera", appId: "com.coursera", ms: 75 * 60_000 },
          { app: "微信", seconds: 720 },
          { name: "坏数据" },
        ],
        other: { count: 3, minutes: 8 },
      }),
    );
    expect(spec?.type).toBe("app-share");
    if (spec?.type !== "app-share") return;
    expect(spec.apps.map((a) => [a.name, a.appId, a.ms])).toEqual([
      ["Coursera", "com.coursera", 75 * 60_000],
      ["Figma", "com.figma", 55 * 60_000],
      ["微信", undefined, 720_000],
    ]);
    expect(spec.start).toBe(new Date(2026, 10, 15, 13, 0).getTime());
    expect(spec.end).toBe(new Date(2026, 10, 15, 17, 0).getTime());
    expect(spec.other).toEqual({ count: 3, ms: 8 * 60_000 });
    expect(spec.range).toBe("昨天 13:00–17:00");
  });

  it("没有可用的应用行、JSON 不完整：null（流式中显示骨架，闭合后退回代码块）", () => {
    expect(parseChart(JSON.stringify({ type: "app-share", apps: [{ name: "x" }] }))).toBeNull();
    expect(parseChart('{"type":"app-share","apps":[{"name":"Fig')).toBeNull();
    expect(parseChart(JSON.stringify({ type: "radar", series: [{ data: [1] }] }))).toBeNull();
  });

  it("系列图照旧", () => {
    const spec = parseChart(JSON.stringify({ type: "bar", x: ["a", "b"], series: [{ name: "s", data: [1, "2", "x"] }] }));
    expect(spec).toMatchObject({ type: "bar", series: [{ name: "s", data: [1, 2] }] });
  });
});

describe("sniffChartType：流式输出到一半先认出类型（骨架同尺寸）", () => {
  it("认得出就给类型，认不出给 null", () => {
    expect(sniffChartType('{"type": "app-share", "apps": [{"na')).toBe("app-share");
    expect(sniffChartType('{"type":"line","ser')).toBe("line");
    expect(sniffChartType('{"titl')).toBeNull();
    expect(sniffChartType('{"type":"radar"}')).toBeNull();
  });
});

describe("formatDuration：按界面语言", () => {
  it("小时 + 分 / 只有小时 / 只有分钟 / 不到一分钟", () => {
    expect(formatDuration(75 * 60_000)).toBe("1 小时 15 分");
    expect(formatDuration(2 * 3_600_000)).toBe("2 小时");
    expect(formatDuration(55 * 60_000)).toBe("55 分钟");
    expect(formatDuration(20_000)).toBe("20 秒");
  });
});

describe("app-share：两段时间对比（prev_* + compare_range）", () => {
  const compareSpec = {
    type: "app-share",
    title: "本周各应用用时",
    range: "11/16–11/17",
    compare_range: "上周同期 11/09–11/10",
    apps: [
      { name: "Claude", app_id: "com.claude", minutes: 124, prev_minutes: 60 },
      { name: "Chrome", minutes: 40, prev_ms: 75 * 60_000 },
      { name: "微信", minutes: 30, prev_seconds: 30 * 60 + 20 },
      { name: "Telegram", prev_hours: 0.5 },
      { name: "新应用", minutes: 12, prev_minutes: 0 },
    ],
    other: { count: 2, minutes: 8, prev_minutes: 5 },
  };

  it("认得 prev_minutes / prev_ms / prev_seconds / prev_hours 和 compare_range；只在上一段出现的应用本段算 0", () => {
    const spec = parseChart(JSON.stringify(compareSpec));
    expect(spec?.type).toBe("app-share");
    if (spec?.type !== "app-share") return;
    expect(spec.compareRange).toBe("上周同期 11/09–11/10");
    expect(spec.apps.map((a) => [a.name, a.ms / 60_000, a.prevMs != null ? Math.round(a.prevMs / 1000) : null])).toEqual([
      ["Claude", 124, 3600],
      ["Chrome", 40, 4500],
      ["微信", 30, 1820],
      ["新应用", 12, 0],
      ["Telegram", 0, 1800],
    ]);
    expect(spec.other).toEqual({ count: 2, ms: 8 * 60_000, prevMs: 5 * 60_000 });
  });

  it("增减写法：+ / −（U+2212）/ 新增 / 持平；读屏说「比 … 多 / 少」", () => {
    expect(deltaText(124 * 60_000, 60 * 60_000).text).toBe("+1 小时 4 分");
    expect(deltaText(40 * 60_000, 75 * 60_000).text).toBe("−35 分钟");
    expect(deltaText(12 * 60_000, 0).text).toBe("新增");
    expect(deltaText(30 * 60_000, 30 * 60_000 + 20_000).text).toBe("持平");
    expect(deltaLabel(deltaText(124 * 60_000, 60 * 60_000), "上周")).toBe("比 上周 多 1 小时 4 分");
    expect(deltaLabel(deltaText(40 * 60_000, 75 * 60_000), "上周")).toBe("比 上周 少 35 分钟");
    expect(deltaLabel(deltaText(1, 1), "上周")).toBe("和 上周 持平");
  });

  it("渲染：对比图有细条、增减列、卡底说明；没有 prev 的旧 JSON 画出来和以前一样", () => {
    const html = renderToStaticMarkup(createElement(Chart, { spec: parseChart(JSON.stringify(compareSpec))! }));
    expect(html).toContain("aim-share is-compare");
    expect(html.match(/aim-share-bar is-prev/g)?.length).toBe(5);
    expect(html).toContain("+1 小时 4 分");
    expect(html).toContain("新增");
    expect(html).toContain("细条 = 上周同期 11/09–11/10");
    expect(html).toContain("上周同期 11/09–11/10：");
    expect(html).not.toMatch(/var\(--(success|danger|error|red|green)/);

    const plain = { type: "app-share", range: "昨天", apps: [{ name: "Figma", minutes: 55 }], other: { count: 3, minutes: 8 } };
    const old = renderToStaticMarkup(createElement(Chart, { spec: parseChart(JSON.stringify(plain))! }));
    expect(old).not.toContain("is-compare");
    expect(old).not.toContain("is-prev");
    expect(old).not.toContain("aim-share-d");
    expect(old).not.toContain("细条");
  });
});

describe("stats：几个关键总数", () => {
  it("解析：值是字符串（数字也接受），只留前 4 项；一项都没有返回 null", () => {
    const spec = parseChart(
      JSON.stringify({
        type: "stats",
        items: [
          { label: "本周合计", value: "6 小时 5 分", delta: "+1 小时 15 分", note: "比上周同期" },
          { label: "应用数", value: 12 },
          { label: "坏的" },
          { label: "c", value: "3" },
          { label: "d", value: "4" },
          { label: "e", value: "5" },
        ],
      }),
    );
    expect(spec?.type).toBe("stats");
    if (spec?.type !== "stats") return;
    expect(spec.items).toEqual([
      { label: "本周合计", value: "6 小时 5 分", delta: "+1 小时 15 分", note: "比上周同期" },
      { label: "应用数", value: "12" },
      { label: "c", value: "3" },
      { label: "d", value: "4" },
    ]);
    expect(parseChart(JSON.stringify({ type: "stats", items: [] }))).toBeNull();
    expect(parseChart(JSON.stringify({ type: "stats", items: [{ label: "x" }] }))).toBeNull();
  });

  it("sniffChartType 认得 stats；渲染成数字块，骨架是 3 个灰块", () => {
    expect(sniffChartType('{"type":"stats","items":[{"lab')).toBe("stats");
    const html = renderToStaticMarkup(createElement(Chart, { spec: parseChart(JSON.stringify({ type: "stats", items: [{ label: "本周合计", value: "6 小时", delta: "+1 小时", note: "比上周" }] }))! }));
    expect(html).toContain('class="aim-stats"');
    expect(html).toContain('class="aim-stat-v">6 小时<');
    expect(html).toContain('class="aim-stat-n">比上周<');
    const skel = renderToStaticMarkup(createElement(ChartSkeleton, { type: "stats" }));
    expect(skel.match(/aim-skel-stat/g)?.length).toBe(3);
  });
});

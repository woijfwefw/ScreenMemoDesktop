/**
 * 存储刻度卡片的渲染冒烟测试（react-dom/server，node 环境）：开发库里碰不到的状态 —— 记录不满 14 天的 14 格、
 * 行内删除确认、上次维护的几种写法 —— 在这里渲染一遍；另外检查卡片里每句中文在英文下都有译文。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
store.set("sm_lang", "zh");

const { createElement: h } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { setLangPref } = await import("../../i18n");
const { RulerChart } = await import("./RulerChart");
const { RulerMaintenance, currentSentence, lastRunSentence } = await import("./RulerMaintenance");
const { buildCols } = await import("./rulerModel");
const { addDays } = await import("./model");
type MaintenanceState = import("./useMaintenance").MaintenanceState;
type MaintenanceSettings = import("./useMaintenance").MaintenanceSettings;
type StorageDay = import("./model").StorageDay;

const TODAY = "2026-11-19";
const SETTINGS: MaintenanceSettings = {
  compressAfterDays: 30,
  compressTargetKb: 240,
  expireAfterDays: 180,
  keepStarred: true,
  autoMaintenance: true,
  lastRunAt: null,
  lastRun: null,
};

function state(patch: Partial<MaintenanceState> = {}): MaintenanceState {
  return {
    settings: SETTINGS,
    preview: { compressCount: 1897, compressBytes: 556 * 1024 * 1024, expireCount: 36783, expireBytes: 4.58 * 1024 ** 3, expireBrowserCount: 120, expireStarredKept: 30 },
    previewError: "",
    previous: null,
    update: () => {},
    revert: () => {},
    confirming: false,
    running: false,
    result: null,
    error: "",
    run: () => {},
    cancel: () => {},
    nothingEnabled: false,
    ...patch,
  };
}

describe("记录不满 14 天", () => {
  it("横轴 14 格，今天以后是虚线占位，写明满 14 天后显示完整的刻度", () => {
    const days: StorageDay[] = [4, 2, 1, 0].map((ago) => ({
      day: addDays(TODAY, -ago),
      count: 100,
      bytes: 100 * 300 * 1024,
      compressedCount: 0,
      compressedBytes: 0,
      starredCount: 0,
      starredBytes: 0,
    }));
    const frames = { count: 400, bytes: 400 * 300 * 1024, compressedCount: 0, compressedBytes: 0, starredCount: 0, starredBytes: 0, first: null, last: null, today: 100 };
    const cols = buildCols({ days, frames, today: TODAY, policy: SETTINGS, rawPerFrame: 300 * 1024, range: "all", recordedDays: 5 });
    expect(cols).toHaveLength(14);
    const html = renderToStaticMarkup(
      h(RulerChart, {
        cols,
        daily: cols,
        weekly: false,
        mode: "bytes",
        geom: { w: 1000, dpr: 1 },
        range: "all",
        today: TODAY,
        firstDay: days[0].day,
        previewing: false,
        settings: SETTINGS,
        preview: null,
        previewError: "",
        savings: null,
        compressedPerFrame: 200 * 1024,
        appsByDay: new Map(),
        appWindowStart: addDays(TODAY, -89),
        palette: { color: () => null, colored: [] },
        icons: {},
        appName: (id: string | null) => id ?? "",
        onOpenDay: () => {},
      }),
    );
    expect(html).toContain("记录满 14 天后显示完整的刻度和估算");
    expect((html.match(/sg-ruler-k-ph/g) ?? []).length).toBe(9);
    // 压缩线、过期线都比最早的记录还早
    expect(html).toContain("压缩线在最早的记录之前");
    expect(html).toContain("过期线在最早的记录之前");
    expect(html).toContain("原图 · 5 天");
    expect(html).not.toContain("title=");
  });
});

describe("维护区", () => {
  it("开着过期点了立即维护：行内确认，日期从第一天到过期线，帧数 / 网页记录来自预览", () => {
    const html = renderToStaticMarkup(
      h(RulerMaintenance, {
        maintenance: state({ confirming: true, previous: { ...SETTINGS, expireAfterDays: 0 } }),
        today: TODAY,
        now: new Date(2026, 10, 19, 12, 0).getTime(),
        firstDay: "2026-04-20",
        compressedPerFrame: 129 * 1024,
        onEngage: () => {},
      }),
    );
    expect(html).toContain("将永久删除 2026/4/20–2026/5/23 的 36,783 帧截图和它们的文字记录，以及这段时间的 120 条网页记录，腾出 4.58 GB。");
    expect(html).toContain("收藏的 30 帧保留。删除后无法恢复。");
    expect(html).toContain("删除 36,783 帧并维护");
    expect(html).toContain('data-variant="danger"');
    expect(html).toContain("撤销更改");
    expect(html).toContain("下次维护：压缩 1,897 帧（556.0 MB → ≈ 239.0 MB） · 删除 36,783 帧和 120 条网页记录（4.58 GB） · 收藏的 30 帧保留");
  });

  it("没开压缩时目标体积是禁用的；什么都没开时立即维护不可点", () => {
    const off = { ...SETTINGS, compressAfterDays: 0, expireAfterDays: 0 };
    const html = renderToStaticMarkup(
      h(RulerMaintenance, {
        maintenance: state({ settings: off, nothingEnabled: true, preview: { compressCount: 0, compressBytes: 0, expireCount: 0, expireBytes: 0, expireBrowserCount: 0, expireStarredKept: 0 } }),
        today: TODAY,
        now: new Date(2026, 10, 19, 12, 0).getTime(),
        firstDay: "2026-04-20",
        compressedPerFrame: 0,
        onEngage: () => {},
      }),
    );
    expect(html).toMatch(/<input[^>]*disabled/);
    expect(html).toMatch(/<button[^>]*disabled[^>]*class="btn ui-btn sg-ruler-run"|<button[^>]*class="btn ui-btn sg-ruler-run"[^>]*disabled/);
    expect(html).toContain("没有需要处理的记录");
    expect(html).toContain("还没维护过");
  });

  it("「当前」一句话", () => {
    expect(currentSentence({ ...SETTINGS, expireAfterDays: 0 })).toBe(
      "当前：30 天前的截图压缩到约 240 KB（文字照样能搜到），记录永不过期；收藏的截图不压缩也不删除。",
    );
    expect(currentSentence({ ...SETTINGS, compressAfterDays: 0, expireAfterDays: 365, keepStarred: false })).toBe(
      "当前：截图不压缩，1 年前的记录会被删除；收藏的截图也照常压缩和删除。",
    );
  });

  it("上次维护：真实结果、失败项、只有时间", () => {
    const at = new Date(2026, 10, 18, 18, 26).getTime();
    const now = new Date(2026, 10, 19, 9, 0).getTime();
    const run = { compressedCount: 1356, deletedCount: 20, bytesFreed: 283 * 1024 * 1024, failedCount: 2, finishedAt: at, browserEventsDeleted: 0 };
    expect(lastRunSentence(run, at, now)).toBe("上次维护 昨天 18:26 · 压缩了 1,356 帧、删除了 20 帧，腾出 283.0 MB；2 项未处理");
    expect(lastRunSentence(null, at, now)).toBe("上次维护 昨天 18:26");
    expect(lastRunSentence({ ...run, compressedCount: 0, deletedCount: 0, failedCount: 0 }, at, now)).toBe("上次维护 昨天 18:26 · 没有需要处理的记录");
    expect(lastRunSentence(null, new Date(2026, 10, 16, 9, 5).getTime(), now)).toBe("上次维护 11/16");
  });

  it("预览算失败：写清楚，不一直「正在计算…」", () => {
    const html = renderToStaticMarkup(
      h(RulerMaintenance, {
        maintenance: state({ preview: null, previewError: "boom" }),
        today: TODAY,
        now: Date.now(),
        firstDay: "2026-04-20",
        compressedPerFrame: 0,
        onEngage: () => {},
      }),
    );
    expect(html).toContain("没法计算这次维护会处理什么");
    expect(html).not.toContain("正在计算…");
  });
});

describe("英文", () => {
  it("刻度线标签、「当前」一句话不用 CORE 的缩写，收藏写 favorite", async () => {
    setLangPref("en");
    const { ageTf } = await import("./RulerChart");
    expect(ageTf(30, ["压缩 · {n} 天前", "压缩 · 1 年前", "压缩 · {n} 年前"])).toBe("Compress · older than 30 days");
    expect(ageTf(365, ["过期 · {n} 天前", "过期 · 1 年前", "过期 · {n} 年前"])).toBe("Expire · older than 1 year");
    expect(ageTf(730, ["过期 · {n} 天前", "过期 · 1 年前", "过期 · {n} 年前"])).toBe("Expire · older than 2 years");
    expect(currentSentence({ ...SETTINGS, expireAfterDays: 365 })).toBe(
      "Now: screenshots older than 30 days are compressed to about 240 KB (text stays searchable), records older than 1 year are deleted; favorite screenshots are never compressed or deleted.",
    );
    setLangPref("zh");
  });

  it("卡片里每句中文都有译文", async () => {
    const keys = new Set<string>();
    for (const file of ["./RulerCard.tsx", "./RulerChart.tsx", "./RulerMaintenance.tsx"]) {
      const src = readFileSync(new URL(file, import.meta.url), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")
        .replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
      for (const m of src.matchAll(/"([^"\\\n]*[一-鿿][^"\\\n]*)"/g)) keys.add(m[1]);
    }
    expect(keys.size).toBeGreaterThan(40);
    setLangPref("en");
    const { t, currentLang } = await import("../../i18n");
    expect(currentLang()).toBe("en");
    const missing = [...keys].filter((k) => t(k) === k);
    expect(missing).toEqual([]);
    setLangPref("zh");
  });
});

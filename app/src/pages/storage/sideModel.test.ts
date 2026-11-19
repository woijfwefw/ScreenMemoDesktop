import { afterEach, describe, expect, it, vi } from "vitest";
import type { StorageOverview } from "./model";
import {
  firstWeekday,
  hourTotals,
  moveCell,
  peakSlot,
  platformInfo,
  punchGrid,
  punchKey,
  punchShades,
  quantileThresholds,
  shadeOf,
  shadeRanges,
  splitPath,
  weekLocale,
  weekOrder,
  weekdayNames,
} from "./sideModel";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("weekLocale", () => {
  it("uses the system locale when it is the same language as the UI", () => {
    expect(weekLocale("en", "en-GB")).toBe("en-GB");
    expect(weekLocale("zh", "zh-TW")).toBe("zh-TW");
    expect(weekLocale("zh", "zh_CN")).toBe("zh-CN");
  });
  it("falls back to the UI language's default region otherwise", () => {
    expect(weekLocale("zh", "en-US")).toBe("zh-CN");
    expect(weekLocale("en", "zh-CN")).toBe("en-US");
    expect(weekLocale("en", "")).toBe("en-US");
    expect(weekLocale("zh", undefined)).toBe("zh-CN");
  });
});

describe("firstWeekday", () => {
  it("reads getWeekInfo().firstDay (1–7, 7 = Sunday) and maps it to 0 = Sunday", () => {
    vi.stubGlobal(
      "Intl",
      {
        ...Intl,
        Locale: class {
          constructor(readonly tag: string) {}
          getWeekInfo() {
            return { firstDay: this.tag === "en-US" ? 7 : this.tag === "ar-EG" ? 6 : 1 };
          }
        },
      },
    );
    expect(firstWeekday("en-US", "en")).toBe(0);
    expect(firstWeekday("en-GB", "en")).toBe(1);
    expect(firstWeekday("ar-EG", "en")).toBe(6);
  });

  it("supports the older weekInfo property", () => {
    vi.stubGlobal("Intl", {
      ...Intl,
      Locale: class {
        weekInfo = { firstDay: 7 };
      },
    });
    expect(firstWeekday("zh-TW", "zh")).toBe(0);
  });

  it("falls back to Monday for zh and Sunday for en when week info is missing", () => {
    vi.stubGlobal("Intl", { ...Intl, Locale: class {} });
    expect(firstWeekday("zh-CN", "zh")).toBe(1);
    expect(firstWeekday("en-US", "en")).toBe(0);
  });

  it("falls back when the locale throws or returns nonsense", () => {
    vi.stubGlobal("Intl", {
      ...Intl,
      Locale: class {
        constructor() {
          throw new RangeError("bad tag");
        }
      },
    });
    expect(firstWeekday("??", "zh")).toBe(1);
    vi.stubGlobal("Intl", { ...Intl, Locale: class { getWeekInfo() { return { firstDay: 0 }; } } });
    expect(firstWeekday("x", "en")).toBe(0);
  });
});

describe("weekOrder / weekdayNames", () => {
  it("rotates from the first day", () => {
    expect(weekOrder(1)).toEqual([1, 2, 3, 4, 5, 6, 0]);
    expect(weekOrder(0)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(weekOrder(6)).toEqual([6, 0, 1, 2, 3, 4, 5]);
    expect(weekOrder(-1)).toEqual([6, 0, 1, 2, 3, 4, 5]);
  });
  it("names index 0 Sunday", () => {
    const en = weekdayNames("en-US");
    expect(en).toHaveLength(7);
    expect(en[0]).toBe("Sun");
    expect(en[1]).toBe("Mon");
    expect(weekdayNames("zh-CN")[2]).toBe("周二");
  });
});

describe("punchGrid", () => {
  it("fills a 7 × 24 grid and ignores out-of-range rows", () => {
    const g = punchGrid([
      { weekday: 2, hour: 10, count: 5, bytes: 500 },
      { weekday: 2, hour: 10, count: 1, bytes: 100 },
      { weekday: 7, hour: 1, count: 9, bytes: 9 },
      { weekday: 0, hour: 24, count: 9, bytes: 9 },
    ]);
    expect(g).toHaveLength(7);
    expect(g.every((r) => r.length === 24)).toBe(true);
    expect(g[2][10]).toEqual({ weekday: 2, hour: 10, count: 6, bytes: 600 });
    expect(g.flat().reduce((s, c) => s + c.count, 0)).toBe(6);
  });
});

describe("quantile shading", () => {
  it("splits non-zero values into 5 bins by nearest-rank quantiles", () => {
    const vals = [0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const th = quantileThresholds(vals);
    expect(th).toEqual([2, 4, 6, 8]);
    expect(vals.map((v) => shadeOf(v, th))).toEqual([0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5]);
  });

  it("returns no thresholds without data", () => {
    expect(quantileThresholds([0, 0])).toEqual([]);
    expect(shadeOf(0, [])).toBe(0);
  });

  it("keeps the outlier in the top bin when most values tie", () => {
    const th = quantileThresholds([1, 1, 1, 1, 10]);
    expect(shadeOf(1, th)).toBe(1);
    expect(shadeOf(10, th)).toBe(5);
  });

  it("puts every cell in the middle bin when all non-zero values are equal", () => {
    const g = punchGrid([
      { weekday: 1, hour: 9, count: 4, bytes: 1 },
      { weekday: 3, hour: 9, count: 4, bytes: 1 },
    ]);
    const s = punchShades(g);
    expect(s[1][9]).toBe(3);
    expect(s[3][9]).toBe(3);
    expect(s[0][0]).toBe(0);
  });

  it("reports the frame range of each bin for the legend", () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ weekday: 1, hour: i, count: i + 1, bytes: 0 }));
    const g = punchGrid(rows);
    const s = punchShades(g);
    expect(shadeRanges(g, s)).toEqual([
      [1, 2],
      [3, 4],
      [5, 6],
      [7, 8],
      [9, 10],
    ]);
    expect(shadeRanges(punchGrid([]), punchShades(punchGrid([])))).toEqual([null, null, null, null, null]);
  });
});

describe("peakSlot", () => {
  it("finds the busiest cell, breaking ties by bytes then week order", () => {
    const g = punchGrid([
      { weekday: 0, hour: 20, count: 50, bytes: 10 },
      { weekday: 2, hour: 10, count: 50, bytes: 10 },
      { weekday: 4, hour: 11, count: 40, bytes: 999 },
    ]);
    // 周一开始：周二先于周日
    expect(peakSlot(g, 1)).toMatchObject({ weekday: 2, hour: 10 });
    // 周日开始：周日先
    expect(peakSlot(g, 0)).toMatchObject({ weekday: 0, hour: 20 });
    const g2 = punchGrid([
      { weekday: 0, hour: 20, count: 50, bytes: 10 },
      { weekday: 2, hour: 10, count: 50, bytes: 11 },
    ]);
    expect(peakSlot(g2, 0)).toMatchObject({ weekday: 2, hour: 10 });
  });
  it("is null without frames", () => {
    expect(peakSlot(punchGrid([]))).toBeNull();
  });
});

describe("hourTotals", () => {
  it("sums each hour across the week", () => {
    const t = hourTotals(
      punchGrid([
        { weekday: 1, hour: 9, count: 3, bytes: 30 },
        { weekday: 5, hour: 9, count: 2, bytes: 20 },
        { weekday: 5, hour: 23, count: 1, bytes: 1 },
      ]),
    );
    expect(t).toHaveLength(24);
    expect(t[9]).toEqual({ count: 5, bytes: 50 });
    expect(t[23]).toEqual({ count: 1, bytes: 1 });
    expect(t[0]).toEqual({ count: 0, bytes: 0 });
  });
});

describe("moveCell", () => {
  it("moves by hour and wraps across days", () => {
    expect(moveCell({ row: 1, hour: 5 }, "ArrowLeft")).toEqual({ row: 1, hour: 4 });
    expect(moveCell({ row: 1, hour: 0 }, "ArrowLeft")).toEqual({ row: 0, hour: 23 });
    expect(moveCell({ row: 0, hour: 0 }, "ArrowLeft")).toEqual({ row: 0, hour: 0 });
    expect(moveCell({ row: 1, hour: 23 }, "ArrowRight")).toEqual({ row: 2, hour: 0 });
    expect(moveCell({ row: 6, hour: 23 }, "ArrowRight")).toEqual({ row: 6, hour: 23 });
  });
  it("moves by day and jumps with Home / End", () => {
    expect(moveCell({ row: 0, hour: 5 }, "ArrowUp")).toEqual({ row: 0, hour: 5 });
    expect(moveCell({ row: 6, hour: 5 }, "ArrowDown")).toEqual({ row: 6, hour: 5 });
    expect(moveCell({ row: 3, hour: 5 }, "Home")).toEqual({ row: 3, hour: 0 });
    expect(moveCell({ row: 3, hour: 5 }, "End")).toEqual({ row: 3, hour: 23 });
    expect(moveCell({ row: 3, hour: 5 }, "Home", true)).toEqual({ row: 0, hour: 0 });
    expect(moveCell({ row: 3, hour: 5 }, "End", true)).toEqual({ row: 6, hour: 23 });
    expect(moveCell({ row: 3, hour: 5 }, "Enter")).toBeNull();
  });
});

describe("punchKey", () => {
  const start = { row: 1, hour: 10 };
  it("first arrow press only shows the tip at the start cell", () => {
    expect(punchKey({ cursor: null, kbd: false, tip: false }, start, "ArrowRight")).toEqual({ cursor: start, kbd: true });
    expect(punchKey({ cursor: null, kbd: false, tip: false }, start, "Tab")).toBeNull();
    expect(punchKey({ cursor: null, kbd: false, tip: false }, start, "a")).toBeNull();
  });
  it("moves once the tip is open, and from a kept cursor after Escape", () => {
    expect(punchKey({ cursor: start, kbd: true, tip: true }, start, "ArrowDown")).toEqual({ cursor: { row: 2, hour: 10 }, kbd: true });
    expect(punchKey({ cursor: { row: 3, hour: 4 }, kbd: false, tip: false }, start, "End")).toEqual({ cursor: { row: 3, hour: 23 }, kbd: true });
    expect(punchKey({ cursor: start, kbd: true, tip: true }, start, "End", true)).toEqual({ cursor: { row: 6, hour: 23 }, kbd: true });
  });
  it("Escape closes a keyboard or hover tip and keeps the cursor; with nothing open it is not handled", () => {
    expect(punchKey({ cursor: start, kbd: true, tip: true }, start, "Escape")).toEqual({ cursor: start, kbd: false });
    expect(punchKey({ cursor: null, kbd: false, tip: true }, start, "Escape")).toEqual({ cursor: null, kbd: false });
    expect(punchKey({ cursor: start, kbd: false, tip: false }, start, "Escape")).toBeNull();
  });
});

describe("splitPath", () => {
  it("keeps the last segment whole", () => {
    expect(splitPath("C:\\Users\\Alex\\AppData\\Roaming\\ScreenMemoDesktop")).toEqual({
      head: "C:\\Users\\Alex\\AppData\\Roaming",
      tail: "\\ScreenMemoDesktop",
    });
    expect(splitPath("/home/alex/.local/share/screenmemo/")).toEqual({ head: "/home/alex/.local/share", tail: "/screenmemo/" });
  });
  it("handles paths without a usable separator", () => {
    expect(splitPath("data")).toEqual({ head: "", tail: "data" });
    expect(splitPath("/data")).toEqual({ head: "", tail: "/data" });
    expect(splitPath("")).toEqual({ head: "", tail: "" });
  });
});

describe("platformInfo", () => {
  it("maps platforms to labels and icon kinds", () => {
    expect(platformInfo("windows")).toEqual({ label: "Windows", kind: "desktop" });
    expect(platformInfo("macos")).toEqual({ label: "macOS", kind: "desktop" });
    expect(platformInfo("android")).toEqual({ label: "Android", kind: "phone" });
    expect(platformInfo("ios").kind).toBe("phone");
    expect(platformInfo("haiku")).toEqual({ label: "haiku", kind: "desktop" });
  });
});

/* ---------------- 组件静态渲染（冒烟）：中英文、加载中、各行的显示条件 ---------------- */

// i18n.ts 载入时读 localStorage（node 里没有）：不用 vi.stubGlobal，免得 afterEach 撤掉以后 setLangPref 写不进去
const store = new Map<string, string>([["sm_lang", "zh"]]);
(globalThis as { localStorage?: unknown }).localStorage ??= {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
};

describe("Punchcard / DevicesCard render", async () => {
  const { createElement: h } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const i18n = await import("../../i18n");
  const { Punchcard } = await import("./Punchcard");
  const { DevicesCard } = await import("./DevicesCard");

  afterEach(() => {
    i18n.setLangPref("zh");
    vi.useRealTimers();
  });
  /** 任何汉字（英文界面里不该出现） */
  const HAN = /\p{Script=Han}/u;

  // 2026-11-19 是周四
  const now = new Date(2026, 10, 19, 23, 30).getTime();
  const overview = {
    generatedAt: now,
    frames: { count: 0, bytes: 0, compressedCount: 0, compressedBytes: 0, starredCount: 0, starredBytes: 0, first: null, last: null, today: 0 },
    days: [],
    apps: [],
    appDays: [],
    hours: [
      { weekday: 2, hour: 10, count: 900, bytes: 9 << 20 },
      { weekday: 2, hour: 11, count: 400, bytes: 4 << 20 },
      { weekday: 4, hour: 23, count: 10, bytes: 1 << 20 },
      { weekday: 0, hour: 3, count: 1, bytes: 1024 },
    ],
  } as StorageOverview;

  it("draws 7 × 24 cells, the peak in the subtitle and one coral now-cell", () => {
    i18n.setLangPref("zh");
    const html = renderToStaticMarkup(h(Punchcard, { overview, now }));
    expect(html.match(/class="sg-pc-cell /g)).toHaveLength(168);
    expect(html.match(/ now[" ]/g)).toHaveLength(1);
    expect(html).toContain("最集中：周二 10–11 时");
    expect(html).toContain("一周里的记录时段");
    expect(html.match(/class="sg-pc-cell q0/g)).toHaveLength(164);
    // 第一行是周一（zh-CN）
    expect(html.indexOf("周一")).toBeLessThan(html.indexOf("周日"));
  });

  it("shows a skeleton while the overview is loading", () => {
    const html = renderToStaticMarkup(h(Punchcard, { overview: null, now }));
    expect(html.match(/sg-pc-cell sk/g)).toHaveLength(168);
    expect(html).not.toContain("最集中");
    expect(html).toContain('tabindex="-1"');
  });

  it("speaks English with the locale's weekday names", () => {
    i18n.setLangPref("en");
    const html = renderToStaticMarkup(h(Punchcard, { overview, now }));
    expect(html).toContain("Recording times in a week");
    expect(html).toMatch(/Busiest: Tue 10:00–11:00/);
    expect(html).not.toMatch(HAN);
  });

  const base = {
    now,
    devices: [
      { id: "a", name: "ALEX-DESKTOP", platform: "windows", count: 1200 },
      { id: "b", name: "Pixel", platform: "android", count: 34 },
    ],
    frames: 1234,
    bytes: 3 * 2 ** 30,
    web: { count: 4000, earliest: new Date(2026, 4, 23).getTime(), latest: now },
    dataDir: String.raw`C:\Users\Alex\AppData\Roaming\ScreenMemoDesktop`,
    onOpenDataDir: () => {},
  };

  it("lists devices, the total, web records and the middle-truncated path", async () => {
    i18n.setLangPref("zh");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const html = renderToStaticMarkup(h(DevicesCard, { ...base, onOpenBrowserSettings: () => {} }));
    expect(html).toContain("1,200 帧");
    expect(html).toContain("1,234 帧");
    expect(html).toContain("3.00 GB");
    // 网页记录：名字 + 起始日期（今年写 M/D），条数单独靠右，在【管理】前面
    expect(html).toContain('<span class="sg-side-name">网页记录</span><span class="sg-side-meta">5/23 起</span>');
    expect(html).toMatch(/<span class="sg-side-v">4,000 条<\/span><button[^>]*>管理</);
    const old = renderToStaticMarkup(h(DevicesCard, { ...base, web: { ...base.web, earliest: new Date(2025, 4, 23).getTime() } }));
    expect(old).toContain("2025/5/23 起");
    // 标题 id 来自 useId：同一棵树里放两张卡，id 不重复，各自指向自己的标题
    const { Fragment } = await import("react");
    const two = renderToStaticMarkup(h(Fragment, null, h(DevicesCard, base), h(DevicesCard, base)));
    const ids = [...two.matchAll(/aria-labelledby="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(two).toContain(`id="${id}"`);
    expect(html).toContain("管理");
    expect(html).toContain(String.raw`<span class="sg-side-path-head">C:\Users\Alex\AppData\Roaming</span>`);
    expect(html).toContain(String.raw`<span class="sg-side-path-tail">\ScreenMemoDesktop</span>`);
    expect(html).toContain("Android");
  });

  it("hides the web row without records and 管理 without a handler; skeleton while totals load", () => {
    const html = renderToStaticMarkup(h(DevicesCard, { ...base, web: { count: 0, earliest: null, latest: null } }));
    expect(html).not.toContain("网页记录");
    const html2 = renderToStaticMarkup(h(DevicesCard, base));
    expect(html2).not.toContain("管理");
    const html3 = renderToStaticMarkup(h(DevicesCard, { ...base, frames: 0, bytes: 0 }));
    expect(html3).toContain("sg-side-skel");
    expect(html3).not.toContain("0 KB");
  });

  it("speaks English", () => {
    i18n.setLangPref("en");
    const html = renderToStaticMarkup(h(DevicesCard, { ...base, onOpenBrowserSettings: () => {} }));
    expect(html).toContain("Devices and location");
    expect(html).toContain("All screenshots");
    expect(html).toContain(">Browsing records<");
    expect(html).toContain(">4,000<");
    expect(html).toContain("Data location");
    expect(html).not.toMatch(HAN);
  });
});

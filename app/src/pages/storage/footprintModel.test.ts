import { afterEach, describe, expect, it, vi } from "vitest";

// 卡片的静态渲染要用 i18n（模块加载时读 localStorage）：先垫一个
const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
import {
  backupSummary,
  barPercent,
  fmtTenths,
  footprintRows,
  freeable,
  freeableActions,
  largestRemainder,
  listKey,
  pinOrder,
  shotRows,
  sortBackups,
} from "./footprintModel";
import { footprintParts, footprintTotal, type StorageFootprint } from "./model";

const MB = 1 << 20;
const GB = 1 << 30;

const fp = (patch: Partial<StorageFootprint> = {}): StorageFootprint => ({
  database: 2 * GB,
  databaseWal: 6 * MB,
  thumbnails: 420 * MB,
  backups: 612 * MB,
  models: 30 * MB,
  appCache: 421 * MB,
  other: 459,
  ...patch,
});

const frames = (patch: Partial<{ count: number; bytes: number; compressedCount: number; compressedBytes: number }> = {}) => ({
  count: 243_716,
  bytes: 37 * GB,
  compressedCount: 202_563,
  compressedBytes: 25 * GB,
  ...patch,
});

describe("largestRemainder", () => {
  it("sums to exactly 1000 tenths", () => {
    const parts = [24.97, 12.22, 2.21, 0.612, 0.42, 0.42, 0.03, 0.006, 0.0000004];
    const out = largestRemainder(parts);
    expect(out.reduce((s, v) => s + v, 0)).toBe(1000);
    expect(out.every((v) => Number.isInteger(v) && v >= 0)).toBe(true);
  });

  it("gives the leftover to the largest remainders, ties to the earlier item", () => {
    // 三等分：333.33… 各取 333，剩 1 个单位给第一个
    expect(largestRemainder([1, 1, 1])).toEqual([334, 333, 333]);
    expect(largestRemainder([1, 1, 1], 100)).toEqual([34, 33, 33]);
    // 0.666 → 1、0.333 → 0（按余数大小，不按次序）
    expect(largestRemainder([1, 2], 1)).toEqual([0, 1]);
  });

  it("is exact when shares already land on tenths", () => {
    expect(largestRemainder([50, 25, 25])).toEqual([500, 250, 250]);
  });

  it("never gives a unit to a zero, negative or non-finite value", () => {
    const out = largestRemainder([0, 1, Number.NaN, -5, 1]);
    expect(out).toEqual([0, 500, 0, 0, 500]);
  });

  it("returns zeros when everything is zero", () => {
    expect(largestRemainder([0, 0])).toEqual([0, 0]);
    expect(largestRemainder([])).toEqual([]);
  });
});

describe("fmtTenths", () => {
  it("formats tenths with one decimal everywhere", () => {
    expect(fmtTenths(61, 610)).toBe("61.0%");
    expect(fmtTenths(54, 54)).toBe("5.4%");
    expect(fmtTenths(1, 1000)).toBe("100.0%");
  });

  it("writes <0.1% only for a non-empty row that got no tenth", () => {
    expect(fmtTenths(9, 0)).toBe("<0.1%");
    // 真实占比不到 0.1%，但最大余数法分到了 1 个千分位：照实写 0.1%，整列才加得到 100.0%
    expect(fmtTenths(9, 1)).toBe("0.1%");
  });

  it("writes — for empty rows", () => {
    expect(fmtTenths(0, 0)).toBe("—");
    expect(fmtTenths(-1, 3)).toBe("—");
  });
});

/** 一列看得见的占比加起来（「<0.1%」「—」算 0），按千分位算免得浮点误差 */
const visibleSum = (shown: readonly string[]) =>
  shown.reduce((s, x) => s + (/^\d+\.\d%$/.test(x) ? Math.round(parseFloat(x) * 10) : 0), 0) / 10;

describe("listKey", () => {
  it("moves with arrows, clamps at the ends and starts from the right end", () => {
    expect(listKey("ArrowDown", null, 5)).toBe(0);
    expect(listKey("ArrowRight", 1, 5)).toBe(2);
    expect(listKey("ArrowDown", 4, 5)).toBe(4);
    expect(listKey("ArrowUp", null, 5)).toBe(4);
    expect(listKey("ArrowLeft", 0, 5)).toBe(0);
    expect(listKey("ArrowUp", 9, 5)).toBe(4); // 行变少了：夹回最后一行
    expect(listKey("Home", 3, 5)).toBe(0);
    expect(listKey("End", 0, 5)).toBe(4);
  });

  it("dismisses on Escape and ignores other keys", () => {
    expect(listKey("Escape", 2, 5)).toBe("dismiss");
    expect(listKey("Escape", null, 0)).toBe("dismiss");
    expect(listKey("Enter", 2, 5)).toBeNull();
    expect(listKey("Tab", 2, 5)).toBeNull();
    expect(listKey("ArrowDown", null, 0)).toBeNull();
  });
});

describe("pinOrder", () => {
  it("keeps the order recorded when a clear started, even after the row shrank to 0", () => {
    const before = footprintRows(frames(), fp());
    const order = before.map((r) => r.key);
    const after = footprintRows(frames(), fp({ thumbnails: 0 }));
    expect(after.map((r) => r.key)).not.toEqual(order); // 按大小排，缩略图缓存会跳到底
    expect(pinOrder(after, order).map((r) => r.key)).toEqual(order);
    expect(pinOrder(after, order).find((r) => r.key === "thumbnails")?.bytes).toBe(0);
  });

  it("puts a row that appeared later next to its group sibling", () => {
    const order = footprintRows(frames({ compressedCount: 0, compressedBytes: 0 }), fp()).map((r) => r.key);
    const keys = pinOrder(footprintRows(frames(), fp()), order).map((r) => r.key);
    expect(keys.indexOf("compressed")).toBe(keys.indexOf("raw") + 1);
    expect(keys.filter((k) => k !== "compressed")).toEqual(order);
  });
});

describe("shotRows / footprintRows", () => {
  it("splits screenshots into raw and compressed, larger first", () => {
    const rows = shotRows(frames());
    expect(rows.map((r) => r.key)).toEqual(["compressed", "raw"]);
    expect(rows.find((r) => r.key === "raw")).toMatchObject({ bytes: 12 * GB, count: 41_153 });
    expect(rows.find((r) => r.key === "compressed")).toMatchObject({ bytes: 25 * GB, count: 202_563 });
  });

  it("drops the compressed row when nothing was compressed", () => {
    expect(shotRows(frames({ compressedCount: 0, compressedBytes: 0 })).map((r) => r.key)).toEqual(["raw"]);
    expect(shotRows(null)).toEqual([]);
  });

  it("keeps the two screenshot rows next to each other even when a directory item sits between their sizes", () => {
    // 原图 1 GB、已压缩 10 GB、数据库 5 GB：按单行排会把数据库夹在中间
    const rows = footprintRows(frames({ bytes: 11 * GB, compressedBytes: 10 * GB }), fp({ database: 5 * GB }));
    const keys = rows.map((r) => r.key);
    expect(keys.slice(0, 3)).toEqual(["compressed", "raw", "database"]);
  });

  it("sorts directory items by size and keeps a fixed order for ties", () => {
    const keys = footprintRows(frames(), fp({ thumbnails: 0, appCache: 0, backups: 0 })).map((r) => r.key);
    expect(keys).toEqual(["compressed", "raw", "database", "models", "databaseWal", "other", "thumbnails", "backups", "appCache"]);
  });

  it("sums exactly to the page total (footprintTotal of footprintParts)", () => {
    const f = frames();
    const d = fp();
    const rows = footprintRows(f, d);
    const sum = rows.reduce((s, r) => s + r.bytes, 0);
    expect(sum).toBe(footprintTotal(footprintParts(f.bytes, d)));
  });

  it("has only screenshot rows while the directory scan is pending", () => {
    expect(footprintRows(frames(), null).map((r) => r.group)).toEqual(["shots", "shots"]);
    expect(footprintRows(null, null)).toEqual([]);
  });

  it("the visible percentages of all rows add up to exactly 100.0%", () => {
    const rows = footprintRows(frames(), fp());
    const tenths = largestRemainder(rows.map((r) => r.bytes));
    expect(tenths.reduce((s, v) => s + v, 0)).toBe(1000);
    const shown = rows.map((r, i) => fmtTenths(r.bytes, tenths[i]));
    expect(shown).toContain("<0.1%"); // other = 459 字节
    expect(visibleSum(shown)).toBe(100);
  });

  it("still adds up when the leftover tenth lands on a row under 0.1%", () => {
    // 三个 0.06% 的小项：最大余数法把剩下的千分位给了它们，写「<0.1%」就会只加到 99.x%
    const bytes = [99_820, 60, 60, 60];
    const tenths = largestRemainder(bytes);
    const shown = bytes.map((b, i) => fmtTenths(b, tenths[i]));
    expect(tenths.slice(1).some((v) => v > 0)).toBe(true);
    expect(visibleSum(shown)).toBe(100);
    expect(shown.filter((x) => x === "<0.1%").length).toBe(tenths.filter((v) => v === 0).length);
  });
});

describe("barPercent", () => {
  it("is linear from 0 and clamped", () => {
    expect(barPercent(25, 100)).toBe(25);
    expect(barPercent(0, 100)).toBe(0);
    expect(barPercent(5, 0)).toBe(0);
    expect(barPercent(200, 100)).toBe(100);
  });
});

describe("freeable / freeableActions", () => {
  it("adds thumbnails, app cache and backups", () => {
    expect(freeable(fp())).toBe((420 + 612 + 421) * MB);
    expect(freeable(null)).toBe(0);
  });

  it("names only the non-empty actions, merging both caches", () => {
    expect(freeableActions(fp())).toEqual(["caches", "backups"]);
    expect(freeableActions(fp({ appCache: 0 }))).toEqual(["thumbnails", "backups"]);
    expect(freeableActions(fp({ thumbnails: 0, backups: 0 }))).toEqual(["appCache"]);
    expect(freeableActions(fp({ thumbnails: 0, appCache: 0, backups: 0 }))).toEqual([]);
    expect(freeableActions(null)).toEqual([]);
  });
});

describe("backups", () => {
  const files = [
    { name: "screenmemo.db.before-schema18.bak", bytes: 5 * MB, modifiedAt: 2000 },
    { name: "screenmemo.db.before-schema17.bak", bytes: 3 * MB, modifiedAt: 1000 },
  ];

  it("summarises count, bytes and the earliest date", () => {
    expect(backupSummary(files)).toEqual({ count: 2, bytes: 8 * MB, earliest: 1000 });
    expect(backupSummary([])).toEqual({ count: 0, bytes: 0, earliest: null });
  });

  it("lists the oldest first", () => {
    expect(sortBackups(files).map((f) => f.modifiedAt)).toEqual([1000, 2000]);
  });
});

/* ---------------- 卡片静态渲染（骨架 / 行 / 页脚 / 英文） ---------------- */

describe("FootprintCard (static render)", async () => {
  const { createElement: h } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const i18n = await import("../../i18n");
  const { FootprintCard } = await import("./FootprintCard");
  afterEach(() => i18n.setLangPref("zh"));

  const overview = {
    generatedAt: Date.now(),
    frames: { ...frames(), starredCount: 0, starredBytes: 0, first: null, last: null, today: 0 },
    days: [],
    apps: [],
    appDays: [],
    hours: [],
  };
  const files = [
    { name: "screenmemo.db.before-schema17.bak", bytes: 3 * MB, modifiedAt: new Date(2025, 0, 2).getTime() },
    { name: "screenmemo.db.before-schema18.bak", bytes: 5 * MB, modifiedAt: new Date(2025, 5, 2).getTime() },
  ];
  const footprint = { dataDir: "C:/data", disk: null, footprint: fp(), scannedAt: 0, backupFiles: files };
  const total = footprintTotal(footprintParts(overview.frames.bytes, footprint.footprint));
  const render = (props: Record<string, unknown>) =>
    renderToStaticMarkup(h(FootprintCard, { overview, footprint, total, onChanged: () => {}, ...props } as never));

  it("renders one row per item, the actions and the freeable footer", () => {
    const html = render({});
    expect(html.match(/class="sg-fp-row/g)?.length).toBe(9);
    expect(html).toContain("截图 · 原图");
    expect(html).toContain("截图 · 已压缩");
    expect(html).toContain("2 个，最早 2025/1/2");
    expect(html.match(/>清空</g)?.length).toBe(2);
    expect(html).toContain("删除…");
    expect(html).not.toContain("全部清理");
    expect(html).toContain("可以马上腾出 <b>1.42 GB</b>：清空缩略图缓存和应用缓存、删除旧数据库备份。");
    expect(html).toContain('tabindex="0"');
    // 行内动作和设备卡的「管理 / 打开」同一个样子
    expect(html.match(/data-variant="secondary" data-size="sm"/g)?.length).toBe(3);
    expect(html).not.toContain('data-variant="ghost"');
  });

  it("links the title with a generated id, unique per card", () => {
    const one = render({});
    const id = one.match(/aria-labelledby="([^"]+)"/)?.[1];
    expect(id).toBeTruthy();
    expect(one).toContain(`<h2 class="sg-card-title" id="${id}">`);
    expect(one).not.toContain("sg-fp-title");
    const two = renderToStaticMarkup(
      h("div", null, h(FootprintCard, { overview, footprint, total, onChanged: () => {} } as never), h(FootprintCard, { overview, footprint, total, onChanged: () => {} } as never)),
    );
    const ids = [...two.matchAll(/aria-labelledby="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(2);
  });

  it("prints a percentage column that adds up to 100.0%", () => {
    const html = render({});
    const shown = [...html.matchAll(/<span class="sg-fp-pct">([^<]*)<\/span>/g)].map((m) => m[1].replace("&lt;", "<"));
    expect(shown.length).toBe(9);
    expect(visibleSum(shown)).toBe(100);
  });

  it("hides the footer when nothing can be freed", () => {
    const empty = { ...footprint, footprint: fp({ thumbnails: 0, appCache: 0, backups: 0 }), backupFiles: [] };
    const html = render({ footprint: empty, total: footprintTotal(footprintParts(overview.frames.bytes, empty.footprint)) });
    expect(html).not.toContain("可以马上腾出");
    expect(html).not.toContain(">清空<");
    expect(html).toContain("没有旧备份");
  });

  it("shows screenshot rows from overview and skeletons for the rest while the directory scan is pending", () => {
    const html = render({ footprint: null, total: overview.frames.bytes });
    expect(html).toContain("截图 · 原图");
    expect(html).toContain("12.00 GB");
    expect(html).not.toContain("数据库");
    expect(html.match(/sg-fp-skel-row/g)?.length).toBe(4);
    expect(html).not.toContain("ScreenMemo 一共"); // 合计还不准
    expect(html).not.toContain('tabindex="0"');
  });

  it("is all skeleton before the first load", () => {
    const html = render({ overview: null, footprint: null, total: 0 });
    expect(html.match(/sg-fp-skel-row/g)?.length).toBe(6);
    expect(html).not.toContain("0 KB");
  });

  it("stays all skeleton when the directory scan lands before the frame stats", () => {
    // 不然会拿少了截图的合计算占比（数据库 15%……），等 overview 到了又跳回去
    const html = render({ overview: null, total: footprintTotal(footprintParts(0, footprint.footprint)) });
    expect(html.match(/sg-fp-skel-row/g)?.length).toBe(6);
    expect(html).not.toContain("%");
    expect(html).not.toContain("ScreenMemo 一共");
    expect(html).not.toContain('tabindex="0"');
  });

  it("has English for every string", () => {
    i18n.setLangPref("en");
    const html = render({});
    expect(html).toContain("Every byte");
    expect(html).toContain("Screenshots · original");
    expect(html).toContain("Frames: 41,153 · original quality");
    expect(html).toContain(
      "You can free up <b>1.42 GB</b> right now: clear the thumbnail and app caches, and delete old database backups.",
    );
    expect(html).not.toMatch(/[一-鿿]/);
  });
});

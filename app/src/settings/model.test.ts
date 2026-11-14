import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CATEGORIES,
  DEFAULT_CATEGORY,
  SECTION_KEY,
  crumbSnapshot,
  isCategory,
  matchesDoc,
  normalizeQuery,
  openSettingsSection,
  parseSectionDetail,
  readSection,
  setSettingsSearching,
  subscribeSection,
  takePendingAnchor,
  writeSection,
} from "./model";

const fakeStorage = (init: Record<string, string> = {}) => {
  const map = new Map(Object.entries(init));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    map,
  };
};

afterEach(() => vi.unstubAllGlobals());

describe("settings section persistence", () => {
  it("falls back to the default when storage is missing or throws", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    });
    expect(readSection()).toBe(DEFAULT_CATEGORY);
    expect(() => writeSection("ai")).not.toThrow();
  });

  it("round-trips a valid id and ignores unknown values", () => {
    const s = fakeStorage({ [SECTION_KEY]: "bogus" });
    vi.stubGlobal("localStorage", s);
    expect(readSection()).toBe(DEFAULT_CATEGORY);
    writeSection("privacy");
    expect(s.map.get(SECTION_KEY)).toBe("privacy");
    expect(readSection()).toBe("privacy");
  });

  it("keeps the last category for this session when storage throws", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    });
    writeSection("ocr");
    expect(readSection()).toBe("ocr");
  });

  it("notifies breadcrumb subscribers on category and search changes", () => {
    vi.stubGlobal("localStorage", fakeStorage());
    let calls = 0;
    const off = subscribeSection(() => calls++);
    writeSection("recording");
    expect(crumbSnapshot()).toBe("recording");
    setSettingsSearching(true);
    expect(crumbSnapshot()).toBe("search");
    setSettingsSearching(true); // 没变化不通知
    setSettingsSearching(false);
    expect(crumbSnapshot()).toBe("recording");
    expect(calls).toBe(3);
    off();
    writeSection("ai");
    expect(calls).toBe(3);
  });

  it("knows every category id", () => {
    for (const c of CATEGORIES) expect(isCategory(c.id)).toBe(true);
    expect(isCategory("settings")).toBe(false);
    expect(isCategory(undefined)).toBe(false);
  });

  it("puts the browser category right after recording scope", () => {
    const ids = CATEGORIES.map((c) => c.id);
    expect(ids.indexOf("browser")).toBe(ids.indexOf("scope") + 1);
    expect(isCategory("browser")).toBe(true);
    expect(CATEGORIES.find((c) => c.id === "browser")?.label).toBe("浏览器");
  });

  it("opens the browser category with an anchor from other pages", () => {
    const s = fakeStorage();
    vi.stubGlobal("localStorage", s);
    openSettingsSection("browser", "set-b-browser-sites");
    expect(s.map.get(SECTION_KEY)).toBe("browser");
    expect(readSection()).toBe("browser");
    expect(takePendingAnchor()).toBe("set-b-browser-sites");
    expect(takePendingAnchor()).toBeNull();
    expect(parseSectionDetail({ id: "browser", anchor: "set-b-browser-data" })).toEqual({ id: "browser", anchor: "set-b-browser-data" });
    expect(parseSectionDetail("browser")).toEqual({ id: "browser" });
  });
});

describe("settings search matching", () => {
  const doc = { title: "截屏间隔", desc: "每隔多久截取一帧", keywords: "interval capture", group: "采集参数" };

  it("splits on whitespace and lowercases", () => {
    expect(normalizeQuery("  MCP   Tools ")).toEqual(["mcp", "tools"]);
    expect(normalizeQuery("   ")).toEqual([]);
  });

  it("matches Chinese substrings in title, description, keywords and group", () => {
    expect(matchesDoc(doc, normalizeQuery("间隔"))).toBe(true);
    expect(matchesDoc(doc, normalizeQuery("一帧"))).toBe(true);
    expect(matchesDoc(doc, normalizeQuery("Interval"))).toBe(true);
    expect(matchesDoc(doc, normalizeQuery("采集"))).toBe(true);
  });

  it("requires every term (AND) and never matches an empty query", () => {
    expect(matchesDoc(doc, normalizeQuery("间隔 interval"))).toBe(true);
    expect(matchesDoc(doc, normalizeQuery("间隔 隐私"))).toBe(false);
    expect(matchesDoc(doc, [])).toBe(false);
  });

  it("also searches the translated strings passed as extra", () => {
    expect(matchesDoc(doc, normalizeQuery("capture interval"), ["Capture interval"])).toBe(true);
    expect(matchesDoc({ title: "隐私模式" }, normalizeQuery("privacy"), ["Privacy mode"])).toBe(true);
  });
});

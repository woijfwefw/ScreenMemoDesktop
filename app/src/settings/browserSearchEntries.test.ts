import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { BROWSER_SEARCH_ENTRIES } from "./browserSearchEntries";

const entry = (id: string) => {
  const e = BROWSER_SEARCH_ENTRIES.find((x) => x.id === id);
  if (!e) throw new Error(`missing entry ${id}`);
  return e;
};

describe("设置搜索 › 浏览器条目", () => {
  // 复审 settings#8：「设置 › AI」打开「包含搜索词和下载」后，搜索词和下载的文件名会发给动态归纳的服务商，
  // 搜索结果里的摘要不能再写「只存在这台电脑上」，要和「设置 › 浏览器」那一行的说明一致
  it("「记录搜索词」「记录下载」的摘要写明只在打开「包含搜索词和下载」时才发给服务商", () => {
    for (const id of ["browserSearch", "browserDownloads"]) {
      const desc = entry(id).desc ?? "";
      expect(desc, id).not.toMatch(/只(保)?存在这台电脑上/);
      expect(desc, id).toContain("「包含搜索词和下载」");
      expect(desc, id).toContain("服务商");
    }
  });

  it("这两行的摘要逐字出现在 BrowserSection 对应行的说明里（改一处忘了另一处时会失败）", () => {
    const source = readFileSync(new URL("./BrowserSection.tsx", import.meta.url), "utf8");
    for (const id of ["browserSearch", "browserDownloads"]) {
      const at = source.indexOf(`id="${id}"`);
      expect(at, id).toBeGreaterThan(-1);
      // 只在这一行的 <Row …> 里找（到下一个 <Row 为止）
      const next = source.indexOf("<Row", at);
      const row = source.slice(at, next === -1 ? undefined : next);
      expect(row, id).toContain(entry(id).desc ?? "");
    }
  });

  it("id 和跳转锚点不重复，都指向浏览器分类", () => {
    const ids = BROWSER_SEARCH_ENTRIES.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const e of BROWSER_SEARCH_ENTRIES) {
      expect(e.cat).toBe("browser");
      expect(e.jump).toMatch(/^set-(b|row)-/);
    }
  });

  describe("英文界面", () => {
    afterAll(() => {
      vi.unstubAllGlobals();
      vi.resetModules();
    });

    it("标题、摘要、组名都有英文（搜索结果经 t() 显示）", async () => {
      vi.stubGlobal("localStorage", { getItem: () => "en", setItem: () => {} });
      vi.resetModules();
      const { t } = await import("../i18n");
      const missing: string[] = [];
      for (const e of BROWSER_SEARCH_ENTRIES) {
        for (const zh of [e.title, e.desc, e.group]) {
          if (zh && t(zh) === zh) missing.push(zh);
        }
      }
      expect(missing).toEqual([]);
    });
  });
});

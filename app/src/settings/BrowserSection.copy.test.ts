/**
 * BrowserSection 里几处说法的约定（读源码检查，和 browserSearchEntries.test.ts 同样的做法；界面本身没有渲染测试）。
 */
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";

const source = readFileSync(new URL("./BrowserSection.tsx", import.meta.url), "utf8");

/** 源码里 t("…") / tf("…", …) 的中文原文（只认直接写字面量的调用） */
function literals(text: string): string[] {
  const out = new Set<string>();
  for (const match of text.matchAll(/\bt[f]?\(\s*"((?:[^"\\]|\\.)*)"/g)) out.add(JSON.parse(`"${match[1]}"`));
  return [...out];
}

/** 从 marker 开始、到下一个 end 为止的一段源码 */
function slice(marker: string, end: string): string {
  const at = source.indexOf(marker);
  expect(at, marker).toBeGreaterThan(-1);
  const next = source.indexOf(end, at + marker.length);
  return source.slice(at, next === -1 ? undefined : next);
}

describe("删记录时留下的「不发给 AI」记号只能全部一起解除（复审 S3）", () => {
  it("加网站时的提示不再暗示能在「浏览器记录」里按网站解除", () => {
    expect(source).not.toContain("可以在下方「浏览器记录」里解除");
    const offer = slice("{offer && (", "confirmLabel");
    expect(offer).toContain("不能按网站解除");
    expect(offer).toContain("一起解除");
  });

  it("「不发给 AI 的截图」的行说明和确认都写明是全部一起解除，其中可能有仍被排除的网站的截图", () => {
    const withheld = slice("function WithheldFrames()", "\n}\n");
    const texts = literals(withheld);
    const desc = texts.find((text) => text.startsWith("删除网页记录时，有 {n} 张截图"));
    const confirm = texts.find((text) => text.startsWith("允许把这 {n} 张截图"));
    for (const [name, text] of [["desc", desc], ["confirm", confirm]] as const) {
      expect(text, name).toBeDefined();
      expect(text, name).toContain("全部一起解除");
      expect(text, name).toContain("仍在排除清单里的网站");
    }
  });
});

describe("「不发给 AI 的截图」也包括跳过无痕时的无痕窗口截图（复审 ui#1）", () => {
  it("行说明、解除确认和加网站时的提示都写明其中可能有无痕 / InPrivate 窗口的截图", () => {
    const withheld = literals(slice("function WithheldFrames()", "\n}\n"));
    const desc = withheld.find((text) => text.startsWith("删除网页记录时，有 {n} 张截图"));
    const confirm = withheld.find((text) => text.startsWith("允许把这 {n} 张截图"));
    expect(desc).toContain("排除的网站或无痕 / InPrivate 窗口");
    expect(confirm).toContain("无痕 / InPrivate 窗口的截图");
    const offer = literals(slice("{offer && (", "confirmLabel"));
    expect(offer.some((text) => text.includes("无痕 / InPrivate 窗口截图"))).toBe(true);
  });
});

describe("「全部断开并移除」勾了清除时，清除失败不报成断开失败（复审 ui#6）", () => {
  it("断开和清除分两步：先应用新状态、关掉确认，清除的错误单独说「已断开，但清除网页记录失败」", () => {
    const unregister = slice("const unregister = (target", "const copyDiagnostics");
    expect(unregister).toContain("unregisterThenClear(");
    expect(unregister).not.toContain('await invoke("delete_browser_events"');
    expect(literals(unregister)).toContain("已断开，但清除网页记录失败：{e}");
  });
});

describe("没装、但来过数据的浏览器行也能「立即连接」（复审 verify:S3）", () => {
  it("BrowserRow 的按钮和连带连接的说明都按 canConnect 判断，不再要求装了", () => {
    const row = slice("function BrowserRow(", "\n}\n");
    expect(row).not.toContain("!b.registered && b.installed");
    expect(row).toContain(") : canConnect(b) ? (");
    expect(row).toContain("if (canConnect(b) && alsoConnect.ids.length > 0)");
  });
});

describe("英文界面", () => {
  afterAll(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("BrowserSection 里 t() / tf() 的每句中文都有英文", async () => {
    vi.stubGlobal("localStorage", { getItem: () => "en", setItem: () => {} });
    vi.resetModules();
    const { t } = await import("../i18n");
    const all = literals(source);
    expect(all.length).toBeGreaterThan(50);
    // 只查含中文的：「{name}：{e}」这类拼接格式也算（全角冒号）
    const missing = all.filter((zh) => /[　-〿㐀-鿿＀-￯]/.test(zh) && t(zh) === zh);
    expect(missing).toEqual([]);
  });
});

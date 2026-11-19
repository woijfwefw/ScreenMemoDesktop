/**
 * 设置页、存储页（刻度尺卡片里的历史维护、各张卡片）、首次启动引导、模型选择器换成自己的控件套件（app/src/ui）之后的约定（读源码检查）：
 * - 不再从旧的第三方组件目录（src/components）引控件，也不再有原生 <select> / 复选框 / 单选框；
 * - 每个下拉都有名字（ariaLabel 或 labelledBy）—— 读屏要读出「这是哪一项的下拉」；
 * - 这些文件里 t() / tf() 的每句中文、历史维护下拉选项的每个中文 key 都有英文。
 */
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";

const FILES = [
  "../pages/Settings.tsx",
  "./AppScope.tsx",
  "./BrowserSection.tsx",
  "./ai/PurposeGroup.tsx",
  "./ai/ServiceDialog.tsx",
  "./ai/ServiceGroup.tsx",
  "./ai/BrowserAiToggle.tsx",
  "../ai/ModelPicker.tsx",
  "../pages/storage/RulerMaintenance.tsx",
  "../pages/storage/RulerCard.tsx",
  "../pages/storage/RulerChart.tsx",
  "../pages/storage/Hero.tsx",
  "../pages/storage/FootprintCard.tsx",
  "../pages/storage/DevicesCard.tsx",
  "../pages/storage/Punchcard.tsx",
  "../pages/storage/AppLedger.tsx",
  "../pages/storage/StoragePage.tsx",
  "../onboarding/Onboarding.tsx",
] as const;

const sources = FILES.map((f) => [f, readFileSync(new URL(f, import.meta.url), "utf8")] as const);

/** 源码里 t("…") / tf("…", …) 的中文原文（只认直接写字面量的调用） */
function literals(text: string): string[] {
  const out = new Set<string>();
  for (const match of text.matchAll(/\bt[f]?\(\s*"((?:[^"\\]|\\.)*)"/g)) out.add(JSON.parse(`"${match[1]}"`));
  return [...out];
}

/** 每个 <Select … /> 的开标签文本（到第一个不在 {…} 里的 "/>" 为止） */
function selectTags(text: string): string[] {
  const out: string[] = [];
  for (let at = text.indexOf("<Select"); at !== -1; at = text.indexOf("<Select", at + 1)) {
    if (/\w/.test(text[at + 7] ?? "")) continue; // <SelectOpt 之类
    let depth = 0;
    let end = at;
    for (; end < text.length; end++) {
      const c = text[end];
      if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (depth === 0 && c === "/" && text[end + 1] === ">") break;
    }
    out.push(text.slice(at, end));
  }
  return out;
}

const CJK = /[　-〿㐀-鿿＀-￯]/;

describe("换成自己的控件套件", () => {
  it.each(sources)("%s 不引旧组件库，也没有原生 <select> / 复选框 / 单选框", (_, src) => {
    expect(src).not.toMatch(/from "@\//);
    expect(src).not.toContain("<select");
    expect(src).not.toMatch(/type="(checkbox|radio)"/);
    // 拆开拼：守卫测试按字面扫整个 src，这里写原词会让它命中自己
    expect(src).not.toMatch(new RegExp([["be" + "ui", "scope"].join("-"), ["class", "Names="].join("")].join("|")));
  });

  it("每个下拉都有名字（ariaLabel 或 labelledBy）", () => {
    let total = 0;
    for (const [file, src] of sources) {
      for (const tag of selectTags(src)) {
        total++;
        expect(/\b(ariaLabel|labelledBy)=/.test(tag), `${file}: ${tag.slice(0, 80)}`).toBe(true);
      }
    }
    // 设置页 6 个、浏览器 2 个、服务编辑框 2 个、模型选择器 1 个、历史维护 2 个
    expect(total).toBe(13);
  });
});

describe("英文界面", () => {
  afterAll(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("t() / tf() 的每句中文都有英文", async () => {
    vi.stubGlobal("localStorage", { getItem: () => "en", setItem: () => {} });
    vi.resetModules();
    const { t } = await import("../i18n");
    const missing: string[] = [];
    for (const [file, src] of sources) {
      // 引导页目前只有导航按钮和复选框名字走 t()（其余文案还没接多语言）
      for (const zh of literals(src)) if (CJK.test(zh) && t(zh) === zh) missing.push(`${file}: ${zh}`);
    }
    expect(missing).toEqual([]);
  });

  it("历史维护下拉选项的中文 key 都有英文", async () => {
    vi.stubGlobal("localStorage", { getItem: () => "en", setItem: () => {} });
    vi.resetModules();
    const { t } = await import("../i18n");
    const src = sources.find(([f]) => f.endsWith("RulerMaintenance.tsx"))![1];
    const keys = [...src.matchAll(/label: "([^"]+)"/g)].map((m) => m[1]);
    expect(keys.length).toBeGreaterThanOrEqual(12);
    expect(keys.filter((zh) => t(zh) === zh)).toEqual([]);
  });
});

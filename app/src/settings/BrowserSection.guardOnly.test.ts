/**
 * 「不记网页」（guard_only）时的说明（复审 host-ext#1 跟进，读源码检查，和 BrowserSection.copy.test.ts 同样的做法）：
 * 报 chromium 时，宿主认不出拉起它的浏览器进程，排除清单里表外的应用（KeePass、微信这类普通应用也算）也会让它只记标签和焦点。
 * 说明要和扩展弹窗一致，说「可能是排除的某个应用」，不能叫用户去取消排除 Chromium 系浏览器（被排除的可能根本不是浏览器）。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./BrowserSection.tsx", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../i18n.ts", import.meta.url), "utf8");

function guardOnlyText(kind: "same_brand" | "unknown_brand"): string {
  const block = source.slice(source.indexOf("const GUARD_ONLY_TEXT"), source.indexOf("};", source.indexOf("const GUARD_ONLY_TEXT")));
  const match = new RegExp(`${kind}:\\s*"([^"]+)"`).exec(block);
  expect(match, kind).not.toBeNull();
  return match![1];
}

describe("guard_only 的说明", () => {
  it("认不出品牌：说可能是「记录范围」里排除的某个应用，不叫用户取消排除 Chromium 系浏览器；有英文", () => {
    const text = guardOnlyText("unknown_brand");
    expect(text).toContain("排除的某个应用");
    expect(text).not.toContain("取消排除 Chromium");
    expect(i18n).toContain(`"${text}":`);
  });

  it("同品牌：照旧说这个浏览器或它的其他版本被排除；有英文", () => {
    const text = guardOnlyText("same_brand");
    expect(text).toContain("其他版本");
    expect(i18n).toContain(`"${text}":`);
  });
});

/**
 * 存储页词典的守卫：
 * - 存储页的 key 不能和别的模块（AI 页、套件、核心）同名却译法不同：EN 是合并后的一张表，后合并的会悄悄改掉别的页面的英文
 *   （以前「范围」在存储页是 Range，把 AI 页的 Scope 也改了）；
 * - 核心词典里的单位缩写（{n} 天 → {n} d）只适合标签，句子里要用存储页自己的带单位的模板。
 */
import { describe, expect, it } from "vitest";
import STORAGE_EN from "./index";
import AI_SHARED_EN from "../../ai/strings/shared";
import AI_RAIL_EN from "../../ai/strings/rail";
import AI_ASIDE_EN from "../../ai/strings/aside";
import AI_CONTEXT_EN from "../../ai/strings/context";
import AI_PROCESS_EN from "../../ai/strings/process";
import AI_ANSWER_EN from "../../ai/strings/answer";
import AI_STRIP_EN from "../../ai/strings/strip";
import AI_SOURCES_EN from "../../ai/strings/sources";
import AI_COMPOSER_EN from "../../ai/strings/composer";
import AI_HOME_EN from "../../ai/strings/home";
import AI_VIEWER_EN from "../../ai/strings/viewer";
import { UI_EN } from "../../../ui/strings";

const OTHERS: Record<string, Record<string, string>> = {
  AI_SHARED_EN, AI_RAIL_EN, AI_ASIDE_EN, AI_CONTEXT_EN, AI_PROCESS_EN, AI_ANSWER_EN, AI_STRIP_EN,
  AI_SOURCES_EN, AI_COMPOSER_EN, AI_HOME_EN, AI_VIEWER_EN, UI_EN,
};

describe("存储页词典", () => {
  it("不和别的模块同名异译（合并后会改掉别的页面的英文）", () => {
    const clashes: string[] = [];
    for (const [name, dict] of Object.entries(OTHERS)) {
      for (const [zh, en] of Object.entries(STORAGE_EN)) {
        if (zh in dict && dict[zh] !== en) clashes.push(`${zh}: storage "${en}" vs ${name} "${dict[zh]}"`);
      }
    }
    expect(clashes).toEqual([]);
  });

  it("译文不为空、占位符两边一致", () => {
    const bad: string[] = [];
    for (const [zh, en] of Object.entries(STORAGE_EN)) {
      if (!en.trim()) bad.push(`${zh}: empty`);
      const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
      if (ph(zh) !== ph(en)) bad.push(`${zh}: {${ph(zh)}} vs {${ph(en)}}`);
    }
    expect(bad).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import { countHits, hasAnyTerm, highlightTerms, termsIn, termsRegex } from "./highlight";

describe("highlightTerms", () => {
  it("一个词：只有它自己", () => {
    expect(highlightTerms("  线性代数 ")).toEqual(["线性代数"]);
  });
  it("几个词：整句在前，再是拆开的词（长的在前），去重不分大小写", () => {
    expect(highlightTerms("Bean There 海报")).toEqual(["Bean There 海报", "There", "Bean", "海报"]);
    expect(highlightTerms("figma, Figma")).toEqual(["figma, Figma", "figma"]);
  });
  it("逗号 / 顿号 / 分号 / 竖线都能拆；去掉搜索语法的引号、减号、星号", () => {
    expect(highlightTerms("耳机、降噪；Sony|Bose")).toEqual(["耳机、降噪；Sony|Bose", "Sony", "Bose", "耳机", "降噪"]);
    expect(highlightTerms('"quiz" -wrong test*')).toEqual(['quiz" -wrong test', "wrong", "quiz", "test"]);
  });
  it("拆出不止一个词时丢掉单个字符", () => {
    expect(highlightTerms("a 海报")).toEqual(["a 海报", "海报"]);
    expect(highlightTerms("x")).toEqual(["x"]);
  });
  it("空 → []", () => {
    expect(highlightTerms("   ")).toEqual([]);
    expect(highlightTerms('""')).toEqual([]);
  });
});

describe("termsIn：整句出现就只标整句，否则标出现过的词", () => {
  const terms = highlightTerms("Bean There 海报");
  it("整句出现（时间线搜索的情形）", () => {
    expect(termsIn(terms, ["客户 bean there 海报 v3"])).toEqual(["Bean There 海报"]);
  });
  it("整句没出现：用出现了的词（可以分在几段文字里）", () => {
    expect(termsIn(terms, ["Bean There Coffee", "海报 v3"])).toEqual(["There", "Bean", "海报"]);
    expect(termsIn(terms, ["nothing here"])).toEqual([]);
  });
  it("没有词 → []", () => {
    expect(termsIn([], ["x"])).toEqual([]);
  });
});

describe("termsRegex / countHits / hasAnyTerm", () => {
  it("长的在前，不区分大小写，转义正则字符", () => {
    const re = termsRegex(["c++", "C"])!;
    expect("C++ and c".split(re)).toEqual(["", "C++", " and ", "c", ""]);
    expect(countHits("C++ and c", re)).toBe(2);
  });
  it("没有词 = null，命中 0", () => {
    expect(termsRegex([])).toBeNull();
    expect(countHits("abc", null)).toBe(0);
  });
  it("hasAnyTerm", () => {
    expect(hasAnyTerm("Week 4 Quiz", ["quiz"])).toBe(true);
    expect(hasAnyTerm("Week 4", ["quiz"])).toBe(false);
    expect(hasAnyTerm("", ["quiz"])).toBe(false);
  });
});

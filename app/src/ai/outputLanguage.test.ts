/**
 * 输出语言跟随界面语言：中文 → 简体中文（中文框架），英文 → English，以后的界面语言按名字要求、用英文框架。
 */
import { describe, expect, it } from "vitest";
import { isCjkLanguage, languageLabel, outputLanguage, sameOutputLanguage } from "./outputLanguage";

describe("outputLanguage", () => {
  it("zh → 简体中文 / 中文框架", () => {
    const l = outputLanguage("zh");
    expect(l).toMatchObject({ tag: "zh-Hans", frame: "zh" });
    expect(languageLabel(l)).toBe("简体中文");
  });
  it("en → English / 英文框架", () => {
    const l = outputLanguage("en");
    expect(l).toMatchObject({ tag: "en", frame: "en" });
    expect(languageLabel(l)).toBe("English");
  });
  it("繁体：zh-TW / zh-Hant → 繁體中文，仍用中文框架", () => {
    expect(outputLanguage("zh-TW")).toMatchObject({ tag: "zh-Hant", frame: "zh" });
    expect(languageLabel(outputLanguage("zh-Hant"))).toBe("繁體中文");
  });
  it("ja → 「日本語 (Japanese)」/ 英文框架", () => {
    const l = outputLanguage("ja");
    expect(l.frame).toBe("en");
    expect(languageLabel(l)).toBe("日本語 (Japanese)");
  });
  it("认不出来的 tag 原样保留，不崩", () => {
    const l = outputLanguage("x-unknown");
    expect(l.frame).toBe("en");
    expect(l.tag).toBe("x-unknown");
  });
});

describe("sameOutputLanguage / isCjkLanguage", () => {
  it("存下来的 lang 和当前输出语言比主语言 + 简繁", () => {
    expect(sameOutputLanguage("zh-Hans", outputLanguage("zh"))).toBe(true);
    expect(sameOutputLanguage("en", outputLanguage("zh"))).toBe(false);
    expect(sameOutputLanguage("zh-Hant", outputLanguage("zh"))).toBe(false);
    expect(sameOutputLanguage(undefined, outputLanguage("en"))).toBe(true);
  });
  it("中日韩", () => {
    expect(isCjkLanguage("zh-Hans")).toBe(true);
    expect(isCjkLanguage("ja")).toBe(true);
    expect(isCjkLanguage("ko")).toBe(true);
    expect(isCjkLanguage("en")).toBe(false);
  });
});

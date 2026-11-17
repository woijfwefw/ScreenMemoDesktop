import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

// i18n / mediaPrivacy 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
const { greetingKey } = await import("./AiHome");
const { chipsForTemplate } = await import("./QuickTasks");
const { BUILTIN_TEMPLATES, needsInput } = await import("./templates");

describe("问候 / 模板", () => {
  it("按时段问候", () => {
    expect(greetingKey(6)).toMatch(/^早上好/);
    expect(greetingKey(10)).toMatch(/^上午好/);
    expect(greetingKey(15)).toMatch(/^下午好/);
    expect(greetingKey(20)).toMatch(/^晚上好/);
    expect(greetingKey(2)).toMatch(/^晚上好/);
  });

  it("存模板时 chip 去掉 id", () => {
    expect(chipsForTemplate([{ id: "x", kind: "time", preset: "thisWeek" }])).toEqual([{ kind: "time", preset: "thisWeek" }]);
  });
});

describe("首页示例：点了直接发送，填空式的只填进输入框", () => {
  it("内置的五个里，只有「找回画面」「关于某人」两个要补内容", () => {
    const fill = BUILTIN_TEMPLATES.filter(needsInput).map((tpl) => tpl.id);
    expect(fill).toEqual(["builtin:find-screen", "builtin:about"]);
  });

  it("用户存的模板：以冒号 / 省略号收尾的算填空式，完整的问题直接发", () => {
    const custom = (text: string) => ({ id: "tpl_x", title: "", text, custom: true });
    expect(needsInput(custom("帮我找找这个人："))).toBe(true);
    expect(needsInput(custom("Find messages about: "))).toBe(true);
    expect(needsInput(custom("关于这个项目……"))).toBe(true);
    expect(needsInput(custom("Summarize this project..."))).toBe(true);
    expect(needsInput(custom("今天下午我在看什么网页？"))).toBe(false);
    expect(needsInput(custom("What did I work on at 10:30"))).toBe(false);
  });

  it("点卡片：完整的直接发（composer.send(text)），按住 Alt 或填空式只填进输入框；不再要 Ctrl / ⌘ 点击", () => {
    const src = readFileSync(fileURLToPath(new URL("./QuickTasks.tsx", import.meta.url)), "utf8");
    expect(src).toMatch(/if \(fillOnly \|\| needsInput\(tpl\)\)/);
    expect(src).toMatch(/composer\.send\(text\)/);
    expect(src).toMatch(/use\(tpl, e\.altKey\)/);
    expect(src).not.toMatch(/ctrlKey|metaKey/);
  });
});

describe("右栏没有「AI 能看到」页签了", () => {
  const DIR = fileURLToPath(new URL("./", import.meta.url));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(path);
    }
  };
  walk(DIR);
  // 测试文件不在搜索范围里，这里可以直接写原文
  const banned = ['"AI 能看到"', 'openAside("scope")', '"右栏页签"'];

  it("pages/ai 的界面代码和词典里都不再有这个页签的文案和入口", () => {
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const needle of banned) expect(source.includes(needle), `${file} ${needle}`).toBe(false);
    }
  });
});

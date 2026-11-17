/**
 * 过程区的显示约定（用户反馈 2026-11-17）：
 * - 推理文字直接摊开在那一步里，不再套一层「正在想… ⌄ / 想了想 ⌄」要点开才看得到；推理是 13px 次要色，不是正文的 15px 黑字；
 * - 「调用日志 ›」「全部原始调用 ›」、每步的「原始调用」这类调试入口都不显示；
 * - 步骤是贴边的活动列表：没有边框卡片、没有竖线；一行一个动作，图标按工具种类区分；步骤行里不放缩略图；
 * - 不到 1 秒的步骤不写用时（也不写「<1 秒」）；「交给 AI 的内容」不另开滚动区；
 * - 隐私遮挡用 .aip-tool 认工具步骤，合并组那一行的搜索词是 .aip-q。
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

// 正文渲染要整页的 AiPageContext；这里只看推理这一行的结构，正文换成原样输出文字
vi.mock("./AnswerMarkdown", async () => {
  const { createElement } = await import("react");
  return { AnswerMarkdown: ({ text }: { text: string }) => createElement("div", { className: "aim-md" }, text) };
});

const { createElement: h } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { GroupRow, ReasoningRow, ToolRow } = await import("./TurnProcess");
const { buildTurnModel } = await import("./toolPresenter");

const src = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const env = { now: Date.now(), messageId: "m1" };
const rowEnv = { ...env, page: null, running: false, expanded: new Set<string>(), toggleExpanded: () => {}, onPreview: () => {} };
/** 选择器正好是 selector 的那条规则的内容 */
const ruleOf = (css: string, selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? null;
};

let seq = 0;
const tool = (name: string, input: any = {}, output?: any) => ({
  type: `tool-${name}`,
  toolCallId: `c${++seq}`,
  state: output === undefined ? "input-available" : "output-available",
  input,
  ...(output === undefined ? {} : { output }),
});
const stepOf = (part: any) => {
  const item = buildTurnModel([part], { running: false }).items[0];
  if (item.type !== "tool") throw new Error("not a tool step");
  return item;
};

describe("推理：文字直接摊开", () => {
  it("有文字：默认就显示正文，没有可点开的「正在想 / 想了想」那一层", () => {
    for (const status of ["running", "done"] as const) {
      const html = renderToStaticMarkup(
        h(ReasoningRow, { step: { type: "reasoning", key: `k-${status}`, text: "我会按周一到周日统计，先查看本周的应用用时。", status }, env }),
      );
      expect(html).toContain('class="aip-reasoning"');
      expect(html).toContain("aip-narr");
      expect(html).toContain("我会按周一到周日统计");
      expect(html).not.toContain("aip-step-toggle");
      expect(html).not.toContain("aria-expanded");
      expect(html).not.toContain("正在想");
      expect(html).not.toContain("想了想");
      // 旁白行不写用时
      expect(html).not.toContain("aip-step-mt");
    }
  });

  it("没有文字（加密推理）还在进行：只写一句「正在想…」", () => {
    const html = renderToStaticMarkup(h(ReasoningRow, { step: { type: "reasoning", key: "k-empty", text: "", status: "running" }, env }));
    expect(html).toContain("正在想…");
    expect(html).not.toContain("aip-reasoning");
  });

  it("推理正文不再是嵌套的底色块，也不另开滚动区；里面的 markdown 跟着推理的字号和颜色（不是正文的 15px 黑字）", () => {
    const css = src("./process.css");
    const rule = css.match(/\.aip-reasoning,\s*\.aip-note-text\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(rule).not.toBe("");
    expect(rule).toMatch(/font-size:\s*var\(--fs-4\)/);
    expect(rule).toMatch(/color:\s*var\(--text-secondary\)/);
    expect(rule).not.toMatch(/background|max-height|overflow:\s*auto|border-radius/);
    const md = ruleOf(css, ".aip-reasoning .aim-md") ?? "";
    expect(md).toMatch(/font-size:\s*inherit/);
    expect(md).toMatch(/color:\s*inherit/);
  });
});

describe("步骤列表：贴边、无竖线、一行一个动作", () => {
  const css = src("./process.css");

  it("列表没有边框卡片和底色；没有竖线（.aip-step::before）", () => {
    const steps = ruleOf(css, ".aip-steps") ?? "";
    expect(steps).not.toBe("");
    expect(steps).not.toMatch(/background|border-radius|border:/);
    expect(steps).toMatch(/border-bottom:\s*1px solid var\(--separator\)/);
    expect(css).not.toMatch(/\.aip-step::before/);
  });

  it("「交给 AI 的内容」不另开滚动区", () => {
    const ctx = ruleOf(css, ".aip-ctx") ?? "";
    expect(ctx).not.toBe("");
    expect(ctx).not.toMatch(/max-height|overflow:\s*auto/);
  });

  it("工具步骤根节点带 .aip-tool；图标按工具种类；步骤行里不放缩略图", () => {
    const cases: [any, string][] = [
      [tool("search_segments", { query: "a" }, { count: 2 }), "lucide-activity"],
      [tool("get_segment_result", { segment_id: 1 }, {}), "lucide-book-open-text"],
      [tool("search_screenshots_ocr", { query: "a" }, { count: 2 }), "lucide-text-search"],
      [tool("search_ai_image_meta", { query: "a" }, { count: 2 }), "lucide-scan-search"],
      [tool("get_images", { ids: [1] }, { count: 1, frame_ids: [1] }), "lucide-eye"],
      [tool("get_frame_text", { ids: [1] }, { count: 1, frames: [{ id: 1 }] }), "lucide-scan-text"],
      [tool("use_skill", { name: "x" }, { name: "x" }), "lucide-puzzle"],
      [tool("mcp__srv__do", {}, { ok: true }), "lucide-plug"],
      [tool("something_new", {}, {}), "lucide-wrench"],
    ];
    for (const [part, icon] of cases) {
      const html = renderToStaticMarkup(h(ToolRow, { step: stepOf(part), env: rowEnv }));
      expect(html, part.type).toMatch(/^<div class="aip-step aip-tool" data-kind="\w+" data-status="done">/);
      expect(html, part.type).toContain(icon);
      expect(html, part.type).not.toMatch(/aip-thumb|frame-thumbnail/);
    }
    expect(src("./TurnProcess.tsx")).not.toMatch(/<Thumbs\b/);
  });

  it("失败：三角图标 + 一句人话，没有校验器原句", () => {
    const part = { type: "tool-search_segments", toolCallId: "e1", state: "output-error", rawInput: { limit: 100 }, errorText: "Invalid input for search_segments: limit: Too big" };
    const html = renderToStaticMarkup(h(ToolRow, { step: stepOf(part), env: rowEnv }));
    expect(html).toContain('data-status="error"');
    expect(html).toContain("lucide-triangle-alert");
    expect(html).toContain('<div class="aip-step-ds is-error">参数不对，没有执行</div>');
    expect(html).not.toMatch(/Invalid input|Too big/);
  });

  it("不到 1 秒的步骤不写用时，≥1 秒写", () => {
    const fast = renderToStaticMarkup(h(ToolRow, { step: stepOf(tool("search_segments", {}, { count: 2, duration_ms: 300 })), env: rowEnv }));
    expect(fast).not.toContain("aip-step-mt");
    expect(fast).not.toContain("<1");
    const slow = renderToStaticMarkup(h(ToolRow, { step: stepOf(tool("search_segments", {}, { count: 2, duration_ms: 3_740 })), env: rowEnv }));
    expect(slow).toContain('<span class="aip-step-mt">3 秒</span>');
  });

  it("重试写在 meta 里；合并组的搜索词是 .aip-q（隐私遮挡用），组的 ⌄ 一直在", () => {
    const retried = buildTurnModel(
      [{ type: "tool-search_segments", toolCallId: "e2", state: "output-error", rawInput: { limit: 100 }, errorText: "Invalid input for search_segments: x" }, tool("search_segments", { limit: 50 }, { count: 30 })],
      { running: false },
    ).items[0];
    if (retried.type !== "tool") throw new Error("not a tool");
    expect(renderToStaticMarkup(h(ToolRow, { step: retried, env: rowEnv }))).toContain('<span class="aip-retry">重试 1 次</span>');
    const group = buildTurnModel(
      ["本周", "上周", "近7天", "本周", "时长"].map((q) => tool("search_screenshots_ocr", { query: q }, { count: 1 })),
      { running: false },
    ).items[0];
    if (group.type !== "group") throw new Error("not a group");
    const html = renderToStaticMarkup(h(GroupRow, { group, env: rowEnv }));
    expect(html).toMatch(/^<div class="aip-step aip-group" data-kind="ocr" data-status="done">/);
    expect(html).toContain('<span class="aip-q">「本周」</span><span class="aip-q">「上周」</span><span class="aip-q">「近7天」</span> +1');
    expect(html).toContain("aip-chev");
    // 组这一行不是 .aip-tool（标签里没有搜索词）
    expect(html).not.toContain("aip-tool");
  });
});

describe("不列「理解问题」（用户反馈 2026-11-17：范围已经在用户消息下面的 chip 上）", () => {
  it("过程区没有理解问题那一行、范围假设和一键改范围；样式、词条、隐私选择器也一起删掉", () => {
    const tp = src("./TurnProcess.tsx");
    expect(tp).not.toMatch(/t\("理解问题"\)|tf\("范围：\{summary\}"|tf\("现在是 \{time\}"/);
    expect(tp).not.toMatch(/\bUnderstandingRow\b|\bbuildUnderstanding\b|aip-understand|aip-fix|detectConflicts|readQueryContext|userByTurn/);
    expect(src("./process.css")).not.toMatch(/\.aip-fix\b|\.aip-understand\b/);
    expect(src("../../privacy.css")).not.toMatch(/\.aip-fix\b/);
    expect(src("./strings/process.ts")).not.toMatch(/"理解问题"|"范围：\{summary\}"|"现在是 \{time\}"/);
    expect(src("./MessageCards.tsx")).not.toMatch(/\buserByTurn\b/);
  });
});

describe("调试入口都不显示", () => {
  it("过程区没有调用日志、原始调用", () => {
    const tp = src("./TurnProcess.tsx");
    // 注释里会提到它们被删了，只看代码里的 t("…") 和组件
    expect(tp).not.toMatch(/t\("(?:调用日志 ›|全部原始调用 ›|收起原始调用|原始调用)"\)/);
    expect(tp).not.toMatch(/\bRawCall\b|\bopenCallLog\b|aip-raw-toggle|aip-steps-foot/);
    expect(existsSync(new URL("./StepRaw.tsx", import.meta.url))).toBe(false);
    expect(src("./process.css")).not.toMatch(/\.aip-raw|\.aip-steps-foot|\.aip-link\b/);
  });

  it("隐私遮挡用 .aip-tool 认工具步骤，工具步骤的根节点带这个类；合并组的搜索词另外遮", () => {
    expect(src("./TurnProcess.tsx")).toContain('className="aip-step aip-tool"');
    const privacy = src("../../privacy.css");
    expect(privacy).toContain(".aip-tool .aip-step-label");
    expect(privacy).toMatch(/\.aip-q\b/);
    expect(privacy).not.toMatch(/aip-raw/);
  });
});

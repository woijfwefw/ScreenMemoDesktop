/**
 * 过程区的显示约定（用户反馈 2026-11-17 + D03 §3.3）：
 * - 完成行只有「用时 X ›」：没有图标；
 * - 推理文字直接摊开在那一步里（空心小圆点），不再套一层「正在想… ⌄ / 想了想 ⌄」要点开才看得到；推理是 13px 次要色，不是正文的 15px 黑字；
 * - 「调用日志 ›」「全部原始调用 ›」、每步的「原始调用」这类调试入口都不显示；
 * - 步骤列表左边一条 1px 中性竖线（不画边框卡片、不加底色、下面不再画分隔线）；一行一个动作，15px 图标按工具种类区分；
 * - fix2 §8：有东西可看的工具行整条头部是开关（button.aip-step-tog、aria-expanded、14px 箭头），点开在这一行里就地展开
 *   「这一步交给 AI 的内容」（.aip-step-ctx，带名字的 group，id 是开关的 aria-controls）；计划行等没有内容的行是静态的一条；
 * - S05：.aip-step-ctx 里是 RowTable（三线表，这里换成把 props 写进 data-* 的假组件），没有 .aip-ctx 灰底板；
 *   展开后头部下面不再画关键词表、缩略图条、「已重试」小注、没恢复的失败那句（表里都有），收起时照旧；
 * - 细读那一行下面放 64×36 缩略图（引用的带珊瑚钉），别的行不放；
 * - 失败并进重试成功的那一行：「参数不对，已重试」+ 琥珀色重试图标；截图文字聚合那一行下面是三列关键词表；
 * - 范围条（A 的 RangeBar）接在行尾：这里换成把 props 写进 data-* 的假组件，只断言传过去的 ranges / ticks；
 *   只有时间带的轴、而且这一行有一段落在带的范围里才画（fix2 R28）；
 * - 不到 1 秒的步骤不写用时（也不写「<1 秒」）；「交给 AI 的内容」不另开滚动区；
 * - 隐私遮挡用 .aip-tool 认工具步骤，关键词表里的关键词是 .aip-q；活标题的进度和用时不念（aria-hidden）。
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
vi.mock("../../platform", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (p: string) => p, Channel: class {} }));
// S05 的表（RowTable.tsx）：换成把 props 写进 data-* 的假组件——这里只看 ToolRow 交给它什么（表本身在 rowTable / stepTable 的测试里）
vi.mock("./RowTable", async () => {
  const { createElement } = await import("react");
  return {
    RowTable: (props: any) =>
      createElement("div", {
        className: "stub-rowtable",
        "data-row": props.row.key,
        "data-turn": props.turnId,
        "data-started": String(props.startedAt),
        "data-segs": String(props.segTitles?.size ?? "none"),
        "data-controlled": typeof props.onStateChange === "function" ? "yes" : "no",
      }),
  };
});
// 范围条是 A 的组件：换成把 props 写进 data-* 的假组件（不断言 SVG）
vi.mock("./RangeBar", async () => {
  const { createElement } = await import("react");
  return {
    RangeBar: ({ ranges, ticks }: { ranges: { start: number; end: number }[]; ticks: { at: number; cited: boolean }[] }) =>
      createElement("span", { className: "aip-rb", "data-ranges": JSON.stringify(ranges.map((r) => [r.start, r.end])), "data-ticks": JSON.stringify(ticks.map((k) => [k.at, k.cited])) }),
  };
});

const { createElement: h } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { ProcessLineView, ReasoningRow, ToolRow } = await import("./TurnProcess");
const { LiveTitleView, LiveReasonLine } = await import("./LiveTitle");
const { buildTurnModel } = await import("./toolPresenter");
const { frameStatusStore } = await import("./useEvidence");

type FrameRow = import("../../types").FrameRow;
type AiPageValue = import("./context").AiPageValue;
type ProcessRow = import("./toolPresenter").ProcessRow;
type TimeAxis = import("./timeAxis").TimeAxis;

const src = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const env = { now: Date.now(), messageId: "m1" };
type RowEnv = import("./TurnProcess").RowEnv;
const rowEnv: RowEnv = {
  ...env,
  page: null,
  running: false,
  cited: new Set<number>(),
  axis: null,
  timeOf: () => null,
  onPreview: () => {},
  startedAt: null,
  segTitles: new Map(),
};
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
const rowsOf = (parts: any[]) => buildTurnModel(parts, { running: false }).items.filter((item): item is ProcessRow => item.type === "row");
const rowOf = (part: any) => rowsOf([part])[0];
const renderRow = (row: ProcessRow, extra: Partial<RowEnv> = {}) => renderToStaticMarkup(h(ToolRow, { row, env: { ...rowEnv, ...extra } }));

describe("第一层：完成行只有「用时 X ›」", () => {
  const view = (kind: any, text: string, extra: Record<string, unknown> = {}) =>
    renderToStaticMarkup(h(ProcessLineView, { kind, text, expanded: false, toggleable: true, title: "展开每一步", onToggle: () => {}, ...extra }));

  it("完成 / 停止 / 出错：没有图标，末尾 14px 箭头（收起朝右、展开朝下）", () => {
    for (const [kind, text] of [
      ["done", "用时 3 分 11 秒"],
      ["stopped", "已停止 · 12 秒"],
      ["error", "未完成"],
    ]) {
      const html = view(kind, text);
      expect(html).toContain(`<span class="aip-line-text">${text}</span>`);
      expect(html).not.toContain("aip-line-ic");
      expect(html).toContain("lucide-chevron-right");
      expect(html).not.toMatch(/lucide-(circle-check|triangle-alert|circle-stop|loader)/);
    }
    expect(view("done", "用时 3 分 11 秒", { expanded: true, controlsId: "steps-1" })).toMatch(/aria-expanded="true" aria-controls="steps-1"[\s\S]*lucide-chevron-down/);
  });

  it("等你确认：小圆点 + 主色（data-live）；工具没能启动：提醒图标 +「重试 ›」", () => {
    expect(view("waiting", "等你确认 · 修改外部 MCP 设置")).toMatch(/data-live="true"[\s\S]*class="aip-dot"/);
    const off = view("off", "工具没能启动，这一轮没有回答", { onRetry: () => {} });
    expect(off).toContain("lucide-triangle-alert");
    expect(off).toContain("重试 ›");
  });

  it("CSS：高 26、弱化色，悬停浅底 + 次级色，展开时次级色", () => {
    const css = src("./process.css");
    const line = ruleOf(css, ".aip-line") ?? "";
    expect(line).toMatch(/height:\s*26px/);
    expect(line).toMatch(/color:\s*var\(--text-muted\)/);
    expect(ruleOf(css, "button.aip-line:hover")).toMatch(/background:\s*var\(--bg-hover\);\s*color:\s*var\(--text-secondary\)/);
    expect(ruleOf(css, 'button.aip-line[aria-expanded="true"]')).toMatch(/color:\s*var\(--text-secondary\)/);
  });
});

describe("运行中的活标题", () => {
  it("扫描字形 +「正在…」（读屏只念这一句）+ 进度和用时（aria-hidden）+ 停止键「停止 Esc」", () => {
    const html = renderToStaticMarkup(
      h(LiveTitleView, { text: "正在翻上周的动态", meta: "200 / 379 段", elapsed: "41 秒", onStop: () => {}, expanded: false, onToggle: () => {}, controlsId: "s" }),
    );
    expect(html).toMatch(/^<div class="aip-line aip-live" data-live="true">/);
    expect(html).toContain('<svg class="aip-scan"');
    expect((html.match(/class="aip-scan-col"/g) ?? []).length).toBe(5);
    const scan = html.match(/<svg class="aip-scan"[\s\S]*?<\/svg>/)?.[0] ?? "";
    expect((scan.match(/<rect /g) ?? []).length).toBe(15);
    expect(html).toContain('<span class="aip-line-say" role="status" aria-live="polite"><span class="aip-line-text">正在翻上周的动态</span></span>');
    expect(html).toContain('<span class="aip-line-meta" aria-hidden="true">200 / 379 段</span>');
    expect(html).toContain('<span class="aip-line-time" aria-hidden="true">41 秒</span>');
    expect(html).toMatch(/<button type="button" class="aip-stop">.*lucide-square.*停止<kbd aria-hidden="true">Esc<\/kbd><\/button>/);
    // 开合按钮和停止键是两个独立的按钮（不嵌套）
    expect(html).toMatch(/<\/button><span class="aip-line-end">/);
    // 不是最后一条：不出停止键；还在连接、没有可开合的：左半边不是按钮
    const plain = renderToStaticMarkup(h(LiveTitleView, { text: "正在连接…", elapsed: "", expanded: false, onToggle: () => {}, toggleable: false }));
    expect(plain).not.toContain("aip-stop");
    expect(plain).not.toContain("<button");
  });

  it("扫描字形：纯 CSS（每列 500ms steps(1)、错开 100ms），减弱动效时不动、第 4 列常亮", () => {
    const css = src("./process.css");
    expect(ruleOf(css, ".aip-scan-col")).toMatch(/animation:\s*aip-scan 500ms steps\(1\) infinite/);
    expect(css).toMatch(/\.aip-scan-col:nth-child\(5\)\s*\{\s*animation-delay:\s*400ms/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.aip-scan-col\s*\{\s*animation:\s*none;\s*\}\s*\.aip-scan-col:nth-child\(4\)\s*\{\s*fill:\s*var\(--accent-fill\)/);
  });

  it("带下最新一整句推理：.aip-live-reason", () => {
    expect(renderToStaticMarkup(h(LiveReasonLine, { text: "我会按周统计。" }))).toBe('<div class="aip-live-reason">我会按周统计。</div>');
  });
});

describe("推理：文字直接摊开", () => {
  it("有文字：默认就显示正文（前面一个空心圆点；还在想时扫描字形），没有可点开的「正在想 / 想了想」那一层", () => {
    for (const status of ["running", "done"] as const) {
      const html = renderToStaticMarkup(
        h(ReasoningRow, { step: { type: "reasoning", key: `k-${status}`, text: "我会按周一到周日统计，先查看本周的应用用时。", status }, env }),
      );
      expect(html).toContain('class="aip-reasoning"');
      expect(html).toContain("aip-narr");
      expect(html).toContain("我会按周一到周日统计");
      expect(html).toContain(status === "running" ? "aip-scan" : '<span class="aip-narr-dot"></span>');
      expect(html).not.toContain("aip-step-toggle");
      expect(html).not.toContain("aria-expanded");
      expect(html).not.toContain("正在想");
      expect(html).not.toContain("想了想");
      // 旁白行不写用时
      expect(html).not.toContain("aip-dur");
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
    // 空心小圆点；推理行的图标不再是蓝色
    expect(ruleOf(css, ".aip-narr-dot")).toMatch(/box-shadow:\s*inset 0 0 0 1\.2px rgb\(var\(--ink\) \/ \.38\)/);
    expect(css).not.toMatch(/\.aip-narr > \.aip-step-ic\s*\{\s*color:\s*var\(--info\)/);
  });
});

describe("步骤列表：一条 1px 中性竖线、一行一个动作", () => {
  const css = src("./process.css");

  it("列表没有边框卡片、底色、下面的分隔线；左边一条 1px --separator 竖线（不是彩色）", () => {
    const steps = ruleOf(css, ".aip-steps") ?? "";
    expect(steps).not.toBe("");
    expect(steps).not.toMatch(/background|border-radius|border:|border-bottom/);
    const line = ruleOf(css, ".aip-steps::before") ?? "";
    expect(line).toMatch(/left:\s*7\.5px/);
    expect(line).toMatch(/width:\s*1px/);
    expect(line).toMatch(/background:\s*var\(--separator\)/);
    // 图标垫页面底色把线截开
    expect(ruleOf(css, ".aip-step-ic")).toMatch(/background:\s*var\(--bg-window\)/);
  });

  it("「交给 AI 的内容」不另开滚动区（每一行点开的 .aip-step-ctx 也一样）", () => {
    for (const selector of [".aip-ctx", ".aip-step-ctx"]) {
      const ctx = ruleOf(css, selector) ?? "";
      expect(ctx, selector).not.toBe("");
      expect(ctx, selector).not.toMatch(/max-height|overflow/);
    }
  });

  it("S05：点开的 .aip-step-ctx 没有灰底板、内边距，从文字那一列开始（上 4px、下 12px）；旧面板 .aip-ctx 留给没设计表格的工具和模型上下文", () => {
    const ctx = ruleOf(css, ".aip-step-ctx") ?? "";
    expect(ctx).toMatch(/margin:\s*var\(--sp-1\) 0 var\(--sp-3\) calc\(16px \+ var\(--sp-3\)\)/);
    expect(ctx).not.toMatch(/background|padding|border/);
    expect(ruleOf(css, ".aip-ctx.aip-step-ctx")).toBeNull();
    expect(ruleOf(css, ".aip-ctx")).toMatch(/background:\s*var\(--bg-inset\)/);
  });

  it("工具行根节点带 .aip-tool；15px 图标按工具种类；没有 onToggle（或没有页面）时整行静态、没有箭头；只有细读 / 查看截图那一行放缩略图", () => {
    const cases: [any, string][] = [
      [tool("search_segments", { query: "a" }, { count: 2 }), "lucide-layers"],
      [tool("get_segment_result", { segment_id: 1 }, {}), "lucide-panel-right"],
      [tool("get_segment_samples", { segment_id: 1 }, { count: 2 }), "lucide-panel-right"],
      [tool("search_screenshots_ocr", { query: "a" }, { count: 2 }), "lucide-text-search"],
      [tool("search_ai_image_meta", { query: "a" }, { count: 2 }), "lucide-image"],
      [tool("get_images", { ids: [1] }, { count: 1, frame_ids: [1] }), "lucide-images"],
      [tool("get_frame_text", { ids: [1] }, { count: 1, frames: [{ id: 1 }] }), "lucide-file-text"],
      [tool("update_todos", { items: [{ text: "x" }] }, { count: 1, items: [{ text: "x" }] }), "lucide-list"],
      [tool("use_skill", { name: "x" }, { name: "x" }), "lucide-puzzle"],
      [tool("mcp__srv__do", {}, { ok: true }), "lucide-plug"],
      [tool("something_new", {}, {}), "lucide-wrench"],
    ];
    for (const [part, icon] of cases) {
      const html = renderRow(rowOf(part));
      expect(html, part.type).toMatch(/^<div class="aip-step aip-tool" data-kind="\w+" data-status="done"><div class="aip-step-tog is-static">/);
      expect(html, part.type).toContain(`lucide ${icon}`);
      expect(html, part.type).toContain('width="15" height="15"');
      expect(html, part.type).not.toMatch(/<button|aria-expanded|aip-chev|lucide-chevron/);
      expect(html, part.type).not.toMatch(/aip-thumb|frame-thumbnail/);
    }
    expect(src("./TurnProcess.tsx")).toContain('className="aip-step aip-tool"');
    expect(css).not.toMatch(/\.aip-chev\b|\.aip-step-row\b|\.is-todo\b/);
  });

  it("没恢复的失败：三角图标 + 一句人话，没有校验器原句", () => {
    const part = { type: "tool-search_segments", toolCallId: "e1", state: "output-error", rawInput: { limit: 100 }, errorText: "Invalid input for search_segments: limit: Too big" };
    const html = renderRow(rowOf(part));
    expect(html).toContain('data-status="error"');
    expect(html).toContain("lucide-triangle-alert");
    expect(html).toContain('<div class="aip-step-ds is-error">参数不对，没有执行</div>');
    expect(html).not.toMatch(/Invalid input|Too big/);
  });

  it("不到 1 秒的步骤不写用时，≥1 秒写在右边 40px 的用时列", () => {
    const fast = renderRow(rowOf(tool("search_segments", {}, { count: 2, duration_ms: 300 })));
    expect(fast).toContain('<span class="aip-dur"></span>');
    expect(fast).not.toContain("<1");
    const slow = renderRow(rowOf(tool("search_segments", {}, { count: 2, duration_ms: 3_740 })));
    expect(slow).toContain('<span class="aip-dur">3 秒</span>');
    expect(ruleOf(css, ".aip-dur")).toMatch(/width:\s*40px;\s*text-align:\s*right/);
  });

  it("一句话 · 命中数：命中数是弱化色、前面一个不念的「·」", () => {
    const html = renderRow(rowOf(tool("search_segments", { query: "耳机" }, { count: 6 })));
    expect(html).toContain('<span class="aip-step-label">搜索动态「耳机」</span><span class="aip-step-detail"><span class="aip-d" aria-hidden="true">·</span>6 段</span>');
  });

  it("重试：「参数不对，已重试」+ 琥珀色 RotateCw；没有「重试 N 次」的 meta", () => {
    const [row] = rowsOf([
      { type: "tool-search_segments", toolCallId: "e2", state: "output-error", rawInput: { limit: 100 }, errorText: "Invalid input for search_segments: x" },
      tool("search_segments", { limit: 50 }, { count: 30 }),
    ]);
    const html = renderRow(row);
    expect(html).toMatch(/<div class="aip-retry-note"><svg[^>]*class="lucide lucide-rotate-cw"[^>]*>.*<\/svg>参数不对，已重试<\/div>/);
    expect(html).not.toMatch(/aip-retry"|重试 1 次/);
    expect(ruleOf(css, ".aip-retry-note > svg")).toMatch(/color:\s*var\(--warn\)/);
  });

  it("截图文字聚合那一行：三列关键词表（.aip-q 关键词、×n 只有多次才写、命中数；0 处整格变淡），没有引号", () => {
    const [row] = rowsOf([
      tool("search_screenshots_ocr", { query: "本周" }, { count: 20, total_count: 62 }),
      tool("search_screenshots_ocr", { query: "本周", app: "Figma" }, { count: 2, total_count: 2 }),
      tool("search_screenshots_ocr", { query: "占全部记录" }, { count: 0, total_count: 0 }),
      tool("search_screenshots_ocr", { query: "近7天" }, { count: 1, total_count: 1317 }),
    ]);
    const html = renderRow(row);
    expect(html).toContain('<span class="aip-step-label">在截图文字里搜了 4 次</span>');
    expect(html).toContain(
      '<div class="aip-qgrid"><span class="aip-qi"><span class="aip-q">近7天</span><span class="aip-qn">1,317</span></span>' +
        '<span class="aip-qi"><span class="aip-q">本周</span><span class="aip-qx">×2</span><span class="aip-qn">64</span></span>' +
        '<span class="aip-qi is-zero"><span class="aip-q">占全部记录</span><span class="aip-qn">0</span></span></div>',
    );
    expect(html).not.toContain("「");
    expect(ruleOf(css, ".aip-qgrid")).toMatch(/grid-template-columns:\s*repeat\(3, minmax\(0, 148px\)\)/);
  });

  it("计划：编号列表 .aip-plan（不标完成）", () => {
    const html = renderRow(rowOf(tool("update_todos", { items: [{ text: "核对", status: "completed" }, { text: "汇总" }] }, { count: 2, items: [{ text: "核对", status: "completed" }, { text: "汇总" }] })));
    expect(html).toContain('<span class="aip-step-label">定了 2 步计划</span>');
    expect(html).toContain('<ol class="aip-plan"><li>核对</li><li>汇总</li></ol>');
  });
});

describe("每一行「交给 AI 的内容」的开关（fix2 §8）", () => {
  const page = {
    evidence: { getFrame: () => undefined, collectFrames: () => {}, framesVersion: 0 },
    appName: (id: string | null) => id ?? "",
    nav: { openViewer: vi.fn(), openSegment: vi.fn() },
  } as unknown as AiPageValue;
  const toggled = (row: ProcessRow, open = false) => renderToStaticMarkup(h(ToolRow, { row, env: { ...rowEnv, page }, open, onToggle: () => {} }));

  it("有内容的行：整条头部是原生按钮（aria-expanded、提示「查看这次交给 AI 的内容」、14px 箭头紧跟命中数）；收着时没有内容区", () => {
    const html = toggled(rowOf(tool("search_segments", { query: "耳机" }, { count: 6, segments: [] })));
    expect(html).toMatch(
      /^<div class="aip-step aip-tool" data-kind="segSearch" data-status="done"><button type="button" class="aip-step-tog" aria-expanded="false" title="查看这次交给 AI 的内容"><span class="aip-step-ic">/,
    );
    expect(html).toMatch(/<span class="aip-step-detail"><span class="aip-d" aria-hidden="true">·<\/span>6 段<\/span><svg[^>]*class="lucide lucide-chevron-right aip-step-chev"/);
    // 图标、一句话、范围条 + 用时都在按钮里（整行可点）
    expect(html).toMatch(/<button[^>]*>[\s\S]*<span class="aip-step-end">[\s\S]*<\/span><\/button>/);
    expect(html).not.toContain("aip-step-ctx");
    expect(html).not.toContain("aria-controls");
    // 计划行、还在跑的行：静态的一条，没有箭头
    for (const row of [
      rowOf(tool("update_todos", { items: [{ text: "x" }] }, { count: 1, items: [{ text: "x" }] })),
      buildTurnModel([tool("search_segments", { query: "耳机" })], { running: true }).items[0] as ProcessRow,
    ]) {
      const html = toggled(row);
      expect(html).toContain('<div class="aip-step-tog is-static">');
      expect(html).not.toMatch(/<button[^>]*aip-step-tog|lucide-chevron/);
    }
  });

  it("点开：内容区就在这一行里（带名字的 group，id = 开关的 aria-controls），按钮里不套按钮；缩略图等附加内容在头部下面", () => {
    const row = rowOf(tool("get_frame_text", { ids: [1] }, { count: 0, frames: [] }));
    const html = toggled(row, true);
    const controls = html.match(/<button type="button" class="aip-step-tog" aria-expanded="true" aria-controls="([^"]+)">/)?.[1];
    expect(controls).toBeTruthy();
    // 展开时不再给「查看这次…」的提示
    expect(html).not.toContain('title="查看这次交给 AI 的内容"');
    expect(html).toContain(`<div class="aip-step-ctx" id="${controls}" role="group" aria-label="交给 AI 的内容">`);
    // 不再是灰底板（旧面板只在 RowTable 里给没设计表格的工具用）
    expect(html).not.toMatch(/class="aip-ctx[ "]/);
    // 里面是这一行的表：行、这一轮的 id、这一轮开始的时刻、动态标题表；状态由 ToolRow 记（收起再展开还在）
    expect(html).toContain(`<div class="stub-rowtable" data-row="${row.key}" data-turn="m1" data-started="null" data-segs="0" data-controlled="yes"></div>`);
    expect(html).toMatch(/data-open="true"/);
    // 按钮里没有别的按钮
    const button = html.match(/<button type="button" class="aip-step-tog"[\s\S]*?<\/button>/)?.[0] ?? "";
    expect(button.match(/<button/g)).toHaveLength(1);
    // 没有聚合入口
    expect(html).not.toContain("aip-given");
  });

  it("CSS：头部开关沿用三列网格；悬停底色从文字那一列开始（伪元素），箭头展开时转 90°（减弱动效不过渡）；焦点环只写 :focus-visible", () => {
    const css = src("./process.css");
    expect(css).toMatch(/\.aip-step-tog,\s*\.aip-cli-reason\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*16px minmax\(0, 1fr\) auto;/);
    expect(ruleOf(css, "button.aip-step-tog::before")).toMatch(/left:\s*calc\(16px \+ var\(--sp-3\) - var\(--sp-1\)\)/);
    expect(ruleOf(css, "button.aip-step-tog::before")).toMatch(/background:\s*var\(--bg-hover\)/);
    expect(ruleOf(css, '.aip-step-tog[aria-expanded="true"] .aip-step-chev')).toMatch(/transform:\s*rotate\(90deg\)/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*button\.aip-step-tog::before,\s*\.aip-step-chev\s*\{\s*transition:\s*none;/);
    expect(css).toMatch(/:is\([^)]*\.aip-step-tog[^)]*\):focus-visible\s*\{/);
    expect(css).not.toMatch(/\.aip-step-tog[^{,]*:focus(?!-visible)/);
    // 焦点环画在 ::before 上（从文字那一列开始）：按钮自己的 inset 环左边会被垫底色的图标、最后一行的遮尾盖住（复核 F9）
    expect(ruleOf(css, "button.aip-step-tog:focus-visible")).toMatch(/box-shadow:\s*none/);
    const ring = ruleOf(css, "button.aip-step-tog:focus-visible::before");
    expect(ring).toMatch(/opacity:\s*1/);
    expect(ring).toMatch(/box-shadow:\s*inset 0 0 0 1px var\(--ring\), 0 0 0 3px var\(--accent-soft\)/);
    expect(ring).toMatch(/background:\s*transparent/);
    // 遮尾（最后一行点开时盖住竖线的 16px 条）和图标都在 ::before 的左边之外：环不会被盖住
    expect(ruleOf(css, ".aip-steps > .aip-step:last-child[data-open]::after")).toMatch(/width:\s*16px/);
    // 没有聚合入口的样式
    expect(css).not.toMatch(/\.aip-given/);
  });
});

describe("展开后头部下面不再画表里已有的（S05：关键词表、缩略图条、「已重试」小注、没恢复的失败那句）", () => {
  const T0 = new Date(2026, 10, 14, 16, 55, 15).getTime();
  const frame1: FrameRow = { id: 1, capturedAt: T0, absPath: "/f/1.jpg", appId: "chrome.exe", ocrText: null, deviceId: "d", starred: false, note: null, ocrRegions: null, fileSize: 1 };
  const page = {
    evidence: { getFrame: (id: number) => (id === 1 ? frame1 : undefined), collectFrames: () => {}, framesVersion: 0 },
    appName: (id: string | null) => id ?? "",
    nav: { openViewer: vi.fn(), openSegment: vi.fn() },
  } as unknown as AiPageValue;
  const render = (row: ProcessRow, open: boolean) => renderToStaticMarkup(h(ToolRow, { row, env: { ...rowEnv, page }, open, onToggle: () => {} }));
  /** 头部下面那一块（.aip-step-sub）；没有时空串 */
  const subOf = (html: string) => html.match(/<div class="aip-step-sub">[\s\S]*?(?=<div class="aip-step-ctx"|$)/)?.[0] ?? "";

  it("截图文字整轮聚合 + 重试：收起时有关键词表和「已重试」，展开时都没有（表里有按词视图、caption 里有重试）", () => {
    const [row] = rowsOf([
      { type: "tool-search_screenshots_ocr", toolCallId: "x0", state: "output-error", rawInput: { query: "本周", limit: 500 }, errorText: "Invalid input for search_screenshots_ocr: limit: Too big" },
      tool("search_screenshots_ocr", { query: "本周" }, { count: 20, total_count: 62 }),
      tool("search_screenshots_ocr", { query: "近7天" }, { count: 1, total_count: 1317 }),
    ]);
    expect(row.queries?.length).toBe(2);
    expect(row.retry).toBeTruthy();
    const closed = render(row, false);
    expect(closed).toContain('class="aip-qgrid"');
    expect(closed).toContain('class="aip-retry-note"');
    const opened = render(row, true);
    expect(opened).toContain("stub-rowtable");
    expect(opened).not.toMatch(/aip-qgrid|aip-retry-note|aip-step-ds/);
    expect(opened).not.toContain('class="aip-step-sub"');
  });

  it("细读：收起时有 64×36 缩略图条，展开时没有", () => {
    frameStatusStore.set({ key: "k", map: new Map([[1, "ok"]]) });
    try {
      const row = rowOf(tool("get_frame_text", { ids: [1] }, { count: 1, frames: [{ id: 1, time_local: "2026-11-14 16:55:15" }] }));
      expect(render(row, false)).toContain('class="aip-thumbs"');
      const opened = render(row, true);
      expect(opened).toContain("stub-rowtable");
      expect(opened).not.toMatch(/aip-thumbs|aip-thumb\b/);
    } finally {
      frameStatusStore.set({ key: null, map: new Map() });
    }
  });

  it("没恢复的失败：收起时头部下面一句人话，展开时那句不画（只在表的「结果」格出现一次）", () => {
    const row = rowOf({ type: "tool-search_segments", toolCallId: "e9", state: "output-error", rawInput: { limit: 100 }, errorText: "Invalid input for search_segments: limit: Too big" });
    expect(subOf(render(row, false))).toContain('<div class="aip-step-ds is-error">参数不对，没有执行</div>');
    const opened = render(row, true);
    expect(opened).toContain("stub-rowtable");
    expect(opened).not.toContain("aip-step-ds");
  });

  it("计划、子代理、生成图照旧画在头部下面（它们不是开关，也不进表）", () => {
    const plan = rowOf(tool("update_todos", { items: [{ text: "核对" }] }, { count: 1, items: [{ text: "核对" }] }));
    expect(render(plan, true)).toContain('<ol class="aip-plan"><li>核对</li></ol>');
  });
});

describe("细读那一行的缩略图", () => {
  const T0 = new Date(2026, 10, 14, 16, 55, 15).getTime();
  const frameRow = (id: number, appId: string | null): FrameRow => ({
    id,
    capturedAt: T0 + (id - 1) * 60_000,
    absPath: `/f/${id}.jpg`,
    appId,
    ocrText: null,
    deviceId: "d",
    starred: false,
    note: null,
    ocrRegions: null,
    fileSize: 1,
  });
  const cache = new Map<number, FrameRow>([
    [1, frameRow(1, "chrome.exe")],
    [2, frameRow(2, null)],
  ]);
  const page = {
    evidence: { getFrame: (id: number) => cache.get(id), collectFrames: () => {}, framesVersion: 0 },
    appName: (id: string | null) => (id === "chrome.exe" ? "Google Chrome" : "未知"),
    nav: { openViewer: vi.fn() },
  } as unknown as AiPageValue;

  it("64×36、守卫放行的才放（确认中留占位，排除 / 删掉的不放）；引用的带珊瑚钉；读屏只写「截图 时刻 · 应用」", () => {
    frameStatusStore.set({ key: "k", map: new Map([[1, "ok"], [2, "ok"], [4, "deleted"]]) });
    try {
      const row = rowOf(tool("get_frame_text", { ids: [1, 2, 3, 4] }, { count: 4, frames: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }] }));
      const html = renderRow(row, { page, cited: new Set([2]) });
      expect((html.match(/<button type="button" class="aip-thumb/g) ?? []).length).toBe(2);
      expect(html).toMatch(/<button type="button" class="aip-thumb" aria-label="截图 [^"]*16:55 · Google Chrome" title="截图 [^"]*16:55 · Google Chrome">/);
      // 没有应用 id：不写「未知」
      expect(html).toMatch(/<button type="button" class="aip-thumb is-cited" aria-label="截图 [^"·]*16:56" title="截图 [^"·]*16:56">/);
      expect(html).not.toContain("未知");
      expect(html).toContain('<span class="aip-thumb is-pending" aria-hidden="true"></span>');
      expect(html).toContain("frame-thumbnail");
      expect(html).toContain("ai-shot");
      const css = src("./process.css");
      expect(ruleOf(css, ".aip-thumb")).toMatch(/width:\s*64px;\s*height:\s*36px/);
      expect(ruleOf(css, ".aip-thumb.is-cited::after")).toMatch(/background:\s*var\(--pin\)/);
    } finally {
      frameStatusStore.set({ key: null, map: new Map() });
    }
  });
});

describe("范围条（A 的 RangeBar；这里只看传过去的 ranges / ticks）", () => {
  const at = (h: number, m: number, d = 14) => new Date(2026, 10, d, h, m).getTime();
  // 时间带的轴：11/14 一整天
  const axis = { width: 704, window: { start: at(0, 0), end: at(0, 0, 15) } } as unknown as TimeAxis;

  it("有轴才画；刻度的时刻先用工具结果的、再查证据缓存，都没有的不画；被正文引用的标出来", () => {
    const row = rowOf(
      tool("get_frame_text", { ids: [1, 2, 3] }, { count: 3, frames: [{ id: 1, time_local: "2026-11-14 16:55:00" }, { id: 2 }, { id: 3 }] }),
    );
    expect(renderRow(row)).not.toContain("aip-rb");
    const html = renderRow(row, { axis, cited: new Set([1]), timeOf: (id: number) => (id === 2 ? at(17, 25) : null) });
    expect(html).toContain(`<span class="aip-rb" data-ranges="[]" data-ticks="[[${at(16, 55)},true],[${at(17, 25)},false]]"></span>`);
    // 范围条在用时那一列前面
    expect(html).toMatch(/<span class="aip-step-end"><span class="aip-rb"[^>]*><\/span><span class="aip-dur">/);
  });

  it("没有时间段、没有帧的行（技能、外部 MCP、计划）不画", () => {
    expect(renderRow(rowOf(tool("use_skill", { name: "x" }, { name: "x" })), { axis })).not.toContain("aip-rb");
    expect(renderRow(rowOf(tool("update_todos", { items: [] }, { count: 0, items: [] })), { axis })).not.toContain("aip-rb");
  });

  it("这一行的时间段 / 帧全在时间带的范围外：不画（只剩空轨没有信息量，R28）；有一段落进来就画", () => {
    const outside = rowOf(tool("get_frame_text", { ids: [1] }, { count: 1, frames: [{ id: 1, time_local: "2026-11-12 10:00:00" }] }));
    expect(renderRow(outside, { axis })).not.toContain("aip-rb");
    const ranged = rowOf(tool("search_segments", { start_local: "2026-11-09 00:00", end_local: "2026-11-12 00:00" }, { count: 2 }));
    expect(ranged.ranges.length).toBeGreaterThan(0);
    expect(renderRow(ranged, { axis })).not.toContain("aip-rb");
    const overlapping = rowOf(tool("search_segments", { start_local: "2026-11-13 00:00", end_local: "2026-11-14 12:00" }, { count: 2 }));
    expect(renderRow(overlapping, { axis })).toContain("aip-rb");
  });

  it("窄栏（容器 ≤480px）只留用时", () => {
    expect(src("./process.css")).toMatch(/@container ai-main \(max-width: 480px\)\s*\{\s*\.aip-step-end \.aip-rb\s*\{\s*display:\s*none;/);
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
  it("过程区没有调用日志、原始调用、JSON", () => {
    const tp = src("./TurnProcess.tsx");
    // 注释里会提到它们被删了，只看代码里的 t("…") 和组件
    expect(tp).not.toMatch(/t\("(?:调用日志 ›|全部原始调用 ›|收起原始调用|原始调用)"\)/);
    expect(tp).not.toMatch(/\bRawCall\b|\bopenCallLog\b|aip-raw-toggle|aip-steps-foot|JSON\.stringify/);
    // 列表末尾聚合的「看交给 AI 的内容」面板删掉了（fix2 §8：每一行自己点开），每一行的内容里也没有 JSON
    expect(existsSync(new URL("./GivenPanel.tsx", import.meta.url))).toBe(false);
    expect(src("./StepContext.tsx")).not.toMatch(/JSON\.stringify|<pre\b/);
    expect(tp).not.toMatch(/\bGivenEntry\b|\bGivenPanel\b|aip-given/);
    expect(existsSync(new URL("./StepRaw.tsx", import.meta.url))).toBe(false);
    expect(src("./process.css")).not.toMatch(/\.aip-raw|\.aip-steps-foot|\.aip-link\b/);
  });

  it("隐私遮挡用 .aip-tool 认工具步骤，工具行的根节点带这个类；关键词表的关键词是 .aip-q", () => {
    expect(src("./TurnProcess.tsx")).toContain('className="aip-step aip-tool"');
    const privacy = src("../../privacy.css");
    expect(privacy).toContain(".aip-tool .aip-step-label");
    expect(privacy).toMatch(/\.aip-q\b/);
    expect(privacy).not.toMatch(/aip-raw/);
  });
});

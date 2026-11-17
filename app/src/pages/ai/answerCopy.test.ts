/**
 * 回答周围的文案和格式（复查修的几处）：英文的单复数、工具没能启动那一轮的页脚、
 * 日期按界面语言写、应用首字母的字号、首页只留问候 + 副标题 + 输入框 + 快捷任务、输入框拖图片时的高亮。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi, afterEach } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

const i18n = await import("../../i18n");
const { buildTurnModel, presentTool, presentGroup, summarizeTurn, toolSummaryText } = await import("./toolPresenter");
const { isNoAnswerTurn } = await import("./AnswerFooter");
const { AppGlyph, evidenceRange, evidenceStamp, frameStamp } = await import("./EvidencePreview");
const { fmtSpan, fmtWhen } = await import("./SourcesPanel");
const { default: ASIDE_EN } = await import("./strings/aside");
const { default: COMPOSER_EN } = await import("./strings/composer");

afterEach(() => i18n.setLangPref("zh"));

let seq = 0;
const tool = (name: string, input: any = {}, output?: any) => ({
  type: `tool-${name}`,
  toolCallId: `c${++seq}`,
  state: output === undefined ? "input-available" : "output-available",
  input,
  ...(output === undefined ? {} : { output }),
});
const done = (parts: any[]) => buildTurnModel(parts, { running: false });

describe("英文：数到 1 用单数", () => {
  it("过程行的摘要", () => {
    i18n.setLangPref("en");
    expect(summarizeTurn(done([tool("get_segment_result", { segment_id: 3 }, { title: "x" })]))).toBe("Opened 1 Moment");
    expect(summarizeTurn(done([tool("search_segments", {}, { count: 1 })]))).toBe("Checked 1 Moment");
    expect(summarizeTurn(done([tool("get_images", { ids: [1] }, { count: 1 })]))).toBe("Looked at 1 screenshot");
    expect(summarizeTurn(done([tool("get_frame_text", { ids: [1] }, { count: 1 })]))).toBe("Read 1 screenshot closely");
    expect(summarizeTurn(done([tool("search_screenshots_ocr", { query: "x" }, { count: 1 })]))).toBe("Found 1 match in screenshot text");
    expect(summarizeTurn(done([tool("generate_image", {}, { count: 1, images: [] })]))).toBe("Generated 1 image");
    expect(summarizeTurn(done([tool("mcp__srv__do", {}, { ok: true })]))).toBe("Used an external tool once");
    // 多个照旧是复数
    expect(summarizeTurn(done([tool("search_segments", {}, { count: 4 }), tool("search_segments", {}, { count: 2 })]))).toBe("Checked 6 Moments");
    expect(summarizeTurn(done([tool("get_images", { ids: [1, 2] }, { count: 2 })]))).toBe("Looked at 2 screenshots");
  });

  it("步骤里的命中数、进行中的说法、合并的一行、工具调用的一句摘要", () => {
    i18n.setLangPref("en");
    expect(presentTool("get_segment_samples", { segment_id: 1 }, { count: 1 }).detail).toBe("1 screenshot");
    expect(presentTool("get_segment_samples", { segment_id: 1 }, { count: 3 }).detail).toBe("3 screenshots");
    expect(presentTool("get_images", { ids: [9] }, undefined).running).toBe("Looking at 1 screenshot");
    const frames = [1, 2, 3].map(() => {
      const part = tool("get_frame_text", { ids: [1] }, { count: 0 });
      return { kind: "frameText", label: "", part } as any;
    });
    frames[0].part.output.count = 1;
    expect(presentGroup(frames).label).toBe("Read text in 1 screenshot");
    expect(toolSummaryText(tool("get_frame_text", { ids: [5] }, { count: 1 }))).toBe("#5 · 1 frame");
    expect(toolSummaryText(tool("update_todos", { items: [{}] }, { count: 1 }))).toBe("1 item");
  });

  it("中文不受影响", () => {
    expect(summarizeTurn(done([tool("get_segment_result", { segment_id: 3 }, { title: "x" })]))).toBe("打开了 1 段动态");
    expect(summarizeTurn(done([tool("get_images", { ids: [1] }, { count: 1 })]))).toBe("看了 1 张截图");
  });
});

describe("右栏「来源」的空态有英文", () => {
  it("还没有回答时多一句；「今天还没录到内容」挪到了输入框的词典", () => {
    expect(ASIDE_EN["还没有回答。提问后，回答用到的截图、动态和网页会列在这里"]).toBeTruthy();
    expect(COMPOSER_EN["今天还没录到内容"]).toBeTruthy();
  });

  it("「将带上：…」那一行不放离开 AI 页的链接（离开会丢掉还没发出的 chip 和上下文卡）", () => {
    const source = readFileSync(new URL("./ComposerNotices.tsx", import.meta.url), "utf8");
    expect(source).not.toMatch(/openSettings|nav\.open/);
  });
});

describe("工具没能启动、没有回答的那一轮：页脚不出（只留过程行的「重试 ›」）", () => {
  it("isNoAnswerTurn", () => {
    const off = { metadata: { providerType: "codex-cli", cliTools: "off", cliToolsReason: "mcp_start_failed" }, parts: [{ type: "step-start" }] };
    expect(isNoAnswerTurn([off])).toBe(true);
    // 有字的、工具照常的、API 模型的：照常出页脚
    expect(isNoAnswerTurn([{ ...off, parts: [{ type: "text", text: "答案" }] }])).toBe(false);
    expect(isNoAnswerTurn([{ metadata: { providerType: "claude-cli", cliTools: "on" }, parts: [] }])).toBe(false);
    expect(isNoAnswerTurn([{ metadata: { providerType: "openai" }, parts: [] }])).toBe(false);
    expect(isNoAnswerTurn([])).toBe(false);
  });
});

describe("日期按界面语言写：中文「3/4」，英文「Mar 4」（纯数字的 3/4 在很多地方读成 4 月 3 日）", () => {
  const now = new Date(2026, 10, 16, 15, 0).getTime();
  const march4 = new Date(2026, 2, 4, 14, 41).getTime();
  const lastYear = new Date(2025, 2, 4, 9, 5).getTime();

  it("中文", () => {
    expect(evidenceStamp(march4, now)).toBe("3/4 14:41");
    expect(evidenceStamp(lastYear, now)).toBe("2025/3/4 09:05");
    expect(frameStamp(march4)).toBe("3/4 14:41");
    expect(fmtWhen(march4, now)).toBe("3/4 14:41");
    // 今天的只写时刻
    expect(evidenceStamp(now - 60_000, now)).toBe("14:59");
  });

  it("英文：证据 chip、来源条、右栏「来源」同一种写法", () => {
    i18n.setLangPref("en");
    const date = new Intl.DateTimeFormat(navigator.language?.toLowerCase().startsWith("en") ? navigator.language : "en-US", { month: "short", day: "numeric" }).format(march4);
    expect(date).toMatch(/Mar/);
    expect(evidenceStamp(march4, now)).toBe(`${date} 14:41`);
    expect(frameStamp(march4)).toBe(`${date} 14:41`);
    expect(evidenceRange(march4, march4 + 3_600_000, now)).toBe(`${date} 14:41–15:41`);
    expect(fmtWhen(march4, now)).toBe(`${date} 14:41`);
    expect(fmtSpan(march4, march4 + 60_000, now)).toBe(`${date} 14:41–14:42`);
    expect(evidenceStamp(lastYear, now)).toMatch(/Mar.*2025.* 09:05$/);
    expect(evidenceStamp(march4, now)).not.toMatch(/^3\/4/);
  });
});

describe("应用首字母：中文小字不小于 12px", () => {
  it("没有图标：16px 写首字母，更小的用中性的窗口图标", () => {
    const big = AppGlyph({ name: "微信", size: 16 }) as any;
    expect(big.props.className).toContain("aim-appic-letter");
    expect(big.props.children).toBe("微");
    const small = AppGlyph({ name: "微信", size: 12 }) as any;
    expect(small.props.className).toContain("aim-appic-generic");
    expect(small.props.children).toBeUndefined();
  });

  it("首字母方块的字号是 --fs-3（12px），不是 --fs-1 / --fs-2", () => {
    const css = readFileSync(new URL("./answer.css", import.meta.url), "utf8");
    const rule = /\.aim-appic-letter\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/font-size:\s*var\(--fs-3\)/);
  });
});

describe("首页和输入框", () => {
  it("首页只留问候 + 副标题、输入框和快捷任务：没有 MCP 审批那句", () => {
    const source = readFileSync(new URL("./AiHome.tsx", import.meta.url), "utf8");
    expect(source).not.toContain("aih-actnote");
    expect(source).not.toContain("会先等你点「允许」");
    expect(source).toContain("aih-lede");
  });

  it("拖图片进输入框时有高亮：页面 CSS 不分层，要自己给 data-dragging 写颜色（用中性令牌，不用强调色）", () => {
    const css = readFileSync(new URL("./ai.css", import.meta.url), "utf8");
    const rule = /\.ai-main \.aui-composer-shell\[data-dragging="true"\]\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/border-color:\s*var\(--/);
    expect(rule).toMatch(/background:\s*var\(--/);
    expect(rule).not.toMatch(/accent|ring|#|rgb/);
  });
});

describe("正文大图、表格、来源块、对比图的新文案都有英文", () => {
  it("编号、表格折叠、来源块、对比图", () => {
    i18n.setLangPref("en");
    expect(i18n.tf("图 {n}", { n: 1 })).toBe("Fig. 1");
    expect(i18n.tf("图 {list}", { list: `4–5` })).toBe("Figs. 4–5");
    expect(i18n.tf("显示全部 {n} 行", { n: 12 })).toBe("Show all 12 rows");
    expect(i18n.tf("只显示前 {n} 行", { n: 10 })).toBe("Show first 10 rows");
    expect(i18n.tf("还有 {n} 张 · 逐张查看", { n: 2 })).toBe("2 more · View one by one");
    expect(i18n.tf("细条 = {range}", { range: "last week" })).toBe("Thin bars = last week");
    expect(i18n.tf("比 {range} 多 {d}", { range: "last week", d: "1h" })).toBe("1h more than last week");
    const keys = [
      "打开大图",
      "本段引用的截图",
      "截图读不出来",
      "这段动态的标题不显示",
      "新增",
      "持平",
      "上一段时间",
      "网页记录",
      "截图",
      "本回答的来源",
      "{range}：{d}",
      "图 {n} · 截图 {time} · {app}",
      "图 {n} · 截图 {time}",
      "和 {range} 持平",
      "比 {range} 少 {d}",
    ];
    for (const k of keys) {
      const en = i18n.t(k);
      expect(en, k).not.toBe(k);
      expect(en, k).not.toMatch(/[一-鿿]/);
    }
  });
});

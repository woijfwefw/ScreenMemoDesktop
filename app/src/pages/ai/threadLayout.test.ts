/**
 * 线程 / 输入框 / 附件的布局契约（Thread.tsx、Attachments.tsx 只有类名，布局全在 ai.css）：
 * 这些规则少一条，对话就不滚、输入框无限长高还带拖拽手柄、消息从输入框底下透出来……静态渲染看不出来，这里直接查 CSS 和源码。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** 读文件并去掉 /* … *\/ 注释（CSS 注释、JS 块注释、JSX 的 {/* … *\/}），只查真正生效的代码 */
const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const css = source("./ai.css");
const theme = source("../../theme.css");
const thread = source("./Thread.tsx");
const attachments = source("./Attachments.tsx");
const page = source("../Ai.tsx");

// 要查「不能出现」的字样：拼出来，免得这个测试文件自己就含着它们（全仓的守卫测试会扫源码）
const glue = (...parts: string[]) => parts.join("");
const OLD_KIT = new RegExp(glue("be", "ui"), "i");
const LAYER = new RegExp(glue("@", "layer"));
const VENDORED_IMPORT = new RegExp(glue("from \"@", "/"));

/** 选择器完全相同的那条规则的声明（多条同名的拼起来） */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = [...css.matchAll(new RegExp(`(?:^|[}\\n])\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))].map((m) => m[1]);
  expect(found.length, `ai.css 里没有 ${selector}`).toBeGreaterThan(0);
  return found.join(";");
}

describe("线程布局（ai.css）", () => {
  it("根和视口：视口在剩余高度里自己纵向滚，滚动条常驻；底色不透明且随内容滚", () => {
    expect(rule(".aui-thread-root")).toMatch(/display:\s*flex/);
    expect(rule(".aui-thread-root")).toMatch(/flex-direction:\s*column/);
    const vp = rule(".aui-thread-viewport");
    expect(vp).toMatch(/overflow-y:\s*scroll/);
    expect(vp).toMatch(/flex:\s*1 1 0%/);
    expect(vp).toMatch(/min-height:\s*0/);
    expect(vp).toMatch(/background:\s*var\(--bg-window\)\s+local/);
  });

  it("正文栏至少和视口一样高；消息组之间 --sp-6，没消息时不占位", () => {
    expect(rule(".aui-thread-col")).toMatch(/flex:\s*1 1 0%/);
    expect(rule(".aui-thread-messages")).toMatch(/row-gap:\s*var\(--sp-6\)/);
    expect(rule(".aui-thread-messages:empty")).toMatch(/display:\s*none/);
  });

  it("输入框区：有对话时吸底（sticky），底色不透明，消息从它底下滚过时不透出来", () => {
    const footer = rule(".aui-thread-viewport-footer");
    expect(footer).toMatch(/background:\s*var\(--bg-window\)/);
    expect(footer).not.toMatch(/border-radius/);
    const docked = rule(".aui-thread-viewport-footer.is-docked");
    expect(docked).toMatch(/position:\s*sticky/);
    expect(docked).toMatch(/bottom:\s*0/);
    expect(docked).toMatch(/margin-top:\s*auto/);
    // 消息里带 z-index 的东西（过程步骤图标 z-index:1）不能画到输入框上面：
    // 消息组自成层叠上下文（isolation），吸底的输入框区再明确压在上面（z-index ≥ 1）
    expect(rule(".aui-thread-messages")).toMatch(/isolation:\s*isolate/);
    const z = /z-index:\s*(\d+)/.exec(docked)?.[1];
    expect(Number(z), "is-docked 的 z-index").toBeGreaterThanOrEqual(1);
    // 回到底部：在底部时 disabled，藏起来但占位
    expect(rule(".aui-thread-scroll-to-bottom:disabled")).toMatch(/visibility:\s*hidden/);
  });

  it("输入框外框：cursor:text（focusPolicy 靠它认输入框外壳）；拖图片进来时虚线", () => {
    const shell = rule(".aui-composer-shell");
    expect(shell).toMatch(/cursor:\s*text/);
    expect(shell).toMatch(/display:\s*flex/);
    expect(shell).toMatch(/border:\s*1px solid/);
    expect(rule('.ai-main .aui-composer-shell[data-dragging="true"]')).toMatch(/border-style:\s*dashed/);
  });

  it("输入行：最多 40% 视口高、不给拖拽手柄；占位文字不透明混色（不叠半透明）", () => {
    const input = rule(".aui-composer-input");
    expect(input).toMatch(/max-height:\s*40vh/);
    expect(input).toMatch(/resize:\s*none/);
    expect(input).toMatch(/min-height:\s*40px/);
    expect(rule(".aui-composer-input::placeholder")).toMatch(/color-mix\(in srgb, var\(--text-muted\) 60%, var\(--bg-surface\)\)/);
  });

  it("附件：56px、16px 圆角的缩略图，单张图在消息里放大到 96px；输入框里的附件行横向滚、空时不占位", () => {
    const tile = rule(".aui-attachment-tile");
    expect(tile).toMatch(/width:\s*56px/);
    expect(tile).toMatch(/height:\s*56px/);
    expect(tile).toMatch(/border-radius:\s*16px/);
    expect(rule(".aui-attachment-root-message:only-child > .aui-attachment-tile")).toMatch(/width:\s*96px/);
    expect(rule(".aui-composer-attachments")).toMatch(/overflow-x:\s*auto/);
    expect(rule(".aui-composer-attachments:empty")).toMatch(/display:\s*none/);
    // 上传中 / 失败的遮罩：不用模糊滤镜
    expect(rule(".aui-attachment-tile-overlay")).not.toMatch(/filter/);
  });

  it("移除按钮：20px 圆钮压在缩略图右上角（套件描边款，底色不透明）", () => {
    const remove = rule(".aui-attachment-tile-remove.ui-iconbtn");
    expect(remove).toMatch(/position:\s*absolute/);
    expect(remove).toMatch(/width:\s*20px/);
    expect(attachments).toMatch(/className="aui-attachment-tile-remove"[\s\S]{0,120}variant="outline"/);
  });

  it("移除按钮的热区不伸进缩略图中间：点缩略图正中是看大图，不是删附件", () => {
    // 按 CSS 算一遍几何（缩略图坐标系，左上角为原点，从左往右书写；尾 = 右）
    const tokens = Object.fromEntries([...theme.matchAll(/(--sp-[\w]+):\s*(-?[\d.]+)px/g)].map((m) => [m[1], Number(m[2])]));
    const decl = (body: string, prop: string) => {
      const m = new RegExp(`(?<![\\w-])${prop}:\\s*([^;]+);`).exec(body);
      return m ? m[1].trim() : undefined;
    };
    const px = (value: string | undefined): number => {
      if (value === undefined) return NaN;
      const v = /^var\((--[\w-]+)\)$/.exec(value);
      if (v) return tokens[v[1]] ?? NaN;
      if (value === "0") return 0;
      const n = /^(-?[\d.]+)px$/.exec(value);
      return n ? Number(n[1]) : NaN;
    };
    const tile = rule(".aui-attachment-tile");
    const size = px(decl(tile, "width"));
    expect(size).toBe(56);
    const button = rule(".aui-attachment-tile-remove.ui-iconbtn");
    const top = px(decl(button, "top"));
    const end = px(decl(button, "inset-inline-end"));
    const w = px(decl(button, "width"));
    const hgt = px(decl(button, "height"));
    const slop = rule(".aui-attachment-tile-remove::after");
    expect(slop).toMatch(/position:\s*absolute/);
    // 不许用一把 inset 四周都放大（那正是把中间盖住的写法）
    expect(decl(slop, "inset")).toBeUndefined();
    const out = (prop: string) => -px(decl(slop, prop));
    const hit = {
      left: size - end - w - out("inset-inline-start"),
      right: size - end + out("inset-inline-end"),
      top: top - out("inset-block-start"),
      bottom: top + hgt + out("inset-block-end"),
    };
    for (const [k, v] of Object.entries(hit)) expect(Number.isFinite(v), k).toBe(true);
    const centre = size / 2;
    // 热区整个落在中心线的右上方（两条中心线都不越过），正中点一定点到缩略图本身
    expect(hit.left, "热区左边").toBeGreaterThan(centre);
    expect(hit.bottom, "热区下边").toBeLessThan(centre);
    // 往外放大的那两边确实比按钮本身大（热区没被顺手删掉）
    expect(hit.right - hit.left).toBeGreaterThan(w);
    expect(hit.bottom - hit.top).toBeGreaterThan(hgt);
  });

  it("整个 AI 页的元素基线是零优先级（任何类名规则都压得住），不分层", () => {
    expect(css).toMatch(/:where\(\.ai-page\) :where\(button, input, optgroup, select, textarea\)/);
    expect(css).toMatch(/:where\(\.ai-page\) :where\(ol, ul, menu\) \{[^}]*list-style:\s*none/);
    expect(css).not.toMatch(LAYER);
    expect(css).not.toMatch(OLD_KIT);
  });

  it("CSS 里没有 transform / filter（字不进变换层；遮罩不模糊）", () => {
    expect(css).not.toMatch(/(?<![\w-])(transform|filter|backdrop-filter)\s*:/);
  });
});

describe("DOM 约定（页面 CSS、DOM 查询、隐私遮挡、测试按这些名字找）", () => {
  it("Thread.tsx 保留视口 / 消息组 / 外框的 data-slot 和类名", () => {
    for (const s of [
      'data-slot="aui_thread-viewport"',
      'data-slot="aui_message-group"',
      'data-slot="aui_composer-shell"',
      '"aui-root aui-thread-root"',
      '"aui-thread-col"',
      '"aui-thread-empty"',
      '"aui-thread-viewport-footer"',
      '"aui-composer-root"',
      '"aui-composer-shell"',
      '"aui-composer-input"',
      '"aui-composer-action-wrapper"',
      '"aui-composer-send"',
      '"aui-composer-cancel"',
      '"aui-thread-scroll-to-bottom"',
    ]) {
      expect(thread, s).toContain(s);
    }
    // 切到的对话还在取历史时有一行读屏能收到的状态
    expect(thread).toMatch(/role="status" className="aui-thread-loading"/);
  });

  it("附件大图（Lightbox）是缩略图按钮的兄弟，不嵌在按钮里；文件名提示挂隐私类名", () => {
    const button = attachments.indexOf("<button");
    const buttonEnd = attachments.indexOf("</button>", button);
    const lightbox = attachments.indexOf("<Lightbox");
    expect(button).toBeGreaterThan(0);
    expect(lightbox).toBeGreaterThan(buttonEnd);
    expect(attachments).toContain('className="aui-attachment-tooltip"');
    expect(attachments).toContain('className="aui-attachment-preview"');
    expect(attachments).toContain('aria-haspopup="dialog"');
  });

  it("AI 页：不再挂作用域 reset 的类；document 上的 Esc / 快捷键处理先看套件浮层栈", () => {
    expect(page).toContain('className="ai-page"');
    expect(page).not.toMatch(OLD_KIT);
    expect(page).not.toMatch(VENDORED_IMPORT);
    expect(page).toMatch(/import \{ layerStack \} from "\.\.\/ui\/layers"/);
    const handler = /const onKey = \(event: KeyboardEvent\) => \{([\s\S]*?)if \(event\.key === "Escape"\)/.exec(page)?.[1] ?? "";
    expect(handler).toMatch(/layerStack\.size\(\) > 0\) return/);
    // 编辑并重发：提示里保留「会删除此后的对话」的完整提醒
    expect(page).toContain('hint={t("编辑并重新发送（会删除此后的对话）")}');
    // MCP 传输下拉不包在 <label> 里，名字指向这一行的标签文字（Skills/MCP 管理卡已从 Ai.tsx 搬到 AiIntegrations.tsx）
    const integrations = source("./AiIntegrations.tsx");
    expect(integrations).toMatch(/<div className="ai-integration-row">\s*<span id=\{transportLabelId\}>/);
    expect(integrations).toMatch(/labelledBy=\{transportLabelId\}/);
  });
});

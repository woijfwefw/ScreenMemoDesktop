/**
 * 隐私遮挡（privacy.ts + privacy.css）：开关的存取与订阅、<html data-privacy>、原生 title 气泡的收起与放回，
 * 以及样式表的约定（全部挂在 :root[data-privacy="on"] 下、该糊的都在、要保留的应用名 / 图标不被误伤）。
 * node 环境：localStorage / document / window / MutationObserver 都是测试里打的桩。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type PrivacyModule = typeof import("./privacy");

/* ---------------- 桩 ---------------- */

const store = new Map<string, string>();
let storageThrows = false;
const fakeStorage = {
  getItem: (key: string) => {
    if (storageThrows) throw new Error("SecurityError");
    return store.get(key) ?? null;
  },
  setItem: (key: string, value: string) => {
    if (storageThrows) throw new Error("QuotaExceededError");
    store.set(key, String(value));
  },
  removeItem: (key: string) => void store.delete(key),
};

/** 假元素：priv = 这个元素在不在 PRIVATE_TITLE_SELECTORS 名单里 */
class FakeEl {
  nodeType = 1;
  attrs = new Map<string, string>();
  constructor(
    public priv: boolean,
    title: string | null,
    public children: FakeEl[] = [],
  ) {
    if (title != null) this.attrs.set("title", title);
  }
  getAttribute(n: string) {
    return this.attrs.get(n) ?? null;
  }
  setAttribute(n: string, v: string) {
    this.attrs.set(n, String(v));
  }
  removeAttribute(n: string) {
    this.attrs.delete(n);
  }
  hasAttribute(n: string) {
    return this.attrs.has(n);
  }
  matches(sel: string) {
    return matchSel(this, sel);
  }
  querySelectorAll(sel: string) {
    const out: FakeEl[] = [];
    const walk = (e: FakeEl) =>
      e.children.forEach((c) => {
        if (matchSel(c, sel)) out.push(c);
        walk(c);
      });
    walk(this);
    return out;
  }
}
let mod: PrivacyModule;
function matchSel(el: FakeEl, sel: string) {
  if (sel === mod.PRIVATE_TITLE_SELECTOR) return el.priv && el.hasAttribute("title");
  if (sel === `[${mod.PRIVACY_TITLE_ATTR}]`) return el.hasAttribute(mod.PRIVACY_TITLE_ATTR);
  throw new Error(`unexpected selector ${sel}`);
}

class FakeRoot extends FakeEl {
  dataset: Record<string, string> = {};
  constructor(children: FakeEl[] = []) {
    super(false, null, children);
  }
}

let root: FakeRoot;
let observerCb: ((records: unknown[]) => void) | null;
let observing = false;
let storageHandler: ((e: { key: string | null }) => void) | null;

class FakeObserver {
  constructor(cb: (records: unknown[]) => void) {
    observerCb = cb;
  }
  observe() {
    observing = true;
  }
  disconnect() {
    observing = false;
  }
}

async function load(stored?: string) {
  store.clear();
  if (stored != null) store.set("sm_privacy", stored);
  vi.resetModules();
  mod = await import("./privacy");
  return mod;
}

beforeEach(() => {
  storageThrows = false;
  root = new FakeRoot();
  observerCb = null;
  observing = false;
  storageHandler = null;
  vi.stubGlobal("localStorage", fakeStorage);
  vi.stubGlobal("document", { documentElement: root });
  vi.stubGlobal("MutationObserver", FakeObserver);
  vi.stubGlobal("window", {
    addEventListener: (type: string, fn: (e: { key: string | null }) => void) => {
      if (type === "storage") storageHandler = fn;
    },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/* ---------------- 开关 ---------------- */

describe("隐私遮挡开关", () => {
  it("默认关；启动时恢复上次的开关，写 / 删 <html data-privacy>", async () => {
    const off = await load();
    off.initPrivacy();
    expect(off.privacyOn()).toBe(false);
    expect(root.dataset.privacy).toBeUndefined();

    root = new FakeRoot();
    vi.stubGlobal("document", { documentElement: root });
    const on = await load("on");
    on.initPrivacy();
    expect(on.privacyOn()).toBe(true);
    expect(root.dataset.privacy).toBe("on");
    expect(observing).toBe(true);
  });

  it("切换会写 sm_privacy、改 data-privacy、通知订阅者；值没变不通知，退订后不再通知", async () => {
    const m = await load();
    m.initPrivacy();
    const fn = vi.fn();
    const off = m.subscribePrivacy(fn);

    m.togglePrivacy();
    expect(m.privacyOn()).toBe(true);
    expect(store.get("sm_privacy")).toBe("on");
    expect(root.dataset.privacy).toBe("on");
    expect(fn).toHaveBeenCalledTimes(1);

    m.setPrivacy(true);
    expect(fn).toHaveBeenCalledTimes(1);

    m.setPrivacy(false);
    expect(store.get("sm_privacy")).toBe("off");
    expect(root.dataset.privacy).toBeUndefined();
    expect(observing).toBe(false);
    expect(fn).toHaveBeenCalledTimes(2);

    off();
    m.togglePrivacy();
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("存储被禁（读写都抛错）：不崩，按关处理，开关仍在本次会话生效", async () => {
    storageThrows = true;
    const m = await load();
    m.initPrivacy();
    expect(m.privacyOn()).toBe(false);
    m.setPrivacy(true);
    expect(m.privacyOn()).toBe(true);
    expect(root.dataset.privacy).toBe("on");
  });

  it("另一个窗口改了 sm_privacy：跟着变；别的键不理", async () => {
    const m = await load();
    m.initPrivacy();
    const fn = vi.fn();
    m.subscribePrivacy(fn);

    store.set("sm_theme", "dark");
    storageHandler?.({ key: "sm_theme" });
    expect(fn).not.toHaveBeenCalled();

    store.set("sm_privacy", "on");
    storageHandler?.({ key: "sm_privacy" });
    expect(m.privacyOn()).toBe(true);
    expect(root.dataset.privacy).toBe("on");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("没有 document（静态渲染）时 usePrivacy 取服务端快照：关", async () => {
    const m = await load("on");
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const Probe = () => createElement("i", null, String(m.usePrivacy()));
    expect(renderToStaticMarkup(createElement(Probe))).toBe("<i>false</i>");
  });
});

/* ---------------- 原生 title 气泡 ---------------- */

describe("原生 title 气泡（CSS 糊不到）", () => {
  it("开启时收起名单里的 title（原处留空占位），界面提示照常；关闭时原样放回", async () => {
    const priv = new FakeEl(true, "某个窗口标题 — Chrome");
    const ui = new FakeEl(false, "收藏");
    const nested = new FakeEl(true, "动态标题\n摘要");
    root.children.push(priv, ui, new FakeEl(false, null, [nested]));

    const m = await load();
    m.initPrivacy();
    m.setPrivacy(true);
    // 空 title = 没有提示，也挡住祖先的 title
    expect(priv.getAttribute("title")).toBe("");
    expect(priv.getAttribute(m.PRIVACY_TITLE_ATTR)).toBe("某个窗口标题 — Chrome");
    expect(nested.getAttribute("title")).toBe("");
    expect(ui.getAttribute("title")).toBe("收藏");

    m.setPrivacy(false);
    expect(priv.getAttribute("title")).toBe("某个窗口标题 — Chrome");
    expect(priv.hasAttribute(m.PRIVACY_TITLE_ATTR)).toBe(false);
    expect(nested.getAttribute("title")).toBe("动态标题\n摘要");
    expect(ui.getAttribute("title")).toBe("收藏");
  });

  it("开着的时候 React 又写了新 title：再收一次；关闭时以新值为准", async () => {
    const el = new FakeEl(true, "旧标题");
    root.children.push(el);
    const m = await load("on");
    m.initPrivacy();
    expect(el.getAttribute("title")).toBe("");

    // 自己写占位 "" 也会报一条 attributes：不能把暂存覆盖成空
    observerCb?.([{ type: "attributes", target: el, addedNodes: [] }]);
    expect(el.getAttribute(m.PRIVACY_TITLE_ATTR)).toBe("旧标题");

    // React 改了 title 属性 → MutationObserver 报 attributes
    el.setAttribute("title", "新标题");
    observerCb?.([{ type: "attributes", target: el, addedNodes: [] }]);
    expect(el.getAttribute("title")).toBe("");
    expect(el.getAttribute(m.PRIVACY_TITLE_ATTR)).toBe("新标题");

    // 关闭前 React 又写了一次（还没来得及收）：放回时不拿暂存的旧值覆盖它
    el.setAttribute("title", "最新标题");
    m.setPrivacy(false);
    expect(el.getAttribute("title")).toBe("最新标题");
    expect(el.hasAttribute(m.PRIVACY_TITLE_ATTR)).toBe(false);
  });

  it("新插入的子树里的 title 也会收起；文本节点跳过", async () => {
    const m = await load("on");
    m.initPrivacy();
    const leaf = new FakeEl(true, "对话标题");
    const card = new FakeEl(true, "备注：…", [leaf]);
    observerCb?.([{ type: "childList", target: root, addedNodes: [{ nodeType: 3 }, card] }]);
    expect(card.getAttribute("title")).toBe("");
    expect(leaf.getAttribute("title")).toBe("");
    expect(leaf.getAttribute(m.PRIVACY_TITLE_ATTR)).toBe("对话标题");
  });

  it("开着的时候 React 把 title 拿掉了（prop 变 undefined → removeAttribute）：关闭时不把旧的个人内容写回去", async () => {
    // 例：动态抽屉的 <li class="dy-ent win" title={masked ? undefined : entry.title}>，同一个 li 后来被遮住
    const el = new FakeEl(true, "某个窗口标题");
    const quiet = new FakeEl(true, "另一个窗口标题");
    root.children.push(el, quiet);
    const m = await load("on");
    m.initPrivacy();

    // 删的是占位，所以有 MutationRecord：暂存当场作废
    el.removeAttribute("title");
    observerCb?.([{ type: "attributes", target: el, addedNodes: [] }]);
    expect(el.hasAttribute(m.PRIVACY_TITLE_ATTR)).toBe(false);

    // 记录还没送到就关了（disconnect 会丢掉排队的记录）：放回时看占位还在不在
    quiet.removeAttribute("title");
    m.setPrivacy(false);
    expect(el.hasAttribute("title")).toBe(false);
    expect(quiet.hasAttribute("title")).toBe(false);
    expect(quiet.hasAttribute(m.PRIVACY_TITLE_ATTR)).toBe(false);
  });

  it("名单：每条都只认带 title 的元素，不碰设置里的「隐私模式」", async () => {
    const m = await load();
    expect(m.PRIVATE_TITLE_SELECTORS.length).toBeGreaterThan(20);
    for (const sel of m.PRIVATE_TITLE_SELECTORS) {
      expect(sel, sel).toMatch(/\[title\]$/);
      expect(sel).not.toContain(",");
    }
    expect(m.PRIVATE_TITLE_SELECTOR).not.toContain("data-privacy-mode");
    // 动态范围 chip 的 ×（「移除「动态标题」」）和「将带上：…」整行的提示
    expect(m.PRIVATE_TITLE_SELECTORS).toContain(".aic-chip:has(> .lucide-activity) .aic-x[title]");
    expect(m.PRIVATE_TITLE_SELECTORS).toContain(".aic-carry-tx[title]");
    // S05 过程表：单行省略的个人内容格把完整文字放在自己的 title 上；表上方一行的动态标题 / AI 的理由
    expect(m.PRIVATE_TITLE_SELECTORS).toContain(".stb-private[title]");
    expect(m.PRIVATE_TITLE_SELECTORS).toContain(".stb-lift-t[title]");
    // 侧栏图标栏的 logo / 后台归纳按钮：Sidebar.tsx 自己换成不带个人内容的提示，收掉的话图标栏里就没有提示了
    for (const sel of m.PRIVATE_TITLE_SELECTORS) expect(sel, sel).not.toMatch(/\.sh-team\b|\.sh-running\b/);
  });
});

/* ---------------- 文案 ---------------- */

describe("侧栏按钮文案", () => {
  it("中英文都有，且不和设置里的「隐私模式」同名", async () => {
    store.clear();
    store.set("sm_lang", "en");
    vi.resetModules();
    const i18n = await import("./i18n");
    expect(i18n.currentLang()).toBe("en");
    const keys = ["隐私遮挡", "开启隐私遮挡：模糊截图和个人内容，方便截图展示", "隐私遮挡已开启：截图和个人内容都已模糊，点击关闭"];
    for (const k of keys) {
      const en = i18n.t(k);
      expect(en, k).not.toBe(k);
      expect(en).toMatch(/^[\x20-\x7E]+$/);
    }
    expect(i18n.t("隐私遮挡")).not.toBe(i18n.t("隐私模式"));
    for (const k of ["正在处理动态", "仍要跳过判断并与上一条事件强制合并吗？"]) expect(i18n.t(k), k).not.toBe(k);
  });

  it("图标栏里隐私遮挡在设置上面：靠 DOM 顺序（Tab 顺序跟画面一致），不靠 CSS order", () => {
    const sidebar = readFileSync(new URL("./shell/Sidebar.tsx", import.meta.url), "utf8");
    const before = sidebar.indexOf("{collapsed && privacyBtn}");
    const settings = sidebar.indexOf('onClick={() => onPage("settings")}');
    const after = sidebar.indexOf("{!collapsed && privacyBtn}");
    expect(before).toBeGreaterThan(0);
    expect(settings).toBeGreaterThan(before);
    expect(after).toBeGreaterThan(settings);
    const shell = readFileSync(new URL("./shell.css", import.meta.url), "utf8");
    for (const m of shell.matchAll(/[^{}]*\.sh-privacy-btn[^{}]*\{([^}]*)\}/g)) expect(m[1]).not.toMatch(/\border\s*:/);
  });
});

/* ---------------- 样式表 ---------------- */

const css = readFileSync(new URL("./privacy.css", import.meta.url), "utf8");
const noComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
/** [选择器, 声明] */
const rules: [string, string][] = noComments
  .split("}")
  .map((chunk) => chunk.split("{"))
  .filter((p) => p.length === 2)
  .map(([s, d]) => [s.replace(/\s+/g, " ").trim(), d.trim()]);
const ON = ':root[data-privacy="on"]';

describe("privacy.css", () => {
  it("除了 token，每条规则都挂在 :root[data-privacy=\"on\"] 下；不跟悬停 / 聚焦变化；不碰 data-privacy-mode", () => {
    expect(rules.length).toBeGreaterThan(10);
    for (const [sel] of rules) {
      if (sel === ":root") continue;
      expect(sel.startsWith(ON), sel).toBe(true);
      expect(sel).not.toMatch(/:hover|:focus/);
    }
    expect(noComments).not.toContain("data-privacy-mode");
  });

  it("截图缩略图 / 查看器大图走 --media-blur 管线（暗色压暗不丢），大图模糊不弱于原有的 18px 遮挡", () => {
    const pipeline = "filter: brightness(var(--media-brightness)) saturate(var(--media-saturation)) blur(var(--media-blur));";
    const thumb = rules.find(([s]) => s === `${ON} .frame-thumbnail`)?.[1] ?? "";
    expect(thumb).toContain("--media-blur: var(--privacy-blur-img);");
    expect(thumb).toContain(pipeline);
    expect(thumb).toContain("clip-path");
    const big = rules.find(([s]) => s === `${ON} .vw-img`)?.[1] ?? "";
    expect(big).toContain("--media-blur: var(--privacy-blur-img-lg);");
    expect(big).toContain(pipeline);
    // 回答正文里引用的截图（单张到 533×300）和查看器大图同一档
    const fig = rules.find(([s]) => s === `${ON} .aim-fig .frame-thumbnail.aim-fig-img`)?.[1] ?? "";
    expect(fig).toContain("--media-blur: var(--privacy-blur-img-lg);");
    expect(fig).toContain("clip-path");
    // D03：时刻 chip 悬停预览卡里的焦点裁切（放大过的局部）同一档；只改变量，滤镜仍是上面 .frame-thumbnail 那条管线
    const crop = rules.find(([s]) => s === `${ON} .aim-pv .frame-thumbnail.aim-crop-img`)?.[1] ?? "";
    expect(crop).toContain("--media-blur: var(--privacy-blur-img-lg);");
    expect(crop).toContain("clip-path");
    expect(crop).not.toMatch(/(^|;)\s*filter:/);
    // S05 过程表里的命中裁切（展开区 / 悬停预览）同一档，同样只改变量
    const stbCrop = rules.find(([s]) => s === `${ON} .stb .frame-thumbnail.aim-crop-img`)?.[1] ?? "";
    expect(stbCrop).toContain("--media-blur: var(--privacy-blur-img-lg);");
    expect(stbCrop).toContain("clip-path");
    expect(stbCrop).not.toMatch(/(^|;)\s*filter:/);
    const lg = /--privacy-blur-img-lg:\s*(\d+)px/.exec(noComments);
    expect(Number(lg?.[1])).toBeGreaterThanOrEqual(18);
  });

  it("该糊的界面都在", () => {
    const must = [
      // 时间线 / 收藏 / 今日动态
      ".fc-sub:not(.is-concealed) > span",
      ".tp-hour-event .t",
      ".tp-searchbar-q b",
      ".tp-chip-device > .label",
      ".ta-ev-title",
      ".ta-ev-sum",
      // 查看器
      ".vw-wtitle",
      ".vw-ai-text",
      ".vw-kv-window",
      ".vw-kv-page",
      ".vw-kv-device",
      ".vw-textarea:not(:placeholder-shown)",
      ".vw-ocr",
      // 外壳 / 存储
      ".sh-team-sub.is-device",
      ".sh-search input:not(:placeholder-shown)",
      ".sh-crumb-tail",
      ".ob-path",
      ".sg-side-path",
      ".sg-side-fullpath",
      ".sg-device-name",
      // 应用
      ".ap-wtitle:not(.none)",
      ".ap-tab.win .ap-tab-l",
      ".ap-ev-title",
      // 动态
      ".dy-ttl",
      ".dy-nar",
      ".dy-dr-title",
      ".dy-nar-full p:not(.dy-lang)",
      ".dy-ent .nm:not(.cc)",
      ".dy-keys .dt",
      // 设置
      ".set-bw-site-name",
      ".set-bw-code.is-path",
      "#sai-f-exe:not(:placeholder-shown)",
      // AI 助手
      ".aim-md",
      '.ai-mcp-editor input[placeholder^="http"]:not(:placeholder-shown)',
      ".aip-ctx-private",
      ".ai-user-bubble > p",
      ".aui-composer-input:not(:placeholder-shown)",
      '.air-row-main:not([data-id="new"]) .air-row-t',
      ".air-toast-text",
      ".aip-ctx-text",
      ".aip-tool .aip-step-label",
      ".aip-q",
      ".aip-reasoning",
      ".aia-grp-q",
      // D03 过程：计划条目、运行中活标题下的推理句
      ".aip-plan li",
      ".aip-live-reason",
      // 每一行点开的内容里每次调用一节的节标题里「这次的说法」（搜索词、动态标题；合并的截图文字行有几十节）
      ".aip-ctx-page-l",
      // 点开的内容里的动态标题（.aip-ctx-title）、关键词 / 备注
      ".aip-ctx-title",
      // 来源 Day One 行的动态标题 / 摘要、网页标题、正文里的大图（焦点裁切也是 .aim-fig-img）
      ".aim-src-seg-t",
      ".aim-src-seg-s",
      ".aim-src-web-t",
      ".aim-fig .frame-thumbnail.aim-fig-img",
      // 时刻 chip 的悬停预览卡：OCR 那一行、窗口标题、裁切图
      ".aim-pv-ocr",
      ".aim-pv-win",
      ".aim-pv .frame-thumbnail.aim-crop-img",
      // 附件缩略图 / 大图（Lightbox）、生成图缩略图 / 大图、附件文件名提示、文件条的文件名
      ".aui-attachment-tile-image",
      ".aui-attachment-preview img",
      ".aip-gen-item img",
      ".ai-generated-preview img",
      ".aui-attachment-tooltip",
      '[data-slot="file-name"]',
      // 本对话详情「模型上下文」：提问、之前每一轮的提问、展开的原文、工具结果行的名字、用户自己装的 / 动态标题 / 附件名
      ".aia-cx-q",
      ".aia-cx-hq",
      ".aia-cx-text",
      ".aia-cx-step-l",
      ".aia-cx-private",
      // S05 过程表：每个个人内容格（标题、窗口标题、OCR、画面描述、词、理由、原话…）都包 .stb-private；命中裁切比缩略图大
      ".stb-private",
      ".stb .frame-thumbnail.aim-crop-img",
    ];
    for (const s of must) expect(noComments, s).toContain(s);
    // 复制框只糊本机路径：chrome://extensions 这类地址是操作说明
    expect(noComments).not.toMatch(/\.set-bw-code(?!\.is-path)/);
  });

  it("选中的文字也糊：全局 ::selection 的字色会盖过透明字，必须有自己的 ::selection（Ctrl+K、重命名都会 select()）", () => {
    const sel = rules.find(([s]) => s === `${ON} ::selection`)?.[1] ?? "";
    expect(sel).toContain("color: var(--privacy-sel-color, var(--text-primary));");
    expect(sel).toContain("text-shadow: var(--privacy-sel-shadow, none);");
    // 每条糊字规则都设这两个变量；还原的规则把它们清掉
    const textRules = rules.filter(([, d]) => d.includes("-webkit-text-fill-color: transparent"));
    for (const [s, d] of textRules) {
      expect(d, s).toContain("--privacy-sel-color: transparent;");
      expect(d, s).toContain("--privacy-sel-shadow: 0 0 var(--privacy-blur-text) var(--text-primary);");
    }
    const reset = rules.find(([, d]) => d.includes("-webkit-text-fill-color: currentColor"))?.[1] ?? "";
    expect(reset).toContain("--privacy-sel-color: initial;");
    expect(reset).toContain("--privacy-sel-shadow: initial;");
  });

  it("文字一律用 text-shadow 糊字（不改布局、不糊边框和焦点环）", () => {
    const textRules = rules.filter(([, d]) => d.includes("-webkit-text-fill-color: transparent"));
    expect(textRules.length).toBeGreaterThan(5);
    for (const [sel, d] of textRules) expect(d, sel).toContain("text-shadow: 0 0 var(--privacy-blur-text) currentColor");
    // 段落里的应用名、时间、图表还原回来
    const reset = rules.find(([, d]) => d.includes("-webkit-text-fill-color: currentColor"));
    expect(reset?.[1]).toContain("text-shadow: none");
    // D03：时刻 / 动态 chip、议程的日期列和时段、裸时间也还原（它们在 .aim-md 里，跟着正文一起被糊）；动态页的那几项原样保留。
    // fix2：AI 放进正文的时间带块（.aim-tlb：带、图例、来源日期块和计数）也还原——块里的来源标题 / 摘要有自己的直接规则，照样糊
    for (const s of [".aim-tc", ".aim-ag-d", ".aim-ag-t", ".aim-bt", ".aim-app", ".aim-chart", ".aim-figs", ".aim-table-more", ".aim-tlb", ".dy-flags .fi time", ".dy-st-b .lb .fl", ".dy-og-p > b > span", ".dy-why > b"]) {
      expect(reset?.[0], s).toContain(s);
    }
    // 句子高亮包的是正文本身，不还原；D03 删掉的旧类名不再出现
    for (const s of [".aim-sent", ".aim-tl-time", ".aim-ev:not(.aim-web)", ".aim-seg"]) expect(reset?.[0], s).not.toContain(s);
  });

  it("要保留的应用名 / 应用图标 / 计数不在任何模糊规则里，也没有裸 img", () => {
    const blurSelectors = rules
      .filter(([s, d]) => s !== ":root" && !d.includes("-webkit-text-fill-color: currentColor"))
      .map(([s]) => s.replace(/:not\([^()]*\)/g, ""));
    const keep = [".fc-app", ".fc-appicon", ".fc-time", ".tw-icon", ".hm-appicon", ".aim-appic", ".aim-share-ic", ".sh-cmd-cnt", ".dy-sharelg", ".ap-name", ".sc-tip",
      // D03：时间带（图例的应用名、刻度日期、周标签）、来源 Day One 行的日期块 / meta、活标题的进度和用时；
      // fix2：正文里的时间带块（.aim-tlb）、工具行的开关（.aip-step-tog：标签另有 .aip-tool .aip-step-label 糊，开关本身不糊）
      ".aim-ts-legend", ".aim-ts-tick", ".aim-ts-wk", ".aim-src-seg-m", ".aim-src-seg-d", ".aip-line-meta", ".aim-tlb", ".aip-step-tog",
      // 模型上下文：数字和占比、段名那一行、轮次选择器
      ".aia-cx-n", ".aia-cx-row", ".aia-cx-pick",
      // S05 过程表：时间格、应用、应用图标组、数据条的数字、caption、表头（个人内容格另有 .stb-private 糊）
      ".stb-when", ".stb-app", ".stb-ics", ".stb-v", ".stb-cap", ".stb-th"];
    for (const sel of blurSelectors) {
      for (const k of keep) expect(sel, k).not.toMatch(new RegExp(`${k.replace(/\./g, "\\.")}(?![\\w-])`));
      // 每个 img 前面都得有限定它的祖先或类名（`, img` / `( img` 这种裸的不行）
      expect(sel).not.toMatch(/(^|[,(]\s*)img\b/);
    }
  });

  it("选择器里用到的类名都还在源码里（改名了这里会提醒）", () => {
    const src = sourceText();
    const fromLib = new Set(["lucide-activity"]);
    const classes = new Set<string>();
    for (const [sel] of rules) for (const m of sel.matchAll(/\.([a-zA-Z][\w-]*)/g)) classes.add(m[1]);
    for (const sel of PRIVATE_TITLE_CLASSES()) classes.add(sel);
    for (const c of classes) {
      if (fromLib.has(c)) continue;
      expect(new RegExp(`(?<![\\w-])${c}(?![\\w-])`).test(src), c).toBe(true);
    }
  });
});

/** src 下全部 .ts / .tsx 源码（不含测试和 privacy.css 自己） */
function sourceText(): string {
  const dir = fileURLToPath(new URL(".", import.meta.url));
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && name !== "privacy.ts") out.push(readFileSync(p, "utf8"));
    }
  };
  walk(dir);
  return out.join("\n");
}

function PRIVATE_TITLE_CLASSES(): string[] {
  const text = readFileSync(new URL("./privacy.ts", import.meta.url), "utf8");
  const list = /PRIVATE_TITLE_SELECTORS = \[([\s\S]*?)\] as const/.exec(text)?.[1] ?? "";
  return [...list.matchAll(/"([^"]+)"/g)].flatMap(([, s]) => [...s.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]));
}

/**
 * 时刻 chip 的悬停预览卡（EvidencePreview.tsx，规格 §3.4「预览卡」，Recall 式）：静态渲染卡本身（EvidencePreviewCard）。
 * .sh-pop.aim-pv：280×158 的焦点裁切图（原图、ai-shot）、.aim-pv-ocr 命中的那一行字（锚点 <mark>）、
 * .aim-pv-meta 应用 · 窗口标题（.aim-pv-win）+ 右侧时刻（到秒）；没有旧的脚注（Enter / ←→ / 在时间线中定位）；
 * 没有强命中（对话 4 末段的 Telegram 截图 frame 2755）：不裁、不出 OCR 碎片，那一行改写窗口标题；
 * 锚点取 chip 所在的那一行（表格行除证据格外）/ 那一句。OCR 框形状来自对话 4 的 frame 14538 / 2755（只留坐标和数字）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { FOCUS_IMG, REGIONS_14538, REGIONS_2755 } from "./__fixtures__/focusRegions";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

// 设置里的隐私模式 / NSFW 保护（静态渲染读的是 getServerSnapshot = 默认值：这里换成可改的）
const media = vi.hoisted(() => ({ value: { privacyMode: false, nsfwProtection: false, dimScreenshotsInDark: false } }));
vi.mock("../../mediaPrivacy", async (orig) => ({ ...(await orig<any>()), useMediaProtection: () => media.value }));

const { createElement: h } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const i18n = await import("../../i18n");
const { AiPageContext, createStore } = await import("./context");
const { EvidencePreviewCard, PREVIEW_CROP, PREVIEW_PLAN, contextAnchors } = await import("./EvidencePreview");
const { rememberNaturalSize } = await import("./FocusCrop.tsx");

afterEach(() => i18n.setLangPref("zh"));

const frame = (over: Record<string, unknown> = {}) => ({
  id: 14538,
  capturedAt: new Date(2026, 10, 14, 17, 25, 13).getTime(),
  absPath: "C:/shots/2026/11/14/172513.webp",
  appId: "electron",
  ocrText: null,
  deviceId: "d",
  starred: false,
  note: null,
  ocrRegions: JSON.stringify(REGIONS_14538),
  fileSize: 1,
  windowTitle: "Window title",
  ...over,
});

const page = {
  evidence: { getFrame: () => undefined, framesVersion: 0, collectFrames() {}, hover: createStore(null) },
  nav: { openViewer() {}, locateInTimeline() {}, openSegment() {} },
  appName: (id: string | null) => (id === "electron" ? "ScreenMemo" : "未知"),
  icons: { electron: "AAAA" } as Record<string, string>,
};

const render = (f = frame(), anchors: string[] = ["24 分钟", "5 小时 54 分", "Claude"]) =>
  renderToStaticMarkup(h(AiPageContext.Provider, { value: page as never }, h(EvidencePreviewCard, { messageId: "t4", frame: f as never, anchors })));
const count = (html: string, needle: string) => html.split(needle).length - 1;

describe("预览卡", () => {
  it(".sh-pop.aim-pv：裁切图（原图、ai-shot、280×158 的框）+ 命中的那一行字（<mark>）+ 应用 · 窗口标题 · 时刻", () => {
    const html = render();
    expect(html).toMatch(/^<div class="sh-pop aim-pv" role="dialog" aria-label="截图预览"/);
    expect(html).toContain('<div class="aim-pv-crop"><span class="aim-crop">');
    expect(html).toMatch(/<img class="frame-thumbnail aim-crop-img ai-shot/);
    expect(PREVIEW_CROP).toEqual({ w: 280, h: 158 });
    // 裁切框按正文并排图（346×196）算、等比缩小（稿子 hover.png：卡里和正文图同一块）→ 同一行的「24 分钟」也在框里
    expect(PREVIEW_PLAN).toEqual({ w: 346, h: 196 });
    expect(html).toContain('<div class="aim-pv-ocr"><mark>24 分钟</mark><span> · </span><mark>5 小时 54 分</mark></div>');
    expect(html).toContain('<span class="aim-pv-app">ScreenMemo</span>');
    expect(html).toContain('<span class="aim-pv-win" title="Window title">Window title</span>');
    expect(html).toContain('<span class="aim-pv-t">17:25:13</span>');
  });

  it("原图尺寸知道了：图按焦点用 left / top / width 定位（is-cropped，不用 transform）", () => {
    rememberNaturalSize(14538, FOCUS_IMG);
    const html = render();
    expect(html).toMatch(/<img style="position:absolute;left:-\d+(\.\d+)?px;top:-\d+(\.\d+)?px;width:\d+(\.\d+)?px;[^"]*" class="frame-thumbnail aim-crop-img ai-shot is-cropped"/);
    expect(html).not.toContain("transform");
    expect(html).toContain("<mark>5 小时 54 分</mark>");
  });

  it("没有旧的脚注：没有 Enter / ←→ 提示、没有「在时间线中定位」", () => {
    const html = render();
    expect(html).not.toContain("sh-kbd");
    expect(html).not.toContain("Enter");
    expect(html).not.toContain("在时间线中定位");
    expect(html).not.toContain("aim-preview");
  });

  it("没有 OCR 框：不出那一行字（图退回整张 contain）；没有应用 id：不写「未知」；没有窗口标题：不出 .aim-pv-win", () => {
    const html = render(frame({ id: 9, ocrRegions: null, appId: null, windowTitle: null }));
    expect(html).not.toContain("aim-pv-ocr");
    expect(html).toContain("is-contain");
    expect(html).not.toContain("未知");
    expect(html).not.toContain("aim-pv-win");
    expect(html).toContain('<span class="aim-pv-t">17:25:13</span>');
  });

  it("没有强命中（frame 2755：那一句只提到 Telegram / Claude）：整张图、不出 OCR 碎片，那一行改写窗口标题，meta 只写应用和时刻", () => {
    rememberNaturalSize(2755, FOCUS_IMG);
    const html = render(frame({ id: 2755, ocrRegions: JSON.stringify(REGIONS_2755), windowTitle: "Window title" }), ["Claude", "Telegram"]);
    expect(html).toContain("is-contain");
    expect(html).not.toContain("is-cropped");
    expect(html).not.toContain("aim-pv-ocr");
    expect(html).not.toContain("<mark>");
    expect(html).not.toContain("小时");
    expect(html).toContain('<div class="aim-pv-title"><span class="aim-pv-win" title="Window title">Window title</span></div>');
    // 窗口标题只出现一次（meta 里不重复），应用名可以占满 meta
    expect(count(html, "aim-pv-win")).toBe(1);
    expect(html).toContain('<span class="aim-pv-app is-solo">ScreenMemo</span>');
    expect(html).toContain('<span class="aim-pv-t">17:25:13</span>');
  });

  it("隐私模式 / NSFW 保护遮住的帧：图照旧模糊（frame-private），不写屏幕文字那一行、不写窗口标题，只留应用和时刻 + 一句说明", () => {
    const secret = frame({ ocrText: "支付 128 元 银行卡尾号 7890", windowTitle: "招商银行 - 支付确认 password reset" });
    const anchors = ["24 分钟", "5 小时 54 分", "Claude"];
    // 设置没开：照常写
    expect(render(secret, anchors)).toContain("aim-pv-ocr");
    for (const value of [
      { privacyMode: true, nsfwProtection: false, dimScreenshotsInDark: false },
      { privacyMode: false, nsfwProtection: true, dimScreenshotsInDark: false },
    ]) {
      media.value = value;
      try {
        const target = value.privacyMode ? secret : frame({ ocrText: "NSFW content 24 分钟", windowTitle: "secret tab" });
        const html = render(target, anchors);
        expect(html).toMatch(/<img [^>]*class="frame-thumbnail frame-(private|nsfw)/);
        expect(html).not.toContain("aim-pv-ocr");
        expect(html).not.toContain("aim-pv-win");
        expect(html).not.toContain("<mark>");
        expect(html).not.toContain("招商银行");
        expect(html).not.toContain("secret tab");
        expect(html).toContain('<div class="aim-pv-title aim-pv-concealed">这张截图可能含敏感内容，文字已按你的设置遮住</div>');
        expect(html).toContain('<span class="aim-pv-app is-solo">ScreenMemo</span>');
        expect(html).toContain('<span class="aim-pv-t">17:25:13</span>');
      } finally {
        media.value = { privacyMode: false, nsfwProtection: false, dimScreenshotsInDark: false };
      }
    }
    // 开了隐私模式、但这一帧不敏感：照常写
    media.value = { privacyMode: true, nsfwProtection: false, dimScreenshotsInDark: false };
    try {
      expect(render(frame(), anchors)).toContain("aim-pv-ocr");
    } finally {
      media.value = { privacyMode: false, nsfwProtection: false, dimScreenshotsInDark: false };
    }
  });

  it("没有强命中、也没有窗口标题：只有 meta 那一行", () => {
    const html = render(frame({ id: 2755, ocrRegions: JSON.stringify(REGIONS_2755), windowTitle: "  " }), ["Telegram"]);
    expect(html).not.toContain("aim-pv-title");
    expect(html).not.toContain("aim-pv-ocr");
    expect(html).toContain('<span class="aim-pv-app is-solo">ScreenMemo</span>');
  });
});

describe("锚点取 chip 所在的那一行 / 那一句", () => {
  const cell = (text: string, ev = false) => ({ textContent: text, hasAttribute: (name: string) => ev && name === "data-ev" });

  it("表格行：除证据格外的单元格文字", () => {
    const row = { children: [cell("Claude"), cell("11/14 17:25"), cell("24 分钟"), cell("5 小时 54 分"), cell("17:25", true)] };
    const chip = { closest: (sel: string) => (sel === "tr" ? row : null) };
    expect(contextAnchors(chip as never)).toEqual(["24 分钟", "5 小时 54 分", "Claude"]);
  });

  it("段落：chip 所在的那一句（.aim-sent）", () => {
    const sentence = { textContent: "屏幕上显示“近 7 天”共 5 小时 54 分 11/14 17:25" };
    const chip = { closest: (sel: string) => (sel === ".aim-sent" ? sentence : null) };
    expect(contextAnchors(chip as never)).toEqual(["5 小时 54 分", "近 7 天"]);
    expect(contextAnchors(null)).toEqual([]);
  });
});

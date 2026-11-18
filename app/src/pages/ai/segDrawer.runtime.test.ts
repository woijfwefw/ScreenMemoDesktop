/**
 * AI 页内的动态抽屉（SegmentDrawerHost + 动态页的 Drawer，readOnly）：真的用 react-dom/client 挂载，DOM 是 testing/miniDom，
 * invoke 打桩。覆盖：打开（取数中转圈 → 根段的完整行）/ Esc 关（焦点在抽屉里：Drawer 自己关；在抽屉外：AI 页的 Esc 栈关）/
 * 关上时焦点还给打开它的元素 / 上一段下一段 / 命令不存在时退回 nav.openSegment / readOnly 下没有删除、归纳、配置 AI、重试 /
 * 头部「在列表中定位」去动态页定位根段 / 切对话后关掉。
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, nodeLabel, type MiniElement } from "../../testing/miniDom";

const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
store.set("sm_lang", "zh");

const invoke = vi.hoisted(() => vi.fn());
vi.mock("../../platform", () => ({ invoke, convertFileSrc: (p: string) => `file:///${p}` }));

const dom = installMiniDom({ focusEvents: true });
const { document } = dom;
const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { AiPageContext } = await import("./context");
const { SegmentDrawerHost } = await import("./SegmentDrawerHost");
const { segDrawerStore, clearSegmentRowsCache } = await import("./segmentRows");

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
/** 等到条件成立（最多 1.5 秒；整组测试并行跑时取数 / 提交会慢一点） */
async function until(check: () => unknown, what: string) {
  for (let i = 0; i < 75; i++) {
    if (check()) return;
    await settle(20);
  }
  throw new Error(`timeout: ${what}`);
}
afterAll(async () => {
  await settle();
  dom.uninstall();
});

const DAY = (h0: number, m = 0) => new Date(2026, 10, 14, h0, m).getTime();

/** 根段的完整行（daySegments({activity:true}) 的形状） */
function fullRow(id: number, opts: { status?: string; result?: boolean } = {}) {
  const start = DAY(14 + id);
  return {
    id,
    startTime: start,
    endTime: start + 46 * 60_000,
    status: opts.status ?? "completed",
    error: null,
    result:
      opts.result === false
        ? null
        : {
            aiProvider: "p",
            aiModel: "m",
            outputText: `第 ${id} 段的标题\n第 ${id} 段的正文。`,
            structuredJson: null,
            categories: null,
          },
    samples: [],
    samplesTotal: 0,
    merged: false,
    mergeAttempted: true,
    mergePrevId: null,
    mergeDecisionReason: null,
    mergeForced: false,
    usage: { requests: 0, usageRequests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, reportedCostUsd: 0, estimatedCostUsd: 0 },
    frameCount: 186,
    apps: [{ appId: "Code.exe", frames: 186 }],
    titles: [],
  };
}

/** 库：id → 完整行；merged 里的老 id 指向根段 */
let rowsById = new Map<number, ReturnType<typeof fullRow>>();
let merged = new Map<number, number>();
let unknownCommand = false;
invoke.mockImplementation(async (cmd: string, args: any) => {
  if (cmd === "ai_segment_rows") {
    if (unknownCommand) throw new Error("未知桌面命令：ai_segment_rows");
    return {
      rows: (args.ids as number[])
        .filter((id) => rowsById.has(merged.get(id) ?? id))
        .map((id) => {
          const rootId = merged.get(id) ?? id;
          const root = rowsById.get(rootId)!;
          return { id, rootId, startTime: root.startTime, endTime: root.endTime, apps: ["Code.exe"], frameCount: 186, thumbId: null, ...(args.full ? { row: root } : {}) };
        }),
    };
  }
  if (cmd === "segment_samples") return [];
  throw new Error(`未知桌面命令：${cmd}`);
});

/** AI 页的 Esc 栈（同 Ai.tsx：document 冒泡，关最上面一层并 preventDefault；defaultPrevented 的不管） */
const layers: (() => void)[] = [];
document.addEventListener("keydown", (event: any) => {
  if (event.defaultPrevented || event.key !== "Escape") return;
  const top = layers[layers.length - 1];
  if (!top) return;
  top();
  event.preventDefault();
});

const nav = { openSegment: vi.fn(), openViewer: vi.fn(), locateInTimeline: vi.fn(), openSettings: vi.fn(), manageModels: vi.fn(), fixService: vi.fn() };

function pageValue(activeId: number) {
  return {
    nav,
    icons: {},
    appName: (id: string | null) => (id ? id.replace(/\.exe$/i, "") : "未知"),
    requestIcons: () => {},
    conversations: { activeId },
    registerEscapeLayer: (close: () => void) => {
      layers.push(close);
      return () => {
        const i = layers.lastIndexOf(close);
        if (i >= 0) layers.splice(i, 1);
      };
    },
  } as any;
}

function mount(activeId = 1) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const opener = document.createElement("button");
  opener.setAttribute("id", "opener");
  document.body.appendChild(opener);
  const root = createRoot(container as unknown as HTMLElement);
  const render = (conv: number) => flushSync(() => root.render(h(AiPageContext.Provider, { value: pageValue(conv) }, h(SegmentDrawerHost))));
  render(activeId);
  return {
    container: container as MiniElement,
    opener: opener as MiniElement,
    render,
    unmount: () => {
      flushSync(() => root.unmount());
      container.remove();
      opener.remove();
    },
  };
}

const open = (view: ReturnType<typeof mount>, segId: number, list: number[] = [segId]) => {
  view.opener.focus();
  flushSync(() => segDrawerStore.set({ turnId: "t1", segId, day: "2026-11-14", list, returnFocus: view.opener as unknown as HTMLElement }));
};
const drawer = (view: ReturnType<typeof mount>) => view.container.querySelector("aside.dy-drawer");
const buttons = (view: ReturnType<typeof mount>) => view.container.querySelectorAll("button");
const buttonByText = (view: ReturnType<typeof mount>, text: string) => buttons(view).find((b) => b.textContent.includes(text)) ?? null;
const buttonByLabel = (view: ReturnType<typeof mount>, label: string) => buttons(view).find((b) => b.getAttribute("aria-label") === label) ?? null;
const key = (el: MiniElement, k: string) => el.dispatchEvent(miniEvent("keydown", { key: k, code: k }));

beforeEach(() => {
  rowsById = new Map([1, 2, 3].map((id) => [id, fullRow(id)]));
  merged = new Map();
  unknownCommand = false;
  clearSegmentRowsCache();
  segDrawerStore.set(null);
  nav.openSegment.mockReset();
  layers.length = 0;
});

describe("页内动态抽屉", () => {
  it("打开：先转圈，取到根段的完整行后出 Drawer（.aim-segdr 里），焦点进抽屉；Esc（焦点在抽屉里）关上、焦点还给打开它的按钮", async () => {
    const view = mount();
    open(view, 2);
    expect(view.container.querySelector("div.aim-segdr")).toBeTruthy();
    expect(view.container.querySelector("span.ui-spin")).toBeTruthy();
    await until(() => drawer(view) && document.activeElement === drawer(view), "抽屉打开并拿到焦点");
    const aside = drawer(view)!;
    expect(aside, "抽屉").toBeTruthy();
    expect(aside.parentElement?.className).toBe("aim-segdr");
    expect(view.container.querySelector("h2.dy-dr-title")?.textContent).toContain("第 2 段的标题");
    expect(nodeLabel(document.activeElement)).toBe("aside#dy-drawer.dy-drawer.overlay");
    key(aside, "Escape");
    await settle();
    expect(segDrawerStore.get()).toBeNull();
    expect(drawer(view)).toBeNull();
    expect(document.activeElement === (view.opener as any)).toBe(true);
    view.unmount();
  });

  it("Esc（焦点在抽屉外）：AI 页的 Esc 栈关掉它（useEscapeLayer）", async () => {
    const view = mount();
    open(view, 1);
    await until(() => drawer(view), "抽屉打开");
    expect(layers.length).toBe(1);
    view.opener.focus();
    key(view.opener, "Escape");
    await settle();
    expect(segDrawerStore.get()).toBeNull();
    expect(drawer(view)).toBeNull();
    expect(layers.length).toBe(0);
    view.unmount();
  });

  it("上一段 / 下一段在打开时给的列表里走（第几条 / 共几条）", async () => {
    const view = mount();
    open(view, 1, [1, 2, 3]);
    await until(() => drawer(view), "抽屉打开");
    expect(view.container.querySelector("span.dy-dr-pos")?.textContent).toBe("1 / 3");
    buttonByLabel(view, "下一条")!.click();
    await until(() => view.container.querySelector("span.dy-dr-pos")?.textContent === "2 / 3", "换到第 2 段");
    expect(segDrawerStore.get()?.segId).toBe(2);
    expect(view.container.querySelector("h2.dy-dr-title")?.textContent).toContain("第 2 段的标题");
    expect(view.container.querySelector("span.dy-dr-pos")?.textContent).toBe("2 / 3");
    buttonByLabel(view, "上一条")!.click();
    await until(() => view.container.querySelector("span.dy-dr-pos")?.textContent === "1 / 3", "回到第 1 段");
    expect(view.container.querySelector("h2.dy-dr-title")?.textContent).toContain("第 1 段的标题");
    view.unmount();
  });

  it("被合并的老 id：打开的是根段", async () => {
    merged.set(9, 3);
    const view = mount();
    open(view, 9, [9]);
    await until(() => drawer(view), "抽屉打开");
    expect(view.container.querySelector("h2.dy-dr-title")?.textContent).toContain("第 3 段的标题");
    view.unmount();
  });

  it("命令不存在（老后端）/ 段已删：关掉并退回 nav.openSegment(day, id)", async () => {
    unknownCommand = true;
    const view = mount();
    open(view, 2);
    await until(() => segDrawerStore.get() === null, "退回动态页");
    expect(nav.openSegment).toHaveBeenCalledWith("2026-11-14", 2);
    unknownCommand = false;
    clearSegmentRowsCache();
    nav.openSegment.mockReset();
    open(view, 404);
    await until(() => segDrawerStore.get() === null, "段已删：退回动态页");
    expect(nav.openSegment).toHaveBeenCalledWith("2026-11-14", 404);
    view.unmount();
  });

  it("readOnly：没有删除、立即归纳 / 配置 AI、重试、重新归纳、强制合并（动态页才接得住的动作）", async () => {
    rowsById.set(1, fullRow(1)); // 已归纳：动态页会有「删除」
    rowsById.set(2, fullRow(2, { status: "pending", result: false })); // 待归纳：动态页会有「配置 AI」
    rowsById.set(3, fullRow(3, { status: "failed", result: false })); // 失败：动态页会有「重试」
    const view = mount();
    for (const id of [1, 2, 3]) {
      open(view, id, [1, 2, 3]);
      await until(() => view.container.querySelector("span.dy-dr-pos")?.textContent === `${id} / 3`, `段 ${id}`);
      for (const text of ["删除", "立即归纳", "配置 AI", "重试", "重新归纳此段", "强制合并"]) {
        expect(buttonByText(view, text), `段 ${id} 不该有「${text}」`).toBeNull();
      }
      expect(buttons(view).some((b) => b.className.split(/\s+/).includes("danger"))).toBe(false);
    }
    // 复制文本这类只读动作照常
    open(view, 1, [1]);
    await until(() => buttonByText(view, "复制文本"), "复制文本");
    view.unmount();
  });

  it("头部时间按钮（在列表中定位）：去动态页定位根段那天的那张卡片，抽屉关上", async () => {
    merged.set(9, 3);
    const view = mount();
    open(view, 9, [9]);
    await until(() => view.container.querySelector("button.dy-dr-time"), "抽屉打开");
    const locate = view.container.querySelector("button.dy-dr-time")!;
    expect(locate.getAttribute("title")).toBe("在列表中定位");
    locate.click();
    await settle();
    expect(nav.openSegment).toHaveBeenCalledWith("2026-11-14", 3);
    expect(nav.locateInTimeline).not.toHaveBeenCalled();
    expect(segDrawerStore.get()).toBeNull();
    view.unmount();
  });

  it("切对话后关掉；线程卸载时也清掉", async () => {
    const view = mount(1);
    open(view, 1);
    await until(() => drawer(view), "抽屉打开");
    view.render(2);
    await settle();
    expect(segDrawerStore.get()).toBeNull();
    expect(drawer(view)).toBeNull();
    open(view, 1);
    await settle();
    view.unmount();
    expect(segDrawerStore.get()).toBeNull();
  });
});

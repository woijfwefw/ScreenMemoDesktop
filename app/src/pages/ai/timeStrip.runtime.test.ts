/**
 * TimeStrip 的交互（D03 §3.1，react-dom/client 真的挂载，DOM 是 testing/miniDom；纯展示组件，不要任何 context）：
 * - 完成态：点带（按下到抬起移动 < 4px）= onOpenSources；拖动不算点；
 * - 来源模式：点在日段上 → onPickTime(msAt)；斜纹块上不响应；放大时第一下等双击（双击复原视图、不跳）；
 *   滚轮以指针为中心缩放（非被动、preventDefault），缩到头不拦；放大后拖动平移；
 * - 钉子 / 墨线悬停 → onHover(key, true / false)；正文还在流（linkEnabled=false）不写；
 * - 图例应用一行放不下：按隐藏量尺实测的自然宽只列前几项 +「+N」（悬停提示写全名），格子变宽再量（布局用 setMiniLayout 指定）。
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, setMiniLayout, type MiniElement } from "../../testing/miniDom";

vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
const dom = installMiniDom();
const { document } = dom;

const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { TimeStrip } = await import("./TimeStrip");
const { buildAxis } = await import("./timeAxis");
const { buildCells } = await import("./stripCells");
const { CONV4_STARTED, CONV4_WINDOW, at, conv4Coverage } = await import("./__fixtures__/coverageShape");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
afterAll(async () => {
  await sleep(30);
  dom.uninstall();
});

const coverage = conv4Coverage();
const AXIS = buildAxis(CONV4_WINDOW, coverage, { width: 704, weekStart: 1, now: CONV4_STARTED })!;
const CELLS = buildCells(AXIS, coverage);
const RUN = AXIS.pieces.find((p) => p.kind === "run" && p.start >= new Date(2026, 10, 12).getTime())!;
const GAP = AXIS.pieces[0];

function mount(props: Record<string, unknown>) {
  const container = document.createElement("div") as unknown as MiniElement;
  document.body.appendChild(container as any);
  const root = createRoot(container as unknown as Element);
  const render = (more: Record<string, unknown> = {}) =>
    flushSync(() =>
      root.render(
        h(TimeStrip, {
          turnId: "t1",
          axis: AXIS,
          cells: CELLS,
          color: () => "var(--ts-rest)",
          mode: "done",
          pins: [],
          segMarks: [],
          linkEnabled: true,
          weekLabel: () => ({ name: null, range: "" }),
          ...props,
          ...more,
        } as any),
      ),
    );
  render();
  const q = (selector: string) => container.querySelector(selector)!;
  return { render, q, unmount: () => flushSync(() => root.unmount()) };
}
const fire = (el: MiniElement, type: string, init: Record<string, unknown> = {}) =>
  flushSync(() => {
    el.dispatchEvent(miniEvent(type, { pointerId: 1, button: 0, clientY: 20, ...init }));
  });
const click = (el: MiniElement, x: number, dx = 0) => {
  fire(el, "pointerdown", { clientX: x });
  if (dx) fire(el, "pointermove", { clientX: x + dx });
  fire(el, "pointerup", { clientX: x + dx });
};

describe("TimeStrip · 点击", () => {
  it("完成态：点带任意处 = onOpenSources；按下到抬起移动 ≥ 4px 不算点；正文还在流（linkEnabled=false）不响应", () => {
    const onOpenSources = vi.fn();
    const view = mount({ onOpenSources, pins: [{ ids: [1], at: at(11, 14, 16, 55) }] });
    click(view.q(".aim-ts-pin"), 300);
    expect(onOpenSources).toHaveBeenCalledTimes(1);
    click(view.q(".aim-ts-body"), 300, 2);
    expect(onOpenSources).toHaveBeenCalledTimes(2);
    click(view.q(".aim-ts-body"), 300, 6);
    expect(onOpenSources).toHaveBeenCalledTimes(2);
    view.render({ linkEnabled: false });
    click(view.q(".aim-ts-body"), 300);
    expect(onOpenSources).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it("来源模式：点在日段上 → onPickTime(那一刻)；斜纹块上不响应", () => {
    const onPickTime = vi.fn();
    const view = mount({ mode: "sources", onPickTime, onView: () => {} });
    const x = RUN.x + RUN.w / 2;
    click(view.q(".aim-ts-body"), x);
    expect(onPickTime).toHaveBeenCalledTimes(1);
    expect(Math.abs(onPickTime.mock.calls[0][0] - AXIS.msAt(x))).toBeLessThan(1);
    click(view.q(".aim-ts-body"), GAP.x + GAP.w / 2);
    expect(onPickTime).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it("放大时：单击等一下再跳；双击复原视图、不跳", async () => {
    const onPickTime = vi.fn();
    const onView = vi.fn();
    const view = mount({ mode: "sources", onPickTime, onView, view: { x0: 100, k: 2 } });
    const body = view.q(".aim-ts-body");
    click(body, 200);
    expect(onPickTime).not.toHaveBeenCalled();
    await sleep(320);
    expect(onPickTime).toHaveBeenCalledTimes(1);
    expect(Math.abs(onPickTime.mock.calls[0][0] - AXIS.msAt(100 + 200 / 2))).toBeLessThan(1);
    click(body, 200);
    click(body, 200);
    await sleep(320);
    expect(onPickTime).toHaveBeenCalledTimes(1);
    expect(onView).toHaveBeenLastCalledWith({ x0: 0, k: 1 });
    view.unmount();
  });
});

describe("TimeStrip · 缩放 / 平移", () => {
  it("滚轮以指针为中心放大（preventDefault）；1× 再缩小不拦（页面照常滚）；完成态不接滚轮", () => {
    const onView = vi.fn();
    const view = mount({ mode: "sources", onView, view: { x0: 0, k: 1 } });
    const body = view.q(".aim-ts-body");
    const zoomIn = miniEvent("wheel", { deltaY: -100, clientX: 352 });
    flushSync(() => body.dispatchEvent(zoomIn));
    expect(zoomIn.defaultPrevented).toBe(true);
    const [{ x0, k }] = onView.mock.calls[0];
    expect(k).toBeCloseTo(1.15, 6);
    // 指针下的那一点不动：x0 + 352 / k = 352
    expect(x0 + 352 / k).toBeCloseTo(352, 6);
    const zoomOut = miniEvent("wheel", { deltaY: 100, clientX: 352 });
    flushSync(() => body.dispatchEvent(zoomOut));
    expect(zoomOut.defaultPrevented).toBe(false);
    expect(onView).toHaveBeenCalledTimes(1);
    view.render({ mode: "done" });
    const plain = miniEvent("wheel", { deltaY: -100, clientX: 352 });
    flushSync(() => view.q(".aim-ts-body").dispatchEvent(plain));
    expect(plain.defaultPrevented).toBe(false);
    view.unmount();
  });

  it("放大后拖动平移：x0 = 起点 − dx / k，夹在 [0, width·(1 − 1/k)]；拖动不算点", () => {
    const onView = vi.fn();
    const onPickTime = vi.fn();
    const view = mount({ mode: "sources", onView, onPickTime, view: { x0: 100, k: 2 } });
    const body = view.q(".aim-ts-body");
    fire(body, "pointerdown", { clientX: 300 });
    fire(body, "pointermove", { clientX: 260 });
    expect(onView).toHaveBeenLastCalledWith({ x0: 120, k: 2 });
    fire(body, "pointermove", { clientX: 2000 });
    expect(onView).toHaveBeenLastCalledWith({ x0: 0, k: 2 });
    fire(body, "pointerup", { clientX: 2000 });
    expect(onPickTime).not.toHaveBeenCalled();
    view.unmount();
  });
});

describe("TimeStrip · 悬停", () => {
  it("钉子 / 墨线悬停写 key（进 true、出 false）；正文还在流时不写", () => {
    const onHover = vi.fn();
    const view = mount({
      onHover,
      pins: [{ ids: [14381, 14538], at: at(11, 14, 17, 10), times: [at(11, 14, 16, 55), at(11, 14, 17, 25)] }],
      segMarks: [{ id: 375, start: at(11, 14, 14, 24), end: at(11, 14, 15, 10) }],
    });
    fire(view.q(".aim-ts-pin"), "mouseover", { relatedTarget: null });
    expect(onHover).toHaveBeenLastCalledWith("t1:frame:14381,14538", true);
    fire(view.q(".aim-ts-pin"), "mouseout", { relatedTarget: null });
    expect(onHover).toHaveBeenLastCalledWith("t1:frame:14381,14538", false);
    fire(view.q(".aim-ts-mark"), "mouseover", { relatedTarget: null });
    expect(onHover).toHaveBeenLastCalledWith("t1:seg:375", true);
    onHover.mockClear();
    view.render({ linkEnabled: false });
    fire(view.q(".aim-ts-mark"), "mouseover", { relatedTarget: null });
    expect(onHover).not.toHaveBeenCalledWith("t1:seg:375", true);
    view.unmount();
  });
});

describe("TimeStrip · 图例", () => {
  it("应用一行放不下：按量尺里的自然宽只列前几项 +「+N」（title 写全名）；格子变宽全列出、窄到放不下第二项也至少留一项", () => {
    // 微软雅黑 12px 实测的自然宽（色块 8 + 间距 5 + 名字）；「+N」15.9
    const NATURAL: Record<string, number> = { Claude: 52.7, "Google Chrome": 103.9, Electron: 59.5, Codex: 49.2, flowtrace: 66, "+4": 15.9 };
    let avail = 704 - 363.2 - 14;
    setMiniLayout((el) => {
      if (el.classList.contains("aim-ts-lgm")) return { rect: { left: 0, top: 0, width: NATURAL[el.textContent] ?? 0, height: 18 } };
      if (el.classList.contains("aim-ts-lg-apps")) return { rect: { left: 0, top: 0, width: avail, height: 18 } };
      return null;
    });
    const legend = { apps: Object.keys(NATURAL).slice(0, 5).map((name, i) => ({ appId: `app.${i}`, name })), rest: false, gaps: true };
    const view = mount({ legend, pins: [{ ids: [1], at: at(11, 14, 16, 55) }], segMarks: [{ id: 7, start: at(11, 12, 18), end: at(11, 12, 19) }] });
    const apps = () => view.q(".aim-ts-lg-apps");
    const names = () => apps().querySelectorAll(".aim-ts-lgn").map((el) => el.textContent);
    const more = () => apps().querySelector(".aim-ts-lgmore");
    expect(names()).toEqual(["Claude", "Google Chrome", "Electron"]);
    expect(more()?.textContent).toBe("+2");
    expect(more()?.getAttribute("title")).toBe("Codex · flowtrace");
    // 量尺一直列全部（量没列出来的那几项的宽），三种标记照常
    expect(view.q(".aim-ts-lg-ruler").querySelectorAll(".aim-ts-lgm").map((el) => el.textContent)).toEqual([...Object.keys(NATURAL)]);
    expect(view.q(".aim-ts-lg-keys").querySelectorAll(".aim-ts-lg").length).toBe(3);
    // 两行（应用独占一行）：全列出，没有「+N」
    avail = 560;
    view.render({ legend: { ...legend } });
    expect(names()).toEqual(["Claude", "Google Chrome", "Electron", "Codex", "flowtrace"]);
    expect(more()).toBeNull();
    // 窄到第二项都放不下：至少留第一项（它自己省略号）
    avail = 60;
    view.render({ legend: { ...legend } });
    expect(names()).toEqual(["Claude"]);
    expect(more()?.textContent).toBe("+4");
    setMiniLayout(null);
    view.unmount();
  });
});

/**
 * 浮层定位（ui/floating.ts）：翻面、水平夹紧、标题栏护栏、对齐、高度上限、跟触发器同宽、设备像素取整，
 * 以及 layerHost（模态对话框里的锚点传送进那个对话框）、量面板时不丢滚动位置、锚点被所在滚动区裁掉算看不见、
 * 锚点被同一画层里的 sticky 页头盖住算看不见（anchorCovered）、锚点挪了位置要重摆（watchMove）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  anchorCovered,
  clipAncestors,
  layerHost,
  measurePanel,
  place,
  visiblePart,
  watchMove,
  type IOCtor,
  type PlaceInput,
  type Rect,
} from "./floating";

const rect = (left: number, top: number, width: number, height: number): Rect => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});

const base = (over: Partial<PlaceInput> = {}): PlaceInput => ({
  anchor: rect(100, 200, 120, 32),
  panel: { width: 200, height: 150 },
  viewport: { width: 1200, height: 800 },
  side: "bottom",
  align: "start",
  offset: 4,
  ...over,
});

describe("place", () => {
  it("下面放得下：贴着锚点下沿往下开，左对齐", () => {
    const p = place(base());
    expect(p).toMatchObject({ side: "bottom", left: 100, top: 236 });
    // 可用高度 = 800 - 232 - 4 - 8
    expect(p.maxHeight).toBe(556);
  });

  it("下面不够 min(面板高, 240)、上面更宽：翻到上面", () => {
    const p = place(base({ anchor: rect(100, 700, 120, 32), panel: { width: 200, height: 300 } }));
    expect(p.side).toBe("top");
    expect(p.top).toBe(700 - 4 - 300);
  });

  it("下面不够但上面更窄：不翻", () => {
    const p = place(base({ anchor: rect(100, 90, 120, 32), viewport: { width: 1200, height: 250 }, panel: { width: 200, height: 300 } }));
    expect(p.side).toBe("bottom");
  });

  it("下面放得下 240、放不下整块，上面放得下整块：翻到上面（只差几像素也不让列表滚起来裁掉最后一项）", () => {
    // 设置 → 录制 → 截屏间隔（1280×800，滚动在顶）：触发器 502–534，8 项列表自然高 264
    const p = place(base({ anchor: rect(500, 502.1, 140, 32), panel: { width: 140, height: 264 }, viewport: { width: 1280, height: 800 }, maxHeight: 320 }));
    // 下面 800 - 534.1 - 4 - 8 = 253.9：≥ 240（老规则不翻），但 < 264
    expect(p.side).toBe("top");
    expect(p.maxHeight).toBeGreaterThanOrEqual(264);
    expect(p.top).toBeCloseTo(502.1 - 4 - 264, 0);
  });

  it("整块高度按调用方的上限算：面板自然高 400、上限 320，下面 330 放得下上限：不翻", () => {
    const p = place(base({ anchor: rect(100, 430, 120, 32), panel: { width: 200, height: 400 }, viewport: { width: 1200, height: 804 }, maxHeight: 320 }));
    // 下面 804 - 462 - 4 - 8 = 330 ≥ 320
    expect(p.side).toBe("bottom");
    expect(p.maxHeight).toBe(320);
  });

  it("两边都放不下整块：仍按 240 那条规则（下面 ≥ 240 就不翻，列表在里面滚）", () => {
    const p = place(base({ anchor: rect(100, 300, 120, 32), panel: { width: 200, height: 600 }, viewport: { width: 1200, height: 600 } }));
    // 下面 600 - 332 - 4 - 8 = 256 ≥ 240；上面 300 - 4 - 56 = 240 < 600
    expect(p.side).toBe("bottom");
    expect(p.maxHeight).toBe(256);
  });

  it("首选上面、上面有标题栏挡着放不下：翻到下面（topGuard 默认 56）", () => {
    const p = place(base({ side: "top", anchor: rect(100, 120, 120, 32), panel: { width: 200, height: 200 } }));
    // 上面只有 120 - 4 - 56 = 60
    expect(p.side).toBe("bottom");
  });

  it("往上开时面板上沿绝不高于 topGuard，高度上限 = 锚点上方的空间", () => {
    const p = place(base({ side: "top", anchor: rect(100, 300, 120, 32), panel: { width: 200, height: 600 }, viewport: { width: 1200, height: 340 } }));
    expect(p.side).toBe("top");
    expect(p.maxHeight).toBe(300 - 4 - 56);
    expect(p.top).toBe(56);
  });

  it("水平夹进 [8, 视口宽 - 面板宽 - 8]", () => {
    expect(place(base({ anchor: rect(1100, 200, 80, 32) })).left).toBe(1200 - 200 - 8);
    expect(place(base({ anchor: rect(2, 200, 80, 32) })).left).toBe(8);
    // 面板比视口还宽：贴左边缘
    expect(place(base({ panel: { width: 1300, height: 100 } })).left).toBe(8);
  });

  it("align end / center", () => {
    expect(place(base({ align: "end" })).left).toBe(220 - 200);
    expect(place(base({ align: "center" })).left).toBe(100 + (120 - 200) / 2);
  });

  it("高度上限：取可用空间，调用方给了上限就再压一道；空间再小也给 120", () => {
    expect(place(base({ maxHeight: 320 })).maxHeight).toBe(320);
    const tight = place(base({ anchor: rect(100, 640, 120, 32), viewport: { width: 1200, height: 800 }, panel: { width: 200, height: 100 } }));
    // 下面 800-672-4-8 = 116 < 120，面板矮（100 < 116 不翻）：高度下限 120
    expect(tight.side).toBe("bottom");
    expect(tight.maxHeight).toBe(120);
  });

  it("matchWidth：最小宽度 = 锚点宽，并按这个宽度对齐 / 夹紧", () => {
    const p = place(base({ matchWidth: true, panel: { width: 80, height: 100 }, align: "end" }));
    expect(p.minWidth).toBe(120);
    expect(p.left).toBe(100);
    expect(place(base()).minWidth).toBeUndefined();
  });

  it("dpr 1.25 时 left / top 落在 0.8px 的整数倍上", () => {
    const p = place(base({ anchor: rect(100.3, 200.37, 120, 32.1), dpr: 1.25 }));
    for (const v of [p.left, p.top]) expect(Math.abs(v / 0.8 - Math.round(v / 0.8))).toBeLessThan(1e-9);
  });
});

describe("layerHost", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("锚点在已打开的 <dialog> 里：传送进那个对话框；否则进 body", () => {
    const body = { tag: "body" };
    vi.stubGlobal("document", { body });
    const dialog = { tag: "dialog" };
    const inDialog = { closest: (sel: string) => (sel === "dialog[open]" ? dialog : null) } as unknown as Element;
    const outside = { closest: () => null } as unknown as Element;
    expect(layerHost(inDialog)).toBe(dialog);
    expect(layerHost(outside)).toBe(body);
    expect(layerHost(null)).toBe(body);
  });
});

describe("measurePanel：撤掉上限量自然高度，不丢面板里的滚动位置", () => {
  /** 假面板：style.maxHeight 为空时读 offsetHeight 就像浏览器强制布局那样把滚着的列表夹回 0 */
  function fake() {
    type El = { scrollTop: number; scrollLeft: number; writes: number };
    const mk = (top = 0, left = 0): El => {
      let st = top;
      const el = {
        scrollLeft: left,
        writes: 0,
        get scrollTop() {
          return st;
        },
        set scrollTop(v: number) {
          el.writes++;
          st = v;
        },
      };
      return el;
    };
    const list = mk(360);
    const idle = mk();
    const panelState = mk(24);
    const style = { maxHeight: "320px" };
    const panel = {
      style,
      get scrollTop() {
        return panelState.scrollTop;
      },
      set scrollTop(v: number) {
        panelState.scrollTop = v;
      },
      scrollLeft: 0,
      querySelectorAll: () => [list, idle],
      offsetWidth: 180,
      get offsetHeight() {
        if (style.maxHeight === "") {
          list.scrollTop = 0;
          panelState.scrollTop = 0;
          return 960;
        }
        return 320;
      },
    };
    return { panel: panel as unknown as HTMLElement, list, idle, panelState, style };
  }

  it("量到的是自然尺寸；写好新上限后 restore 把列表和面板自己的滚动位置写回去", () => {
    const { panel, list, idle, panelState, style } = fake();
    const m = measurePanel(panel);
    expect(m).toMatchObject({ width: 180, height: 960 });
    expect(style.maxHeight).toBe("");
    // 撤掉上限那次布局把滚动夹回了 0（原来的 bug：高亮行被滚出视野）
    expect(list.scrollTop).toBe(0);
    style.maxHeight = "320px";
    m.restore();
    expect(list.scrollTop).toBe(360);
    expect(panelState.scrollTop).toBe(24);
    // 没滚过的元素不碰
    expect(idle.writes).toBe(0);
  });

  it("restore 时位置没变就不写（不触发多余的滚动事件）", () => {
    const { panel, list } = fake();
    const m = measurePanel(panel);
    list.scrollTop = 360;
    const before = list.writes;
    m.restore();
    expect(list.writes).toBe(before);
  });
});

describe("锚点露没露在外面：visiblePart / clipAncestors", () => {
  const vp = { width: 1280, height: 800 };
  /** 页面滚动区：顶到 48px 标题栏下沿 */
  const scroller = { left: 240, top: 48, right: 1280, bottom: 800 };

  it("触发器滚到标题栏底下（被滚动区整个裁掉，但还在视口里）：看不见", () => {
    expect(visiblePart({ left: 1020, top: 10, right: 1225, bottom: 42 }, [scroller], vp)).toBeNull();
    // 原来只看视口：bottom 42 > 0，算「还在」，面板跟进标题栏
    expect(visiblePart({ left: 1020, top: 10, right: 1225, bottom: 42 }, [], vp)).not.toBeNull();
  });

  it("露出一截：算看得见，返回露出的那部分", () => {
    expect(visiblePart({ left: 1020, top: 30, right: 1225, bottom: 62 }, [scroller], vp)).toEqual({ left: 1020, top: 48, right: 1225, bottom: 62 });
  });

  it("标题栏里的触发器（没有裁剪祖先）照常看得见；滚出视口的看不见", () => {
    expect(visiblePart({ left: 900, top: 8, right: 940, bottom: 40 }, [], vp)).not.toBeNull();
    expect(visiblePart({ left: 900, top: -40, right: 940, bottom: -8 }, [], vp)).toBeNull();
    expect(visiblePart({ left: 900, top: 810, right: 940, bottom: 842 }, [], vp)).toBeNull();
  });

  it("只裁一个方向的框（另一方向是无穷大）", () => {
    const xOnly = { left: 0, right: 500, top: -Infinity, bottom: Infinity };
    expect(visiblePart({ left: 520, top: 100, right: 600, bottom: 132 }, [xOnly], vp)).toBeNull();
    expect(visiblePart({ left: 100, top: 100, right: 200, bottom: 132 }, [xOnly], vp)).not.toBeNull();
  });

  type Fake = { name: string; parentElement: Fake | null; ownerDocument?: unknown };
  type S = { position: string; display: string; overflowX: string; overflowY: string };
  function tree(chain: Array<[string, Partial<S>]>) {
    // chain[0] 是锚点，往后依次是父、祖父……
    const styles = new Map<Fake, S>();
    const nodes: Fake[] = chain.map(([name]) => ({ name, parentElement: null }));
    nodes.forEach((n, i) => {
      n.parentElement = nodes[i + 1] ?? null;
      styles.set(n, { position: "static", display: "block", overflowX: "visible", overflowY: "visible", ...chain[i][1] });
    });
    const doc = { body: nodes.find((n) => n.name === "body"), documentElement: nodes.find((n) => n.name === "html") };
    nodes.forEach((n) => (n.ownerDocument = doc));
    const run = () =>
      clipAncestors(nodes[0] as unknown as Element, (e) => styles.get(e as unknown as Fake) as unknown as CSSStyleDeclaration).map((c) => ({
        name: (c.el as unknown as Fake).name,
        x: c.x,
        y: c.y,
      }));
    return run;
  }

  it("普通触发器：页面滚动区算，overflow: visible 的不算；到 body 为止", () => {
    const run = tree([
      ["trigger", {}],
      ["row", {}],
      ["canvas", { overflowX: "hidden", overflowY: "auto" }],
      ["main", {}],
      ["app", { overflowX: "hidden", overflowY: "hidden" }],
      ["body", { overflowX: "hidden", overflowY: "hidden" }],
      ["html", {}],
    ]);
    expect(run()).toEqual([
      { name: "canvas", x: true, y: true },
      { name: "app", x: true, y: true },
    ]);
  });

  it("绝对定位的触发器：跳过它包含块以下的 static 祖先（它们裁不到它）", () => {
    const run = tree([
      ["trigger", { position: "absolute" }],
      ["clipper", { overflowX: "hidden", overflowY: "hidden" }],
      ["positioned", { position: "relative", overflowX: "auto", overflowY: "auto" }],
      ["body", {}],
    ]);
    expect(run().map((c) => c.name)).toEqual(["positioned"]);
  });

  it("碰到 position: fixed（顶层里的模态对话框 / 弹层面板）就停", () => {
    const run = tree([
      ["trigger", {}],
      ["dialog-body", { overflowX: "hidden", overflowY: "auto" }],
      ["dialog", { position: "fixed", overflowX: "auto", overflowY: "auto" }],
      ["page", { overflowX: "hidden", overflowY: "auto" }],
      ["body", {}],
    ]);
    expect(run().map((c) => c.name)).toEqual(["dialog-body", "dialog"]);
  });

  it("display: contents / 行内元素不裁；overflow-x: clip 只裁横向", () => {
    const run = tree([
      ["trigger", {}],
      ["contents", { display: "contents", overflowX: "hidden", overflowY: "hidden" }],
      ["inline", { display: "inline", overflowX: "hidden", overflowY: "hidden" }],
      ["strip", { overflowX: "clip", overflowY: "visible" }],
      ["body", {}],
    ]);
    expect(run()).toEqual([{ name: "strip", x: true, y: false }]);
  });
});

describe("anchorCovered：被同一画层里的东西（sticky 页头）整个盖住算看不见", () => {
  type Fake = { name: string; parent: Fake | null; layer: boolean };
  /** 假元素：contains 按父链算；closest(":popover-open, dialog[open]") 找带 layer 标记的祖先 */
  function el(name: string, parent: Fake | null = null, layer = false): Fake & Element {
    const self = { name, parent, layer } as Fake & Record<string, unknown>;
    self.contains = (other: Fake | null) => {
      for (let n = other; n; n = n.parent) if (n === self) return true;
      return false;
    };
    self.closest = () => {
      for (let n: Fake | null = self; n; n = n.parent) if (n.layer) return n;
      return null;
    };
    return self as unknown as Fake & Element;
  }
  const part = { left: 1000, top: 70, right: 1200, bottom: 102 };

  it("触发器滚到 sticky 页头底下：每个取样点命中的都是页头 → 盖住了", () => {
    const scroller = el("scroller");
    const header = el("header", scroller);
    const headerIcon = el("svg", header);
    const trigger = el("trigger", scroller);
    expect(anchorCovered(trigger, part, () => headerIcon)).toBe(true);
    expect(anchorCovered(trigger, part, () => header)).toBe(true);
  });

  it("露出来一点（有一个取样点命中触发器或它里面的元素）：看得见", () => {
    const scroller = el("scroller");
    const header = el("header", scroller);
    const trigger = el("trigger", scroller);
    const label = el("label", trigger);
    let n = 0;
    expect(anchorCovered(trigger, part, () => (n++ === 3 ? label : header))).toBe(false);
  });

  it("命中的是别的画层（自己的面板 / 别的弹层 / 对话框）、锚点的祖先、或什么都没命中：不算盖住", () => {
    const scroller = el("scroller");
    const trigger = el("trigger", scroller);
    const panel = el("panel", null, true);
    expect(anchorCovered(trigger, part, () => el("opt", panel))).toBe(false);
    expect(anchorCovered(trigger, part, () => scroller)).toBe(false);
    expect(anchorCovered(trigger, part, () => null)).toBe(false);
  });

  it("锚点在模态对话框里：同一个对话框里的 sticky 页头算盖住；取样点都落在露出部分里", () => {
    const dialog = el("dialog", null, true);
    const header = el("header", dialog);
    const trigger = el("trigger", dialog);
    const points: Array<[number, number]> = [];
    expect(
      anchorCovered(trigger, part, (x, y) => {
        points.push([x, y]);
        return header;
      }),
    ).toBe(true);
    expect(points.length).toBeGreaterThan(1);
    for (const [x, y] of points) {
      expect(x).toBeGreaterThan(part.left);
      expect(x).toBeLessThan(part.right);
      expect(y).toBeGreaterThan(part.top);
      expect(y).toBeLessThan(part.bottom);
    }
  });
});

describe("watchMove：锚点挪了位置（尺寸不变）时通知重摆", () => {
  type Made = { rootMargin: string; threshold: number; report: (ratio: number) => void; disconnected: boolean };
  /** 假 IntersectionObserver：记下每次挂的 rootMargin / threshold，测试手动报相交比例 */
  function fakeIO() {
    const made: Made[] = [];
    class IO {
      rec: Made;
      constructor(cb: (e: Array<{ intersectionRatio: number }>) => void, opts: { rootMargin: string; threshold: number }) {
        this.rec = { ...opts, report: (ratio) => cb([{ intersectionRatio: ratio }]), disconnected: false };
        made.push(this.rec);
      }
      observe() {}
      disconnect() {
        this.rec.disconnected = true;
      }
    }
    return { IO: IO as unknown as IOCtor, made, live: () => made.filter((m) => !m.disconnected) };
  }
  const anchorAt = (box: { left: number; top: number; width: number; height: number }) =>
    ({ getBoundingClientRect: () => ({ ...box, right: box.left + box.width, bottom: box.top + box.height }) }) as unknown as Element;
  const viewport = () => ({ width: 1280, height: 800 });

  it("根收成锚点的矩形；第一次报到（比例 1）不算挪；之后比例一变就通知并按新位置重挂", () => {
    const box = { left: 647.4, top: 500, width: 200, height: 32 };
    const { IO, made, live } = fakeIO();
    const onMove = vi.fn();
    const stop = watchMove(anchorAt(box), onMove, { IO, viewport });
    expect(made).toHaveLength(1);
    // 上 500；右 1280 - 847.4 = 432.6 → 432；下 800 - 532 = 268；左 647.4 → 647（都往里收）
    expect(made[0].rootMargin).toBe("-500px -432px -268px -647px");
    expect(made[0].threshold).toBe(1);
    made[0].report(1);
    expect(onMove).not.toHaveBeenCalled();
    // Ctrl+B 收起侧栏：触发器左移 92px，和原来那块矩形不再重合
    box.left = 555.4;
    made[0].report(0.2);
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(made[0].disconnected).toBe(true);
    expect(live()).toHaveLength(1);
    expect(live()[0].rootMargin).toBe("-500px -524px -268px -555px");
    stop();
    expect(live()).toHaveLength(0);
  });

  it("过渡里一帧一帧地挪：重挂之后第一次报到时已经又挪了一截，照样通知（不当成被裁掉一截拿去当基准）", () => {
    const box = { left: 647, top: 500, width: 571, height: 35 };
    const { IO, made, live } = fakeIO();
    const onMove = vi.fn();
    watchMove(anchorAt(box), onMove, { IO, viewport });
    made[0].report(1);
    box.left = 600; // 侧栏收起过渡的一帧
    made[0].report(0.9);
    expect(onMove).toHaveBeenCalledTimes(1);
    box.left = 557; // 重挂之后、新观察者第一次报到之前又挪了
    live()[0].report(0.93);
    expect(onMove).toHaveBeenCalledTimes(2);
    expect(live()[0].threshold).toBe(1);
    box.left = 555; // 过渡最后一帧只挪 2px：仍然看得出来
    live()[0].report(0.9965);
    expect(onMove).toHaveBeenCalledTimes(3);
    expect(live()[0].rootMargin).toBe("-500px -154px -265px -555px");
  });

  it("锚点本来就被滚动区裁掉一截：第一次报到的比例当基准重挂一次，不算挪；只重挂一次", () => {
    const { IO, made, live } = fakeIO();
    const onMove = vi.fn();
    watchMove(anchorAt({ left: 10, top: 40, width: 100, height: 32 }), onMove, { IO, viewport });
    made[0].report(0.5);
    expect(onMove).not.toHaveBeenCalled();
    expect(live()).toHaveLength(1);
    expect(live()[0].threshold).toBe(0.5);
    // 基准挂上后报到的比例有一点误差：不再来回重挂
    live()[0].report(0.5000001);
    expect(live()).toHaveLength(1);
    expect(onMove).not.toHaveBeenCalled();
    live()[0].report(0.3);
    expect(onMove).toHaveBeenCalledTimes(1);
  });

  it("没有尺寸的锚点不挂；没有 IntersectionObserver 时什么都不做", () => {
    const { IO, made } = fakeIO();
    watchMove(anchorAt({ left: 0, top: 0, width: 0, height: 0 }), vi.fn(), { IO, viewport });
    expect(made).toHaveLength(0);
    vi.stubGlobal("IntersectionObserver", undefined);
    try {
      expect(() => watchMove(anchorAt({ left: 0, top: 0, width: 10, height: 10 }), vi.fn(), { viewport })()).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

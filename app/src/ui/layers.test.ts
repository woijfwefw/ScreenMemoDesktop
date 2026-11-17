/**
 * 浮层栈（ui/layers.ts）：Esc 只收最上面一层、点到外面收掉上面的层、对话框遮罩上的那一下被吃掉，
 * 模态对话框打开时收掉和打开它的元素无关的层（dismissAbove），
 * 以及「套件监听器先注册」时页面自己的 Esc 处理能看出还有浮层开着、先让路（动态页的列表 / 抽屉也照这个写）。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createLayerStack, createPressGuard, createPressTracker, type DismissReason, type LayerEntry } from "./layers";

/** 假节点：contains 按 id 集合判断 */
type FakeNode = { id: string };
const node = (id: string) => ({ id }) as unknown as Node & FakeNode;

function layer(owns: string[], host?: Node): LayerEntry & { calls: DismissReason[] } {
  const calls: DismissReason[] = [];
  return {
    calls,
    contains: (n) => owns.includes((n as unknown as FakeNode).id),
    dismiss: (r) => void calls.push(r),
    host: host as unknown as Element | undefined,
  };
}

function keyEvent(key: string, over: Partial<{ defaultPrevented: boolean; isComposing: boolean }> = {}) {
  return {
    key,
    defaultPrevented: false,
    isComposing: false,
    ...over,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    stopImmediatePropagation: vi.fn(),
  };
}

describe("createLayerStack · Esc", () => {
  it("只收起最上面一层，并 preventDefault + 停止传播", () => {
    const s = createLayerStack();
    const a = layer(["a"]);
    const b = layer(["b"]);
    s.push(a);
    s.push(b);
    const e = keyEvent("Escape");
    s.onKeyDown(e);
    expect(b.calls).toEqual(["escape"]);
    expect(a.calls).toEqual([]);
    expect(e.preventDefault).toHaveBeenCalled();
    expect(e.stopPropagation).toHaveBeenCalled();
    expect(e.stopImmediatePropagation).toHaveBeenCalled();
  });

  it("已经被处理过（defaultPrevented）、输入法合成中、不是 Esc、栈空：都不动", () => {
    const s = createLayerStack();
    const a = layer(["a"]);
    s.push(a);
    for (const e of [keyEvent("Escape", { defaultPrevented: true }), keyEvent("Escape", { isComposing: true }), keyEvent("Enter")]) {
      s.onKeyDown(e);
      expect(e.preventDefault).not.toHaveBeenCalled();
    }
    expect(a.calls).toEqual([]);
    const empty = createLayerStack();
    const e = keyEvent("Escape");
    empty.onKeyDown(e);
    expect(e.preventDefault).not.toHaveBeenCalled();
  });

  it("push 返回的函数把层移出；size 跟着变", () => {
    const s = createLayerStack();
    const offA = s.push(layer(["a"]));
    const offB = s.push(layer(["b"]));
    expect(s.size()).toBe(2);
    offA();
    expect(s.size()).toBe(1);
    offB();
    offB();
    expect(s.size()).toBe(0);
  });
});

describe("createLayerStack · 点到外面", () => {
  it("点在外面：所有层都以 outside 收起，点击照常穿透", () => {
    const s = createLayerStack();
    const a = layer(["a"]);
    const b = layer(["b"]);
    s.push(a);
    s.push(b);
    expect(s.onPointerDown(node("page"))).toBe(false);
    expect(a.calls).toEqual(["outside"]);
    expect(b.calls).toEqual(["outside"]);
  });

  it("点在触发器 / 面板上（refs 里）：不收起", () => {
    const s = createLayerStack();
    const a = layer(["trigger", "panel"]);
    s.push(a);
    s.onPointerDown(node("trigger"));
    s.onPointerDown(node("panel"));
    expect(a.calls).toEqual([]);
  });

  it("嵌套：点在下层（弹层）里，只收起上层（弹层里的下拉）", () => {
    const s = createLayerStack();
    const parent = layer(["popover"]);
    const child = layer(["select"]);
    s.push(parent);
    s.push(child);
    s.onPointerDown(node("popover"));
    expect(child.calls).toEqual(["outside"]);
    expect(parent.calls).toEqual([]);
    s.onPointerDown(node("select"));
    expect(child.calls).toEqual(["outside"]);
  });

  it("下拉传送进模态对话框：按在对话框本身（遮罩 / 留白）上只收下拉，这一下被吃掉", () => {
    const s = createLayerStack();
    const dialog = node("dialog");
    const select = layer(["select"], dialog);
    s.push(select);
    expect(s.onPointerDown(dialog)).toBe(true);
    expect(select.calls).toEqual(["outside"]);
    // 点在对话框里的别处：收起下拉，但点击照常交给对话框里的控件
    const again = layer(["select"], dialog);
    s.push(again);
    expect(s.onPointerDown(node("field"))).toBe(false);
    expect(again.calls).toEqual(["outside"]);
  });

  it("目标为空 / 栈空：什么都不做", () => {
    const s = createLayerStack();
    expect(s.onPointerDown(node("x"))).toBe(false);
    const a = layer(["a"]);
    s.push(a);
    expect(s.onPointerDown(null)).toBe(false);
    expect(a.calls).toEqual([]);
  });
});

describe("createLayerStack · dismissAbove（模态对话框打开时）", () => {
  it("打开它的元素在某一层里：只收那一层上面的；不在任何层里：全部以 outside 收起；不吃事件", () => {
    const s = createLayerStack();
    const popover = layer(["popover", "opener-in-pop"]);
    const select = layer(["select"]);
    s.push(popover);
    s.push(select);
    s.dismissAbove(node("opener-in-pop"));
    expect(select.calls).toEqual(["outside"]);
    expect(popover.calls).toEqual([]);

    const t = createLayerStack();
    const a = layer(["a"]);
    const b = layer(["b"]);
    t.push(a);
    t.push(b);
    t.dismissAbove(node("fill-button"));
    expect(b.calls).toEqual(["outside"]);
    expect(a.calls).toEqual(["outside"]);
  });

  it("栈空：什么都不做", () => {
    const s = createLayerStack();
    expect(() => s.dismissAbove(node("x"))).not.toThrow();
  });
});

describe("页面 Esc 处理与浮层栈的先后", () => {
  /** 模拟 document 上同一阶段的两个监听器：按注册顺序执行，stopImmediatePropagation 截断后面的 */
  function dispatch(listeners: Array<(e: ReturnType<typeof keyEvent>) => void>, e: ReturnType<typeof keyEvent>) {
    let stopped = false;
    e.stopImmediatePropagation.mockImplementation(() => {
      stopped = true;
    });
    for (const l of listeners) {
      if (stopped) break;
      l(e);
    }
  }

  it("套件监听器先注册：浮层开着时 Esc 只收浮层，页面的「收起侧栏」不会执行", () => {
    const s = createLayerStack();
    const popover = layer(["popover"]);
    s.push(popover);
    const closeRail = vi.fn();
    // AI 页的写法：还有套件浮层开着、或者已经被处理过，就让路
    const page = (e: ReturnType<typeof keyEvent>) => {
      if (e.key !== "Escape" || e.defaultPrevented || s.size() > 0) return;
      closeRail();
    };
    dispatch([(e) => s.onKeyDown(e), page], keyEvent("Escape"));
    expect(popover.calls).toEqual(["escape"]);
    expect(closeRail).not.toHaveBeenCalled();
  });

  it("即使页面的监听器排在前面（比如热更新后重挂），看 size() 也能先让路", () => {
    const s = createLayerStack();
    const popover = layer(["popover"]);
    s.push(popover);
    const closeRail = vi.fn();
    const page = (e: ReturnType<typeof keyEvent>) => {
      if (e.key !== "Escape" || e.defaultPrevented || s.size() > 0) return;
      closeRail();
    };
    dispatch([page, (e) => s.onKeyDown(e)], keyEvent("Escape"));
    expect(closeRail).not.toHaveBeenCalled();
    expect(popover.calls).toEqual(["escape"]);
  });

  it("React 的 onKeyDown 先于 document 上的浮层栈：页面处理器自己不让路，就会先关掉底下的东西（动态页原来的样子）", () => {
    const s = createLayerStack();
    const popover = layer(["popover"]);
    s.push(popover);
    const closeDrawer = vi.fn();
    // 动态页列表 / 抽屉原来的写法：不看浮层栈，处理掉还 preventDefault，浮层栈随后看到 defaultPrevented 就不管了
    const unguarded = (e: ReturnType<typeof keyEvent>) => {
      if (e.key !== "Escape") return;
      e.defaultPrevented = true;
      closeDrawer();
    };
    const e = keyEvent("Escape");
    dispatch([unguarded, (ev) => s.onKeyDown(ev)], e);
    expect(closeDrawer).toHaveBeenCalledTimes(1);
    expect(popover.calls).toEqual([]);

    // 现在的写法：还有浮层开着就直接 return，这一下归浮层栈
    const closeDrawer2 = vi.fn();
    const guarded = (ev: ReturnType<typeof keyEvent>) => {
      if (ev.key !== "Escape" || s.size() > 0) return;
      ev.defaultPrevented = true;
      closeDrawer2();
    };
    dispatch([guarded, (ev) => s.onKeyDown(ev)], keyEvent("Escape"));
    expect(closeDrawer2).not.toHaveBeenCalled();
    expect(popover.calls).toEqual(["escape"]);
  });

  it("动态页列表和抽屉的 Esc 分支：先看 hasOpenLayer()，还有浮层开着就让给浮层栈", () => {
    const code = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [file, firstAction] of [
      ["../pages/Dynamics.tsx", "closeDrawer()"],
      ["../pages/dynamics/Drawer.tsx", "p.onClose()"],
    ] as const) {
      const src = code(file);
      const at = src.indexOf('if (e.key === "Escape") {');
      expect(at, `${file} 里的 Esc 分支`).toBeGreaterThan(0);
      const branch = src.slice(at, src.indexOf(firstAction, at));
      expect(branch, file).toMatch(/if \(hasOpenLayer\(\)\) return;/);
    }
  });

  it("没有浮层时，页面照常处理 Esc", () => {
    const s = createLayerStack();
    const closeRail = vi.fn();
    const page = (e: ReturnType<typeof keyEvent>) => {
      if (e.key !== "Escape" || e.defaultPrevented || s.size() > 0) return;
      closeRail();
    };
    dispatch([(e) => s.onKeyDown(e), page], keyEvent("Escape"));
    expect(closeRail).toHaveBeenCalledTimes(1);
  });
});

describe("按压记录 + 触发器的「同一下按压」守卫（点 <label for> 关掉下拉，不再闪一下又打开）", () => {
  /** 手动推进的定时器：flush() 相当于这个任务结束、下一个任务开始 */
  function clock() {
    let timers: Array<{ fn: () => void; ms: number }> = [];
    return {
      defer: (fn: () => void, ms: number) => void timers.push({ fn, ms }),
      /** 跑掉 ≤ ms 的定时器 */
      flush(ms = 0) {
        const due = timers.filter((t) => t.ms <= ms);
        timers = timers.filter((t) => t.ms > ms);
        for (const t of due) t.fn();
      },
    };
  }

  it("pointerdown 开始一下按压；click 派发完的下一个任务结束；pointerup 之后没等到 click 也会到点结束", () => {
    const c = clock();
    const p = createPressTracker(c.defer);
    expect(p.current()).toBe(0);
    p.down();
    const first = p.current();
    expect(first).not.toBe(0);
    p.up();
    c.flush(0);
    // 还在等这一下的 click
    expect(p.current()).toBe(first);
    p.end();
    c.flush(0);
    expect(p.current()).toBe(0);

    p.down();
    p.up();
    c.flush(10_000);
    expect(p.current()).toBe(0);
  });

  it("旧按压的定时器不会结束新的按压", () => {
    const c = clock();
    const p = createPressTracker(c.defer);
    p.down();
    p.end();
    p.down();
    const second = p.current();
    c.flush(0);
    expect(p.current()).toBe(second);
  });

  it("开着时点它的标签：这一下按压收起列表，标签转来的 click 被吞掉；下一下按压照常打开", () => {
    const c = clock();
    const p = createPressTracker(c.defer);
    const g = createPressGuard(p);
    // pointerdown 落在标签上 → 浮层栈算点到外面 → 收起
    p.down();
    g.dismissed();
    p.up();
    // 标签的激活行为把 click 转给触发器（同一个任务）
    p.end();
    expect(g.swallowClick()).toBe(true);
    c.flush(0);
    // 下一下按压点标签 / 触发器：照常打开
    p.down();
    expect(g.swallowClick()).toBe(false);
  });

  it("只吞一次；点到外面的别处收起后，下一下按压点触发器照常打开", () => {
    const c = clock();
    const p = createPressTracker(c.defer);
    const g = createPressGuard(p);
    p.down();
    g.dismissed();
    expect(g.swallowClick()).toBe(true);
    expect(g.swallowClick()).toBe(false);

    p.down();
    g.dismissed();
    p.up();
    p.end();
    c.flush(0);
    p.down();
    expect(g.swallowClick()).toBe(false);
  });

  it("没有按压时收起（Tab 走 / Esc / 窗口失焦）：之后键盘、读屏软件发来的 click 照常打开", () => {
    const c = clock();
    const p = createPressTracker(c.defer);
    const g = createPressGuard(p);
    g.dismissed();
    expect(g.swallowClick()).toBe(false);

    // 按压收起、按压结束后，读屏软件的 click（不带按压）
    p.down();
    g.dismissed();
    p.up();
    p.end();
    c.flush(0);
    expect(g.swallowClick()).toBe(false);
  });
});

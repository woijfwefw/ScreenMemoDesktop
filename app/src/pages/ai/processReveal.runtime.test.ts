/**
 * 「在过程里看 ›」的契约（processReveal.ts，第 0 步）：
 * - 按 toolCallId 找过程列表里的那一行（分桶合并后照样找得到）；
 * - revealInProcess：覆盖式右栏先关，再发请求，seq 单调递增；clearProcessReveal 只清自己那一次；
 * - 过程列表挂着（useProcessRevealConsumer）时 useCanRevealInProcess 为真，卸载后为假；按回答分开计数。
 * 真的用 react-dom/client 挂载，DOM 是 testing/miniDom。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installMiniDom } from "../../testing/miniDom";

const dom = installMiniDom();
const { document } = dom;

const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const reveal = await import("./processReveal");
const { processRevealStore, processRevealConsumers, revealInProcess, clearProcessReveal, rowForToolCall, toolCallIdOf } = reveal;

type ProcessItem = import("./toolPresenter").ProcessItem;

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
afterAll(async () => {
  await settle();
  dom.uninstall();
});
afterEach(() => {
  processRevealStore.set(null);
});

const step = (key: string, toolCallId?: string) => ({ type: "tool", key, part: toolCallId ? { toolCallId } : {} }) as any;
const items: ProcessItem[] = [
  { type: "reasoning", key: "r", text: "想一想", status: "done" },
  { type: "row", key: "m:tA", members: [step("m:tA", "A"), step("m:tB", "B")] } as any,
  { type: "note", key: "n", text: "说明" },
  { type: "row", key: "m:tC", members: [step("m:tC", "C")] } as any,
];

describe("按 toolCallId 定位", () => {
  it("找包含这次调用的那一行（合并进同一桶的第二次调用也找得到）", () => {
    expect(rowForToolCall(items, "A")?.key).toBe("m:tA");
    expect(rowForToolCall(items, "B")?.key).toBe("m:tA");
    expect(rowForToolCall(items, "C")?.key).toBe("m:tC");
    expect(rowForToolCall(items, "Z")).toBeNull();
    expect(toolCallIdOf(step("k", "exec-1"))).toBe("exec-1");
    expect(toolCallIdOf(step("k"))).toBeNull();
    expect(toolCallIdOf(null)).toBeNull();
  });
});

describe("请求", () => {
  it("覆盖式右栏先关；seq 递增；只清自己那一次", () => {
    const closeAside = vi.fn();
    revealInProcess({ asideMode: "overlay", closeAside }, "turn1", "A");
    expect(closeAside).toHaveBeenCalledTimes(1);
    const first = processRevealStore.get()!;
    expect(first).toMatchObject({ turnId: "turn1", toolCallId: "A" });

    revealInProcess({ asideMode: "docked", closeAside }, "turn1", "A");
    expect(closeAside).toHaveBeenCalledTimes(1);
    const second = processRevealStore.get()!;
    expect(second.seq).toBeGreaterThan(first.seq);

    clearProcessReveal(first.seq);
    expect(processRevealStore.get()).toBe(second);
    clearProcessReveal(second.seq);
    expect(processRevealStore.get()).toBeNull();

    revealInProcess({ asideMode: "docked", closeAside }, "turn1", "");
    expect(processRevealStore.get()).toBeNull();
  });
});

describe("过程列表登记", () => {
  it("挂着时链接可用、卸载后不可用；按回答分开计数", async () => {
    const seen: Record<string, boolean[]> = { t1: [], t2: [] };
    const Consumer = ({ turnId }: { turnId: string }) => {
      reveal.useProcessRevealConsumer(turnId);
      return null;
    };
    const Probe = ({ turnId }: { turnId: string }) => {
      seen[turnId].push(reveal.useCanRevealInProcess(turnId));
      return null;
    };
    const container = document.createElement("div") as any;
    const root = createRoot(container);
    const render = (consumers: string[]) =>
      flushSync(() =>
        root.render(h("div", null, ...consumers.map((id, i) => h(Consumer, { key: `${id}-${i}`, turnId: id })), h(Probe, { turnId: "t1" }), h(Probe, { turnId: "t2" }))),
      );

    render(["t1", "t1"]);
    await settle();
    expect(processRevealConsumers.get()).toEqual({ t1: 2 });
    expect(seen.t1.at(-1)).toBe(true);
    expect(seen.t2.at(-1)).toBe(false);

    render(["t1"]);
    await settle();
    expect(processRevealConsumers.get()).toEqual({ t1: 1 });
    expect(seen.t1.at(-1)).toBe(true);

    render(["t2"]);
    await settle();
    expect(processRevealConsumers.get()).toEqual({ t2: 1 });
    expect(seen.t1.at(-1)).toBe(false);
    expect(seen.t2.at(-1)).toBe(true);

    flushSync(() => root.unmount());
    expect(processRevealConsumers.get()).toEqual({});
  });

  it("useProcessRevealRequest 只给这条回答的请求", async () => {
    const got: (string | null)[] = [];
    const Probe = () => {
      got.push(reveal.useProcessRevealRequest("t1")?.toolCallId ?? null);
      return null;
    };
    const root = createRoot(document.createElement("div") as any);
    flushSync(() => root.render(h(Probe)));
    revealInProcess({ asideMode: "docked", closeAside: () => {} }, "t2", "X");
    await settle();
    expect(got.at(-1)).toBeNull();
    revealInProcess({ asideMode: "docked", closeAside: () => {} }, "t1", "Y");
    await settle();
    expect(got.at(-1)).toBe("Y");
    flushSync(() => root.unmount());
  });
});

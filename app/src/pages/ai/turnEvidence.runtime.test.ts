/**
 * useTurnEvidence / 证据索引的开销（D03 复查）：
 * - segApps 只给正文引用的动态：正文没引用的一轮（工具用到了几十段）挂载时不问 ai_segment_rows；引用了的只问引用的那几段；
 * - conversationIndexOf：内容没变的新线程数组，第一个订阅者比过一次之后，后面的订阅者直接拿到同一个对象（不再逐段比）；
 * - blurbOf：切句器按语言复用、结果按原文记住（流式时每批 token 都对全部工具结果重跑一遍）。
 * react-dom/client + assistant-ui 的 external store 运行时真的挂载，DOM 是 testing/miniDom。
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { installMiniDom } from "../../testing/miniDom";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
vi.stubGlobal("ResizeObserver", NoopObserver);
vi.stubGlobal("MutationObserver", NoopObserver);
const calls = vi.hoisted(() => [] as { cmd: string; args: any }[]);
vi.mock("../../platform", () => ({
  invoke: vi.fn(async (cmd: string, args: any) => {
    calls.push({ cmd, args });
    if (cmd === "ai_segment_rows") return { rows: args.ids.map((id: number) => ({ id, rootId: id, startTime: 0, endTime: 60_000, apps: ["Code.exe"], frameCount: 3, thumbId: null })) };
    return null;
  }),
  convertFileSrc: (p: string) => p,
  Channel: class {},
}));

const dom = installMiniDom();
const { document } = dom;
const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { AssistantRuntimeProvider, ThreadPrimitive, useAuiState, useExternalStoreRuntime } = await import("@assistant-ui/react");
const { AiPageContext, createStore } = await import("./context");
const { blurbOf, conversationIndexOf, evidenceIndexOf, useTurnEvidence } = await import("./useEvidence");

const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
afterAll(async () => {
  await settle();
  dom.uninstall();
});

const pad = (n: number) => String(n).padStart(2, "0");
/** 工具用到了 n 段动态的一轮；text 是正文 */
const assistantTurn = (base: number, n: number, text: string) => ({
  id: `a${base}`,
  role: "assistant",
  parts: [
    {
      type: "tool-search_segments",
      toolCallId: `c${base}`,
      state: "output-available",
      input: {},
      output: {
        segments: Array.from({ length: n }, (_, i) => ({
          segment_id: base + i,
          start_local: `2026-11-12 ${pad(8 + (i % 10))}:00:00`,
          end_local: `2026-11-12 ${pad(8 + (i % 10))}:05:00`,
          summary: "标题\n在写代码。",
        })),
      },
    },
    { type: "text", text },
  ],
  metadata: { startedAt: 1, finishedAt: 2 },
});

let lastApps: (id: number) => readonly string[] = () => [];
function mount(messages: any[]) {
  const page = {
    evidence: { getFrame: () => undefined, collectFrames: () => {}, framesVersion: 0, hover: createStore(null) },
    appName: (id: string | null) => id ?? "",
    icons: {},
    nav: { openViewer: vi.fn(), openSegment: vi.fn(), locateInTimeline: vi.fn() },
  } as any;
  const Probe = () => {
    const role = useAuiState((s: any) => s.message.role);
    if (role !== "assistant") return null;
    return h(Turn);
  };
  const Turn = () => {
    const turn = useTurnEvidence();
    lastApps = turn.segApps;
    return null;
  };
  function Harness() {
    const runtime = useExternalStoreRuntime({
      messages,
      isRunning: false,
      convertMessage: (m: any) => ({ id: m.id, role: m.role, content: [{ type: "text" as const, text: m.parts.find((p: any) => p.type === "text")?.text ?? "" }] }),
      onNew: async () => {},
    });
    return h(AiPageContext.Provider, { value: page }, h(AssistantRuntimeProvider, { runtime, children: h(ThreadPrimitive.Messages, { children: () => h(Probe) }) }));
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  flushSync(() => root.render(h(Harness)));
  return { unmount: () => flushSync(() => root.unmount()) };
}

describe("segApps 只问正文引用的动态", () => {
  it("正文没引用（工具用到了 80 段）：挂载时不问 ai_segment_rows；引用了的只问引用的那几段", async () => {
    calls.length = 0;
    const uncited = mount([{ id: "u1", role: "user", parts: [{ type: "text", text: "q" }] }, assistantTurn(1000, 80, "今天主要在写代码。")]);
    await settle();
    expect(calls.filter((c) => c.cmd === "ai_segment_rows")).toEqual([]);
    uncited.unmount();

    calls.length = 0;
    const cited = mount([{ id: "u2", role: "user", parts: [{ type: "text", text: "q" }] }, assistantTurn(2000, 80, "下午在写代码 [seg:2005]。")]);
    await settle();
    const rows = calls.filter((c) => c.cmd === "ai_segment_rows");
    expect(rows.map((c) => c.args.ids)).toEqual([[2005]]);
    expect(lastApps(2005)).toEqual(["Code.exe"]);
    cited.unmount();
  });
});

describe("conversationIndexOf", () => {
  it("内容没变的新线程数组：返回同一个对象，而且这个数组之后直接命中缓存（后面的订阅者不再逐段比）", () => {
    const a = [assistantTurn(3000, 30, "x")];
    const first = conversationIndexOf(a);
    // 流式时线程数组每批都换新（内容一样）
    const b = [...a];
    expect(conversationIndexOf(b)).toBe(first);
    expect(evidenceIndexOf(b)).toBe(first);
    // 内容变了：换新对象
    const c = [...a, assistantTurn(4000, 2, "y")];
    expect(conversationIndexOf(c)).not.toBe(first);
  });
});

describe("blurbOf", () => {
  it("切句器按语言复用（几百段摘要不再各 new 一个 Intl.Segmenter）；同一段摘要结果不变", () => {
    const Real = Intl.Segmenter;
    let created = 0;
    (Intl as any).Segmenter = class extends Real {
      constructor(...args: any[]) {
        super(...(args as [any, any]));
        created += 1;
      }
    };
    try {
      const out: (string | undefined)[] = [];
      for (let i = 0; i < 300; i += 1) out.push(blurbOf(`第 ${i} 段的标题\n在第 ${i} 个窗口里写代码。然后看了文档。`));
      expect(created).toBeLessThanOrEqual(1);
      expect(out[7]).toBe("在第 7 个窗口里写代码。");
      expect(blurbOf("第 7 段的标题\n在第 7 个窗口里写代码。然后看了文档。")).toBe(out[7]);
      expect(blurbOf("只有标题")).toBeUndefined();
      expect(blurbOf("只有标题")).toBeUndefined();
    } finally {
      (Intl as any).Segmenter = Real;
    }
  });
});

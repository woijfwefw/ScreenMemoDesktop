/**
 * 主界面的刷新时机（真的挂载整个 App：react-dom/client + testing/miniDom；setInterval 和 Date 用假的，React 的调度照常）：
 * - 选中今天、ScreenMemo 在前台不存新帧（todayCount 不变）：OCR 写完切过来之前那几帧的文字后，day_ocr_progress 的签名变了，
 *   day_frames 重拉（查看器里的文字取自这些帧）；新帧进来时只重拉一次，不再另外跟 todayCount 拉；
 * - 窗口隐藏 2 分钟以上：engine_status 不轮询，30 秒一跳的「现在」照样让主界面重渲染，侧栏不能因此变成「已暂停」；
 *   可见时引擎心跳真的停了，90 秒后照样判成「已暂停」。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MiniElement, installMiniDom, miniEvent } from "./testing/miniDom";

const store = new Map<string, string>([
  ["sm_lang", "zh"],
  ["sm_onboarded", "1"],
]);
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
vi.stubGlobal("IntersectionObserver", NoopObserver);

const backend = vi.hoisted(() => ({
  todayCount: 1,
  /** day_ocr_progress 的签名（NULL 记成「-」） */
  signature: "-:1",
  frames: [] as Record<string, unknown>[],
  /** 不为 null = 引擎卡住了，心跳停在这个时间；否则每次问都是刚写的心跳 */
  frozenHeartbeat: null as number | null,
  calls: [] as { cmd: string; args: any }[],
}));
vi.mock("./platform", () => ({
  invoke: vi.fn(async (cmd: string, args?: any) => {
    backend.calls.push({ cmd, args });
    switch (cmd) {
      case "home_stats":
        return {
          totalCount: backend.todayCount,
          todayCount: backend.todayCount,
          lastCapturedAt: null,
          devices: [],
          days: [],
          dayCount: 1,
          appCount: 0,
          totalSize: 0,
          starredCount: 0,
        };
      case "engine_status":
        return { running: true, pid: 4242, lastHeartbeatMs: backend.frozenHeartbeat ?? Date.now() - 2_000 };
      case "engine_settings":
        return { captureIntervalMs: 5000, phashThreshold: 12, autoStart: false, openAtLogin: false, openAtLoginAck: true };
      case "day_frames":
        return backend.frames.map((f) => ({ ...f }));
      case "day_ocr_progress":
        return backend.signature;
      case "list_installed_apps":
      case "day_segments":
        return [];
      default:
        return null;
    }
  }),
  convertFileSrc: (p: string) => p,
  Channel: class {},
}));

const dom = installMiniDom();
const { document, window } = dom;
// 宽窗口：侧栏展开，录制开关旁边有「录制中 / 已暂停」的文字
Object.assign(window as any, { getSelection: () => null, innerWidth: 1600 });
// miniDom 只认「tag[attr].class」这种顺序，时间线里有「.class[attr]」的写法：换个顺序再交给它
const baseMatches = MiniElement.prototype.matches;
MiniElement.prototype.matches = function (this: MiniElement, selector: string) {
  return baseMatches.call(this, selector.replace(/(\.[\w-]+)((?:\[[a-z-]+\])+)/gi, "$2$1"));
};

const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { default: App } = await import("./App");

/** 等 React 和 invoke 的 promise 都落定（setTimeout 是真的） */
const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
const count = (cmd: string) => backend.calls.filter((c) => c.cmd === cmd).length;
/** 推进假的 setInterval / Date（每跳之间让 promise 落定），再等 React 提交 */
async function advance(ms: number, step = 5_000) {
  for (let done = 0; done < ms; done += step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, ms - done));
    await settle(5);
  }
  await settle();
}
function setHidden(hidden: boolean) {
  Object.assign(document as any, { hidden, visibilityState: hidden ? "hidden" : "visible" });
  document.dispatchEvent(miniEvent("visibilitychange", { bubbles: false }));
}

const frame = (id: number, capturedAt: number, ocrText: string | null) => ({
  id,
  capturedAt,
  absPath: `C:/frames/${id}.webp`,
  appId: "code.exe",
  ocrText,
  deviceId: "local",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize: 1000,
  windowTitle: null,
});

let unmount: (() => void) | null = null;
async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  flushSync(() => root.render(h(App)));
  await settle(80);
  unmount = () => {
    flushSync(() => root.unmount());
    container.remove();
  };
  return container;
}
const recSwitch = (container: MiniElement) =>
  container.querySelectorAll("button").find((b) => b.getAttribute("aria-label") === "录制开关") ?? null;
const recLabel = (container: MiniElement) => container.querySelector("span.sh-rec-label")?.textContent ?? "";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  backend.calls.length = 0;
  backend.todayCount = 1;
  backend.signature = "-:1";
  backend.frozenHeartbeat = null;
  backend.frames = [frame(1, Date.now() - 4_000, null)];
  setHidden(false);
});
afterEach(() => {
  unmount?.();
  unmount = null;
  vi.useRealTimers();
});
afterAll(async () => {
  await settle();
  dom.uninstall();
});

describe("主界面 › 时间线选中今天", () => {
  it("ScreenMemo 在前台不存新帧：OCR 补上最后一帧的文字后 day_frames 重拉；新帧进来只拉一次", async () => {
    await mount();
    const loaded = count("day_frames");
    expect(loaded).toBeGreaterThanOrEqual(1);
    await advance(30_000);
    expect(count("day_frames"), "没有变化不重拉").toBe(loaded);

    // 用户切到 ScreenMemo 之后：引擎不存新帧（todayCount 不变），OCR worker 才把切过来之前最后一帧的文字写进库
    backend.frames = [frame(1, backend.frames[0].capturedAt as number, "季度报告 第三版")];
    backend.signature = "ppocr-v5:1";
    await advance(15_000);
    expect(count("day_ocr_progress"), "今天也盯着 OCR 进度").toBeGreaterThan(0);
    expect(count("day_frames"), "OCR 文字到了要重拉").toBe(loaded + 1);

    // 回到别的应用又存了一帧：todayCount 和签名都变了，只拉一次
    backend.todayCount = 2;
    backend.frames = [frame(2, Date.now(), null), ...backend.frames];
    backend.signature = "-:1|ppocr-v5:1";
    await advance(15_000);
    expect(count("day_frames")).toBe(loaded + 2);
    await advance(30_000);
    expect(count("day_frames")).toBe(loaded + 2);
  });
});

describe("主界面 › 录制状态", () => {
  it("窗口隐藏 2 分钟以上：侧栏仍是「录制中」，不会因为渲染时的现在往前走就变成「已暂停」", async () => {
    const container = await mount();
    expect(recLabel(container)).toBe("录制中");
    expect(recSwitch(container)?.getAttribute("aria-checked")).toBe("true");

    setHidden(true);
    const polled = count("engine_status");
    await advance(150_000);
    expect(count("engine_status"), "隐藏时不轮询").toBe(polled);
    expect(recLabel(container)).toBe("录制中");
    expect(recSwitch(container)?.getAttribute("aria-checked")).toBe("true");

    // 恢复窗口：立刻问一次，还是录制中
    setHidden(false);
    await settle();
    expect(count("engine_status")).toBe(polled + 1);
    expect(recLabel(container)).toBe("录制中");
  });

  it("可见时引擎心跳真的停了：90 秒后变成「已暂停」", async () => {
    const container = await mount();
    expect(recLabel(container)).toBe("录制中");
    backend.frozenHeartbeat = Date.now() - 2_000;
    await advance(60_000);
    expect(recLabel(container)).toBe("录制中");
    await advance(40_000);
    expect(recLabel(container)).toBe("已暂停");
    expect(recSwitch(container)?.getAttribute("aria-checked")).toBe("false");
  });
});

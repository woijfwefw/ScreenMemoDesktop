import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AttachedContext, ScopeChip } from "./types";
import type { FrameRow } from "../../types";

// i18n 加载时读 localStorage（语言偏好）：node 环境先打桩，再动态 import
vi.stubGlobal("localStorage", { getItem: () => "zh", setItem() {}, removeItem() {} });
type QC = typeof import("./queryContext");
type Resolver = typeof import("./scopeResolver");
let Q: QC;
let R: Resolver;
beforeAll(async () => {
  Q = await import("./queryContext");
  R = await import("./scopeResolver");
});

const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const NOW = at(2026, 11, 18, 15, 52);

const frame = (over: Partial<FrameRow> = {}): FrameRow => ({
  id: 48213,
  capturedAt: at(2026, 11, 18, 14, 52),
  absPath: "C:/data/48213.jpg",
  appId: "figma.exe",
  ocrText: "Bean There 海报 v3 · 客户：Bean There Coffee",
  deviceId: "d",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize: 1,
  windowTitle: "Figma — Bean There 海报 v3",
  ...over,
});

const build = (chips: ScopeChip[], attachments: AttachedContext[], now = NOW) =>
  Q.buildOutgoingParts({ text: "这一版和上周那版比改了什么？", chips, attachments, resolved: R.resolveScope(chips, attachments, { now: 0 }), now });

describe("buildOutgoingParts", () => {
  it("没有范围时不加东西", () => {
    expect(Q.buildOutgoingParts({ text: "hi", chips: [], attachments: [], resolved: R.resolveScope([], []), now: 0 })).toEqual({ parts: [], consumed: false });
  });
  it("有范围时加一段 data part，按发送时刻重新解析「本周」", () => {
    const chips: ScopeChip[] = [{ id: "t", kind: "time", preset: "thisWeek" }, { id: "a", kind: "app", appId: "figma.exe" }];
    const { parts, consumed } = build(chips, []);
    expect(consumed).toBe(true);
    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe(Q.QUERY_CONTEXT_PART);
    const payload = parts[0].data as import("./queryContext").QueryContextPayload;
    expect(payload.end).toBe(NOW);
    expect(payload.apps).toEqual(["figma.exe"]);
    expect(payload.chips).toEqual(chips);
    expect(payload.sentAt).toBe(NOW);
  });
  it("上下文卡：留来源、时刻、帧 id、敏感标记；不留屏幕文字", () => {
    const secret = frame({ ocrText: "支付密码 123456" });
    const { parts } = build([], [{ id: "c", source: "timeline", kind: "frame", frames: [secret], at: secret.capturedAt, appId: "figma.exe", title: "Figma — Bean There 海报 v3" }]);
    const payload = parts[0].data as import("./queryContext").QueryContextPayload;
    expect(payload.frameIds).toEqual([48213]);
    expect(payload.attachments[0]).toMatchObject({ source: "timeline", kind: "frame", frameIds: [48213], at: secret.capturedAt, sensitive: true });
    expect(JSON.stringify(payload)).not.toContain("123456");
    expect(JSON.stringify(payload)).not.toContain("C:/data");
  });
  it("收藏里加的卡记下 via", () => {
    const ctx = { id: "c", source: "timeline" as const, kind: "frame" as const, frames: [frame()], via: "favorites" as const };
    const { parts } = build([], [ctx]);
    expect(parts[0].data.attachments[0].via).toBe("favorites");
  });
});

describe("readQueryContext", () => {
  it("读出 payload；形状不对就当没有", () => {
    const { parts } = build([{ id: "a", kind: "app", appId: "figma.exe" }], []);
    expect(Q.readQueryContext({ parts: [{ type: "text", text: "hi" }, ...parts] })?.apps).toEqual(["figma.exe"]);
    expect(Q.readQueryContext({ parts: [{ type: Q.QUERY_CONTEXT_PART, data: "oops" }] })).toBeNull();
    expect(Q.readQueryContext({ parts: [{ type: Q.QUERY_CONTEXT_PART, data: { apps: "x", chips: [null, 1] } }] })).toMatchObject({ apps: [], chips: [] });
    expect(Q.readQueryContext(null)).toBeNull();
  });
});

describe("injectQueryContext：发给模型前换成 <query_context>", () => {
  const user = (parts: any[]) => ({ id: "u1", role: "user", parts: [{ type: "text", text: "这一版和上周那版比改了什么？" }, ...parts] });

  it("只放定位信息：本地时间、应用、截图 id、动态 id；不放窗口标题和屏幕文字", () => {
    const unsub = Q.setQueryContextAppNames((id) => (id === "figma.exe" ? "Figma" : id));
    try {
      const chips: ScopeChip[] = [
        { id: "t", kind: "time", preset: "custom", start: at(2026, 11, 16), end: at(2026, 11, 18, 12) },
        { id: "a", kind: "app", appId: "figma.exe" },
        { id: "s", kind: "segment", day: "2026-11-15", segmentId: 88, title: "设计 3 班群：确认作业截止时间" },
      ];
      const { parts } = build(chips, [
        { id: "c", source: "search", kind: "frame", frames: [frame()], at: frame().capturedAt, appId: "figma.exe", title: "Figma — Bean There 海报 v3", query: "海报" },
        { id: "d", source: "dynamics", kind: "segment", segment: { day: "2026-11-15", id: 90, title: "改海报" }, start: at(2026, 11, 15, 14, 30), end: at(2026, 11, 15, 15, 25) },
      ]);
      const original = [user(parts)];
      const [message] = Q.injectQueryContext(original);
      const text: string = message.parts[0].text;
      expect(text.startsWith("<query_context>")).toBe(true);
      expect(text.trimEnd().endsWith("</query_context>")).toBe(true);
      const body = JSON.parse(text.slice("<query_context>".length, text.lastIndexOf("</query_context>")));
      expect(body.time_range).toMatchObject({ start_local: "2026-11-16 00:00", end_local: "2026-11-18 12:00" });
      expect(body.apps).toEqual([{ app_id: "figma.exe", app: "Figma" }]);
      expect(body.moment_ids).toEqual([88, 90]);
      expect(body.attached).toEqual([
        { type: "screenshot", frame_id: 48213, time_local: "2026-11-18 14:52", from: "search_results", app_id: "figma.exe", app: "Figma", search_query: "海报" },
        { type: "moment", segment_id: 90, day: "2026-11-15", start_local: "2026-11-15 14:30", end_local: "2026-11-15 15:25", from: "moments" },
      ]);
      // 屏幕内容一律不进：窗口标题、OCR、动态标题
      expect(text).not.toContain("Bean There");
      expect(text).not.toContain("设计 3 班");
      expect(text).not.toContain("改海报");
      // 用户这句话还在，原消息没被改
      expect(message.parts[1].text).toBe("这一版和上周那版比改了什么？");
      expect(original[0].parts[0].type).toBe("text");
      expect(original[0].parts[0].text).toBe("这一版和上周那版比改了什么？");
    } finally {
      unsub();
    }
  });

  it("预设范围带上预设名和周起始日", () => {
    const { parts } = build([{ id: "t", kind: "time", preset: "thisWeek" }], []);
    const [message] = Q.injectQueryContext([user(parts)]);
    const body = JSON.parse(message.parts[0].text.replace("<query_context>", "").replace("</query_context>\n", ""));
    expect(body.time_range.preset).toBe("thisWeek");
    expect(typeof body.time_range.week_starts_on).toBe("string");
  });

  it("assistant 消息、没有 payload 的消息原样返回；注入两次不重复", () => {
    const { parts } = build([{ id: "a", kind: "app", appId: "figma.exe" }], []);
    const plain = { id: "u0", role: "user", parts: [{ type: "text", text: "hi" }] };
    const assistant = { id: "a1", role: "assistant", parts: [{ type: "text", text: "ok" }, ...parts] };
    const once = Q.injectQueryContext([plain, assistant, user(parts)]);
    expect(once[0]).toBe(plain);
    expect(once[1]).toBe(assistant);
    const twice = Q.injectQueryContext(once);
    expect(twice[2].parts.filter((p: any) => p.type === "text" && p.text.startsWith("<query_context>"))).toHaveLength(1);
  });
});

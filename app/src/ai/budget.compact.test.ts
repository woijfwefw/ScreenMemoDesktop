/**
 * 对话自动压缩走本机 CLI 时：压缩提示不是用户的问题，不拿它去检索屏幕记忆，也不加屏幕记忆助手的前言
 * （「请只依据这些片段回答」「片段不足以回答时……」），只把压缩指令和对话原样交给 CLI。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({ calls: [] as { cmd: string; args: Record<string, any> }[] }));

vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, any> = {}) => {
    host.calls.push({ cmd, args });
    switch (cmd) {
      case "cli_run":
        setTimeout(() => {
          args.onEvent.onmessage?.({ type: "delta", text: "压缩后的摘要" });
          args.onEvent.onmessage?.({ type: "done", ok: true });
        }, 0);
        return null;
      case "search_frames":
      case "frames_in_range":
        return [{ id: 7, capturedAt: Date.now(), appId: "code.exe", windowTitle: "w", ocrText: "无关的屏幕文字", note: null, starred: false }];
      case "browser_settings":
        return { enabled: true, skipIncognito: true, excludedDomains: [] };
      case "segment_browser_context":
        return { pages: [], searches: [], downloads: [], excludedFrameIds: [] };
      default:
        return null;
    }
  }),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

import { compactMessages } from "./budget";
import type { AiSettings } from "./provider";

const settings = {
  providers: [{ id: "c", name: "Claude Code", provider: "claude-cli", apiKey: "", baseUrl: "C:/fake/claude.cmd" }],
  contexts: { chat: { providerId: "c", model: "" } },
} as unknown as AiSettings;

const msg = (role: "user" | "assistant", text: string) => ({ id: `${role}-${text}`, role, parts: [{ type: "text", text }] });

beforeEach(() => {
  host.calls.length = 0;
});

describe("本机 CLI 上的对话压缩", () => {
  it("不检索屏幕记忆、不加屏幕记忆助手的前言；压缩指令和对话原样交给 CLI", async () => {
    const messages = [msg("user", "第一问"), msg("assistant", "第一答"), msg("user", "第二问"), msg("assistant", "第二答")];
    const result = await compactMessages(settings, messages, null, (id) => id ?? "?");
    expect(result?.summary).toBe("压缩后的摘要");
    expect(host.calls.map((c) => c.cmd)).not.toContain("search_frames");
    expect(host.calls.map((c) => c.cmd)).not.toContain("frames_in_range");
    const run = host.calls.find((c) => c.cmd === "cli_run")!;
    const prompt = String(run.args.args.prompt);
    expect(prompt).toContain("你是对话压缩器");
    expect(prompt).toContain("新增对话：");
    expect(prompt).toContain("第一问");
    expect(prompt).not.toContain("屏幕记忆片段");
    expect(prompt).not.toContain("请只依据这些片段回答");
    expect(prompt).not.toContain("无关的屏幕文字");
  });
});

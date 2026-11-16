import { afterAll, describe, expect, it, vi } from "vitest";

describe("本机 CLI 的错误原因按界面语言重说（英文界面）", () => {
  afterAll(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("提前退出：只有退出码 / 带 CLI 原话两种都认得，原话原样保留", async () => {
    vi.stubGlobal("localStorage", { getItem: () => "en", setItem: () => {} });
    vi.resetModules();
    const { cliReasonText } = await import("./util");
    expect(cliReasonText("Codex 提前退出（退出码 3）")).toBe("Codex exited early (exit code 3)");
    expect(cliReasonText("Codex 提前退出（退出码 1）：Error: boom")).toBe("Codex exited early (exit code 1): Error: boom");
    expect(cliReasonText("Claude Code CLI 提前退出（退出码 1）：error: unknown option '--x'（旧版）")).toBe(
      "Claude Code CLI exited early (exit code 1): error: unknown option '--x'（旧版）",
    );
  });
});

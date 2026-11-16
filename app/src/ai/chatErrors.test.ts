/**
 * AI 对话里的报错按界面语言显示（英文界面）：错误横幅里本机 CLI 的「提前退出」、看门狗、没有返回内容，
 * 工具卡片上工具报错（带编号的「动态事件 #N 不存在」、筛查读不到）——CLI 自己的原话原样保留。
 */
import { afterAll, describe, expect, it, vi } from "vitest";

const BROWSER_CHECK_FAILED =
  "暂时无法确认这些截图是否来自「设置 › 浏览器」里排除的网站，这次没有发送它们的截图和文字，请稍后重试";

async function load(lang: "en" | "zh") {
  vi.stubGlobal("localStorage", { getItem: () => lang, setItem: () => {} });
  vi.resetModules();
  return import("./chatErrors");
}

afterAll(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("chatErrorText（英文界面）", () => {
  it("本机 CLI 的报错：提前退出带原话、没有返回内容、看门狗、Claude Code 的失败结果", async () => {
    const { chatErrorText } = await load("en");
    expect(chatErrorText("Codex app-server 提前退出（退出码 1）：Error: boom")).toBe("Codex app-server exited early (exit code 1): Error: boom");
    expect(chatErrorText("Claude Code CLI 提前退出（退出码 SIGKILL）")).toBe("Claude Code CLI exited early (exit code SIGKILL)");
    expect(chatErrorText("CLI 没有返回任何内容（可能未登录，请先在终端运行一次该 CLI 完成登录）")).toBe(
      "The CLI returned nothing (it may not be signed in; run it once in a terminal to sign in)",
    );
    expect(chatErrorText("Codex 没有返回内容")).toBe("Codex returned nothing");
    expect(chatErrorText("模型 4 分钟没有任何输出，已中止。多为网络/代理链路僵死，请检查后重试。")).toBe(
      "The model produced no output for 4 min, so the request was stopped. This is usually a stuck network or proxy connection; check it and try again.",
    );
    expect(chatErrorText("CLI 返回失败：Credit balance is too low")).toBe("The CLI reported a failure: Credit balance is too low");
    expect(chatErrorText("已取消")).toBe("Canceled");
  });

  it("工具报错：带编号的原句、筛查读不到；认不出的（服务商原话）原样", async () => {
    const { chatErrorText } = await load("en");
    expect(chatErrorText("动态事件 #12 不存在")).toBe("Moment #12 doesn't exist");
    expect(chatErrorText(BROWSER_CHECK_FAILED)).toMatch(/^Couldn't confirm whether these screenshots/);
    expect(chatErrorText("Bad Request: model not found")).toBe("Bad Request: model not found");
    expect(chatErrorText("")).toBe("");
  });

  it("toolResultForDisplay：工具卡片上的 error / unverified_note 按界面语言，其余字段原样，不改原结果", async () => {
    const { toolResultForDisplay } = await load("en");
    const result = { error: BROWSER_CHECK_FAILED, duration_ms: 3 };
    const shown = toolResultForDisplay(result) as Record<string, unknown>;
    expect(String(shown.error)).toMatch(/^Couldn't confirm/);
    expect(shown.duration_ms).toBe(3);
    expect(result.error).toBe(BROWSER_CHECK_FAILED);
    const ok = { count: 2, frames: [] };
    expect(toolResultForDisplay(ok)).toBe(ok);
    expect(toolResultForDisplay("text")).toBe("text");
  });

  it("中文界面：原样", async () => {
    const { chatErrorText } = await load("zh");
    expect(chatErrorText("动态事件 #12 不存在")).toBe("动态事件 #12 不存在");
    expect(chatErrorText("Codex app-server 提前退出（退出码 1）：Error: boom")).toBe("Codex app-server 提前退出（退出码 1）：Error: boom");
  });
});

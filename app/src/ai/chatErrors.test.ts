/**
 * AI 对话里的报错按界面语言显示（英文界面）：错误横幅里本机 CLI 的「提前退出」、看门狗、没有返回内容，
 * 工具卡片上工具报错（带编号的「动态事件 #N 不存在」、筛查读不到、数据层经 IPC 带前缀抛回来的）和「无法确认」说明
 * ——CLI 自己的原话原样保留。
 */
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";

const BROWSER_CHECK_FAILED =
  "暂时无法确认这些截图是否来自「设置 › 浏览器」里排除的网站，这次没有发送它们的截图和文字，请稍后重试";

const CJK = /[㐀-鿿]/;

// 工具结果里的说明常量来自 segmentExclusion / browserExclusion，它们引用 ../platform 的 invoke（这里用不到）
vi.mock("../platform", () => ({ invoke: vi.fn(), Channel: class {} }));

async function load(lang: "en" | "zh") {
  vi.stubGlobal("localStorage", { getItem: () => lang, setItem: () => {} });
  vi.resetModules();
  return import("./chatErrors");
}

/** 连同工具结果里真正用的说明常量一起（同一份 i18n 模块），词条和常量对不上时测试会发现 */
async function loadWithNotes(lang: "en" | "zh") {
  const mod = await load(lang);
  const { SEGMENT_FRAMES_DELETED_NOTE, SEGMENT_UNVERIFIED_NOTE } = await import("./segmentExclusion");
  const { BROWSER_CHECK_FAILED: browserCheckFailed } = await import("./browserExclusion");
  return { ...mod, notes: { SEGMENT_FRAMES_DELETED_NOTE, SEGMENT_UNVERIFIED_NOTE, BROWSER_CHECK_FAILED: browserCheckFailed } };
}

afterAll(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("chatErrorText（英文界面）", () => {
  it("Codex 的锁定做不到 / 漏了时主进程的报错（desktop/cliEvents.ts 的常量原文）都有英文", async () => {
    const { chatErrorText } = await load("en");
    const source = readFileSync(new URL("../../desktop/cliEvents.ts", import.meta.url), "utf8");
    const texts = ["CODEX_LOCKDOWN_TEXT", "CODEX_CONFIG_TEXT", "CODEX_LEAK_TEXT"].map(
      (name) => new RegExp(`export const ${name} = "([^"]+)";`).exec(source)?.[1] ?? "",
    );
    for (const text of texts) {
      expect(text).toMatch(CJK);
      const en = chatErrorText(text);
      expect(en, text).not.toMatch(CJK);
      expect(en).toMatch(/Codex/);
    }
  });

  it("本机 CLI 的报错：提前退出带原话、没有返回内容、看门狗、Claude Code 的失败结果", async () => {
    const { chatErrorText } = await load("en");
    expect(chatErrorText("Codex app-server 提前退出（退出码 1）：Error: boom")).toBe("Codex app-server exited early (exit code 1): Error: boom");
    expect(chatErrorText("Claude Code CLI 提前退出（退出码 SIGKILL）")).toBe("Claude Code CLI exited early (exit code SIGKILL)");
    expect(chatErrorText("CLI 没有返回任何内容（可能未登录，请先在终端运行一次该 CLI 完成登录）")).toBe(
      "The CLI returned nothing (it may not be signed in; run it once in a terminal to sign in)",
    );
    expect(chatErrorText("Codex 没有返回内容")).toBe("Codex returned nothing");
    expect(chatErrorText("Codex 生成失败")).toBe("Codex couldn't generate a reply");
    expect(chatErrorText("Codex app-server 未返回 thread id")).toBe("The Codex app-server didn't return a thread id");
    expect(chatErrorText("Codex app-server 返回错误")).toBe("The Codex app-server returned an error");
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

  it("数据层经 IPC 抛回来的报错：先去掉 Electron 的「Error invoking remote method …: Error: 」前缀再认", async () => {
    const { chatErrorText, toolResultForDisplay } = await load("en");
    const ipc = "Error invoking remote method 'screenmemo:invoke': Error: 动态事件 #123 不存在";
    expect(chatErrorText(ipc)).toBe("Moment #123 doesn't exist");
    expect((toolResultForDisplay({ error: ipc, duration_ms: 1 }) as any).error).toBe("Moment #123 doesn't exist");
    // 认不出的原话也不带 Electron 的前缀
    expect(chatErrorText("Error invoking remote method 'screenmemo:invoke': Error: SQLITE_BUSY: database is locked")).toBe(
      "SQLITE_BUSY: database is locked",
    );
  });

  it("本机 CLI 启动失败（可执行文件没了）：主进程的全角原句，旧版的半角原句也认", async () => {
    const { chatErrorText } = await load("en");
    expect(chatErrorText("启动 Claude Code CLI 失败：spawn C:\\Tools\\claude.exe ENOENT")).toBe(
      "Couldn't start Claude Code CLI: spawn C:\\Tools\\claude.exe ENOENT",
    );
    expect(chatErrorText("启动 Codex app-server 失败：spawn C:\\Tools\\codex.exe ENOENT")).toBe(
      "Couldn't start Codex app-server: spawn C:\\Tools\\codex.exe ENOENT",
    );
    expect(chatErrorText("启动 CLI 失败: spawn C:\\Tools\\claude.exe ENOENT")).toBe("Couldn't start CLI: spawn C:\\Tools\\claude.exe ENOENT");
  });

  it("工具报错的中文原句：时间格式、MCP、子代理、图片生成", async () => {
    const { chatErrorText } = await load("en");
    expect(chatErrorText("开始时间格式无效，请使用 YYYY-MM-DD HH:mm")).toBe("Invalid start time; use YYYY-MM-DD HH:mm");
    expect(chatErrorText("结束时间格式无效，请使用 YYYY-MM-DD HH:mm")).toBe("Invalid end time; use YYYY-MM-DD HH:mm");
    for (const zh of ["MCP 服务不存在", "upsert 需要 name 与 url", "尚未配置子代理模型", "本地 CLI 模式由 CLI 自己完成代理循环", "尚未配置 AI 提供商", "尚未选择图片生成模型"]) {
      expect(chatErrorText(zh), zh).not.toMatch(CJK);
    }
    expect(chatErrorText("My Proxy 不支持图片生成接口")).toBe("My Proxy has no image generation API");
  });

  it("工具参数的报错（toolArgs.ts 的原句）：时间写错、开始不早于结束、范围是空的、参数没通过校验都有英文", async () => {
    const { chatErrorText } = await load("en");
    const { localRange } = await import("./toolArgs");
    const thrown = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("没有报错");
    };
    expect(chatErrorText(thrown(() => localRange("上周一", null)))).toBe(
      "Couldn't read start_local “上周一”: use local time YYYY-MM-DD or YYYY-MM-DD HH:mm, e.g. 2026-11-16 or 2026-11-16 09:30",
    );
    expect(chatErrorText(thrown(() => localRange(null, "yesterday")))).toMatch(/^Couldn't read end_local “yesterday”/);
    expect(chatErrorText(thrown(() => localRange("2026-11-16", "2026-11-15")))).toBe(
      "start_local (2026-11-16) must be earlier than end_local (2026-11-15); a date-only end_local includes that whole day",
    );
    for (const zh of [
      "时间范围是空的：end_local 要晚于 start_local（不填 end_local 时算到现在，start_local 不能是将来）",
      "这个 ScreenMemo 进程还不能按应用统计用时（需要重启 ScreenMemo）。请告诉用户重启后再问；现在可以先用 search_segments 看这段时间的动态",
    ]) {
      expect(chatErrorText(zh), zh).not.toMatch(CJK);
    }
    // 本机 CLI 和 AI SDK 两种写法：卡片上只说哪个工具（细节是写给模型照着改的）
    expect(chatErrorText("Invalid input for get_segment_result: 缺少 segment_id（数字）。按工具说明改好参数后再调用")).toBe(
      "get_segment_result got invalid input; the AI will fix it and call again",
    );
    expect(chatErrorText('Invalid input for tool search_segments: Type validation failed: Value: {}.\nError message: x')).toBe(
      "search_segments got invalid input; the AI will fix it and call again",
    );
    const zh = await load("zh");
    expect(zh.chatErrorText("Invalid input for get_images: ids 至少要 1 项。按工具说明改好参数后再调用")).toBe("get_images 的参数不对，AI 会按说明改好再调用");
  });

  it("toolResultForDisplay：unverified_note 是截图删了 / 段不在了的说明，几条按换行拼起来的逐行翻译", async () => {
    const { toolResultForDisplay, notes } = await loadWithNotes("en");
    const deleted = toolResultForDisplay({ segment_id: 5, skipped_deleted: 2, unverified_note: notes.SEGMENT_FRAMES_DELETED_NOTE }) as any;
    expect(deleted.unverified_note).toMatch(/^Some screenshots these moments were summarized from have been deleted/);
    expect(deleted.unverified_note).not.toMatch(CJK);
    const joined = [notes.SEGMENT_UNVERIFIED_NOTE, notes.BROWSER_CHECK_FAILED, notes.SEGMENT_FRAMES_DELETED_NOTE].join("\n");
    const shown = (toolResultForDisplay({ unverified_segments: 3, unverified_note: joined }) as any).unverified_note as string;
    expect(shown.split("\n")).toHaveLength(3);
    expect(shown.split("\n")[0]).toMatch(/^These moments no longer exist/);
    expect(shown.split("\n")[1]).toMatch(/^Couldn't confirm whether these screenshots/);
    expect(shown).not.toMatch(CJK);
  });

  it("中文界面：原样", async () => {
    const { chatErrorText } = await load("zh");
    expect(chatErrorText("动态事件 #12 不存在")).toBe("动态事件 #12 不存在");
    expect(chatErrorText("Codex app-server 提前退出（退出码 1）：Error: boom")).toBe("Codex app-server 提前退出（退出码 1）：Error: boom");
  });
});

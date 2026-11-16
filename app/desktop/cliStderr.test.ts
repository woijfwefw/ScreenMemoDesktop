import { describe, expect, it } from "vitest";
import { exitMessage, stderrReason } from "./cliStderr.js";

/** 真 Codex 0.167 每次启动都会打的那段（键名、路径换成假的） */
const CODEX_CONFIG_NOTICE = [
  "2026-11-14T15:23:56.983587Z ERROR codex_app_server: Codex is ignoring 6 unrecognized configuration settings. Check for typos or deprecated settings.",
  ...["a", "b", "c", "d", "e", "f"].map((k) => `  user (C:\\fake\\.codex\\config.toml): \`mcp_servers.${k}.disabled\` is ignored.`),
].join("\r\n");

describe("stderrReason：只挑真正的失败原因", () => {
  it("Codex 的「忽略了不认识的配置项」整块（ERROR 级日志 + 缩进明细）不算原因", () => {
    expect(stderrReason(`${CODEX_CONFIG_NOTICE}\r\n`)).toBe("");
  });

  it("配置提示之后的真正原因留下；ERROR 日志去掉时间戳和级别，INFO / WARN 日志不要", () => {
    const stderr = [
      CODEX_CONFIG_NOTICE,
      "2026-11-14T15:23:57.000000Z  INFO codex_app_server: starting",
      "2026-11-14T15:23:57.100000Z  WARN codex_core: slow startup",
      "\u001b[2m2026-11-14T15:23:57.200000Z\u001b[0m \u001b[31mERROR\u001b[0m codex_app_server: failed to start thread: boom",
      "Error: fatal thing",
    ].join("\n");
    expect(stderrReason(stderr)).toBe("codex_app_server: failed to start thread: boom\nError: fatal thing");
  });

  it("Node / CLI 自己的 Warning 和提示不要；panic 的 RUST_BACKTRACE 提示不要", () => {
    const stderr = [
      "WARNING: proceeding, even though we could not create PATH aliases",
      "(node:1234) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.",
      "(Use `node --trace-deprecation ...` to show where the warning was created)",
      "Warning: ignoring unrecognized settings in settings.json:",
      '  - "x" is not a recognized setting',
      "thread 'main' panicked at src/main.rs:1:1:",
      "called `Option::unwrap()` on a `None` value",
      "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
    ].join("\n");
    expect(stderrReason(stderr)).toBe("thread 'main' panicked at src/main.rs:1:1:\ncalled `Option::unwrap()` on a `None` value");
  });

  it("取最后几条，不超过 300 字；最后一条自己超长就取它的开头", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `error line ${String(i).padStart(2, "0")}`);
    const reason = stderrReason(lines.join("\n"));
    expect(reason.length).toBeLessThanOrEqual(300);
    expect(reason.endsWith("error line 39")).toBe(true);
    expect(reason).not.toContain("error line 00");
    const long = `Error: ${"字".repeat(500)}`;
    expect(Array.from(stderrReason(`first\n${long}`))).toHaveLength(300);
    expect(stderrReason(`first\n${long}`).startsWith("Error: 字")).toBe(true);
  });
});

describe("exitMessage", () => {
  it("有原因带上原因，没有原因只报退出码；被信号杀掉报信号", () => {
    expect(exitMessage("Codex app-server", `${CODEX_CONFIG_NOTICE}\nError: boom`, { code: 1, signal: null })).toBe("Codex app-server 提前退出（退出码 1）：Error: boom");
    expect(exitMessage("Codex app-server", CODEX_CONFIG_NOTICE, { code: 1, signal: null })).toBe("Codex app-server 提前退出（退出码 1）");
    expect(exitMessage("Claude Code CLI", "", { code: null, signal: "SIGKILL" })).toBe("Claude Code CLI 提前退出（退出码 SIGKILL）");
  });
});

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

describe("stderrReason：Node 写的 CLI 崩溃（npm 装的 Claude Code、Codex 的 node 包装）", () => {
  /** node 未捕获异常的真实格式：抛出位置 + 源码行 + ^、空行、Error 加调用栈和属性对象、空行、Node.js 版本 */
  const NODE_CRASH = [
    "file:///C:/Users/u/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/cli.js:12",
    "    throw new Error(`Failed to load config: ${e.message}`);",
    "          ^",
    "",
    "Error: Failed to load config: EPERM: operation not permitted, open 'C:\\Users\\u\\.claude.json'",
    "    at loadConfig (file:///C:/Users/u/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/cli.js:12:11)",
    "    at main (file:///C:/Users/u/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/cli.js:40:3)",
    "    at ModuleJob.run (node:internal/modules/esm/module_job:271:25)",
    "    at async onImport.tracePromise.__proto__ (node:internal/modules/esm/loader:547:26)",
    "    at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:116:5) {",
    "  errno: -4048,",
    "  code: 'EPERM',",
    "  syscall: 'open',",
    "  path: 'C:\\\\Users\\\\u\\\\.claude.json'",
    "}",
    "",
    "Node.js v22.12.0",
    "",
  ].join("\r\n");

  it("取「Error: …」那一行，不取末尾的「}」和「Node.js v22.x」，也不带调用栈", () => {
    expect(stderrReason(NODE_CRASH)).toBe("Error: Failed to load config: EPERM: operation not permitted, open 'C:\\Users\\u\\.claude.json'");
    expect(exitMessage("Claude Code CLI", NODE_CRASH, { code: 1, signal: null })).toBe(
      "Claude Code CLI 提前退出（退出码 1）：Error: Failed to load config: EPERM: operation not permitted, open 'C:\\Users\\u\\.claude.json'",
    );
  });

  it("源码行不缩进的抛出位置、node: 内部模块的位置：整块都不算原因", () => {
    const stderr = [
      "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js:100",
      "throw new Error(`Missing optional dependency ${pkg}`);",
      "^",
      "",
      "Error: Missing optional dependency @openai/codex-win32-x64. Reinstall Codex: npm install -g @openai/codex@latest",
      "    at file:///C:/Users/u/AppData/Roaming/npm/node_modules/@openai/codex/bin/codex.js:100:9",
      "    at ModuleJob.run (node:internal/modules/esm/module_job:234:25)",
      "",
      "Node.js v22.12.0",
    ].join("\n");
    expect(stderrReason(stderr)).toBe("Error: Missing optional dependency @openai/codex-win32-x64. Reinstall Codex: npm install -g @openai/codex@latest");
    const internal = ["node:fs:573", "  return binding.open(", "                 ^", "", "Error: ENOENT: no such file or directory, open 'C:\\nope.txt'", "    at Object.openSync (node:fs:573:18) {", "  errno: -4058,", "  code: 'ENOENT'", "}", "", "Node.js v24.14.0"].join("\n");
    expect(stderrReason(internal)).toBe("Error: ENOENT: no such file or directory, open 'C:\\nope.txt'");
  });

  it("console.error(err) 打出的带属性的错误：以「}」结尾也取 Error 那一行；Bun 的版本行同样不算", () => {
    const stderr = ["Error: spawn codex ENOENT", "    at ChildProcess._handle.onexit (node:internal/child_process:285:19) {", "  errno: -4058,", "  code: 'ENOENT',", "  spawnargs: []", "}", "", "Bun v1.1.30 (Windows x64)"].join("\n");
    expect(stderrReason(stderr)).toBe("Error: spawn codex ENOENT");
  });

  it("报错那行之后还有一长段别的：最后几条凑不进报错行时，从报错行开始取", () => {
    const stderr = ["Error: real cause", ...Array.from({ length: 8 }, (_, i) => `context line ${i} ${"x".repeat(40)}`)].join("\n");
    const reason = stderrReason(stderr);
    expect(reason.startsWith("Error: real cause")).toBe(true);
    expect(Array.from(reason).length).toBeLessThanOrEqual(300);
  });
});

describe("exitMessage", () => {
  it("有原因带上原因，没有原因只报退出码；被信号杀掉报信号", () => {
    expect(exitMessage("Codex app-server", `${CODEX_CONFIG_NOTICE}\nError: boom`, { code: 1, signal: null })).toBe("Codex app-server 提前退出（退出码 1）：Error: boom");
    expect(exitMessage("Codex app-server", CODEX_CONFIG_NOTICE, { code: 1, signal: null })).toBe("Codex app-server 提前退出（退出码 1）");
    expect(exitMessage("Claude Code CLI", "", { code: null, signal: "SIGKILL" })).toBe("Claude Code CLI 提前退出（退出码 SIGKILL）");
  });
});

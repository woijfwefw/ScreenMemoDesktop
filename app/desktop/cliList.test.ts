/**
 * cli_models 的进程路径：用假的 codex / claude（.cmd 包一个 node 脚本，放在带空格的目录里），
 * 不联网、不调用任何真实 CLI。CODEX_HOME / CLAUDE_CONFIG_DIR / 数据目录都指向临时目录。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("./shared/paths.js", () => ({ dataDir: () => tmp.dir }));

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { __resetCliModels, __setCliModelsTimeout, cliCommands } from "./cli.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = resolve(here, "__fixtures__");
const isWin = process.platform === "win32";

let root = "";
let codexCmd = "";
let claudeCmd = "";
let codexHome = "";
let claudeHome = "";
let logFile = "";
let pidFile = "";
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "ANTHROPIC_MODEL", "FAKE_CODEX_FIXTURE", "FAKE_CODEX_MODE", "FAKE_CODEX_REJECT", "FAKE_CODEX_STDERR", "FAKE_CLAUDE_FIXTURE", "FAKE_CLAUDE_MODE", "FAKE_CLAUDE_STDERR", "FAKE_LOG", "FAKE_PID_FILE"];

function wrapper(dir: string, name: string, script: string): string {
  if (isWin) {
    const path = join(dir, `${name}.cmd`);
    writeFileSync(path, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return path;
  }
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return path;
}

const page = (models: string[], nextCursor: string | null) => ({
  data: models.map((m, i) => ({
    id: m,
    model: m,
    displayName: m.toUpperCase(),
    description: `${m} desc`,
    hidden: m.endsWith("-hidden"),
    isDefault: i === 0 && nextCursor === "p2",
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, ...(m.includes("luna") ? [] : [{ reasoningEffort: "ultra" }])],
    inputModalities: ["text", "image"],
  })),
  nextCursor,
});

const codexFixture = { pages: { "": page(["fx-sol", "fx-x-hidden"], "p2"), p2: page(["fx-luna"], null) } };
const claudeFixture = {
  help: "  --effort <level>   Effort level for the current session\n        (low, medium, high, xhigh, max)\n",
  initialize: {
    models: [
      { value: "default", displayName: "Default", description: "Use the default", resolvedModel: "fx-claude-default" },
      { value: "fx-claude-a", displayName: "FX Claude A", description: "a", supportedEffortLevels: ["low", "medium", "high"] },
      { value: "fx-claude-b", displayName: "FX Claude B", description: "b" },
    ],
    account: { email: "secret@example.invalid" },
    current_model: undefined,
  },
};

function writeCache(fetchedAt: string, models: any[] = [{ slug: "fx-cached", display_name: "Cached", priority: 1, context_window: 123000, supported_reasoning_levels: [{ effort: "low" }] }, { slug: "fx-luna", priority: 2, context_window: 99000 }]) {
  writeFileSync(join(codexHome, "models_cache.json"), JSON.stringify({ fetched_at: fetchedAt, identity: { secret: "SECRET" }, models }));
}
const logLines = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []);
const spawns = () => logLines().filter((l) => l.argv && l.argv[0] !== "--help").length;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const list = (args: any) => cliCommands.cli_models(args) as Promise<any>;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sm-cli-models-"));
  const bin = join(root, "fake cli bin");
  mkdirSync(bin, { recursive: true });
  codexCmd = wrapper(bin, "codex", join(fixtures, "fake-codex.mjs"));
  claudeCmd = wrapper(bin, "claude", join(fixtures, "fake-claude.mjs"));
  tmp.dir = join(root, "data");
  mkdirSync(tmp.dir, { recursive: true });
  codexHome = join(root, "codex home");
  claudeHome = join(root, "claude home");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });
  writeFileSync(join(root, "codex.json"), JSON.stringify(codexFixture));
  writeFileSync(join(root, "claude.json"), JSON.stringify(claudeFixture));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(root, { recursive: true, force: true });
});
beforeEach(async () => {
  await __resetCliModels();
  __setCliModelsTimeout(8_000);
  logFile = join(root, `log-${Math.random().toString(36).slice(2)}.jsonl`);
  pidFile = join(root, `pid-${Math.random().toString(36).slice(2)}.txt`);
  Object.assign(process.env, {
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeHome,
    FAKE_CODEX_FIXTURE: join(root, "codex.json"),
    FAKE_CLAUDE_FIXTURE: join(root, "claude.json"),
    FAKE_LOG: logFile,
    FAKE_PID_FILE: pidFile,
  });
  delete process.env.FAKE_CODEX_MODE;
  delete process.env.FAKE_CODEX_REJECT;
  delete process.env.FAKE_CODEX_STDERR;
  delete process.env.FAKE_CLAUDE_MODE;
  delete process.env.FAKE_CLAUDE_STDERR;
  delete process.env.ANTHROPIC_MODEL;
  rmSync(join(codexHome, "models_cache.json"), { force: true });
  rmSync(join(codexHome, "config.toml"), { force: true });
  rmSync(join(claudeHome, "settings.json"), { force: true });
});
afterEach(() => __setCliModelsTimeout(null));

describe("cli_models · Codex", () => {
  it("缓存新鲜：只读缓存，不起进程；带 config.toml 的默认值", async () => {
    writeCache(new Date().toISOString());
    writeFileSync(join(codexHome, "config.toml"), 'model = "fx-cached"\nmodel_reasoning_effort = "ultra"\n');
    const r = await list({ provider: "codex-cli", path: codexCmd });
    expect(r.source).toBe("cache");
    expect(r.models.map((m: any) => m.id)).toEqual(["fx-cached", "fx-luna"]);
    expect(r.defaultModel).toBe("fx-cached");
    expect(r.defaultEffort).toBe("ultra");
    expect(r.error).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain("SECRET");
    expect(spawns()).toBe(0);
  });

  it("拉取：app-server model/list 翻页、去掉 hidden、上下文按 slug 从缓存补，子进程被杀掉", async () => {
    writeCache(new Date().toISOString());
    const r = await list({ provider: "codex-cli", path: codexCmd, refresh: true });
    expect(r.source).toBe("app-server");
    expect(r.models.map((m: any) => m.id)).toEqual(["fx-sol", "fx-luna"]);
    expect(r.models[1]).toMatchObject({ contextTokens: 99000, efforts: ["low", "medium"] });
    expect(r.defaultModel).toBe("fx-sol");
    expect(r.effortLevels).toEqual(["low", "medium", "ultra"]);
    const calls = logLines().filter((l) => l.method === "model/list");
    expect(calls.map((c) => c.params.cursor)).toEqual([null, "p2"]);
    expect(calls.every((c) => c.params.includeHidden === false)).toBe(true);
    // 列表请求不带档位覆盖、不跑 hooks / 插件
    const argv = logLines().find((l) => l.argv)!.argv as string[];
    expect(argv.slice(0, 2)).toEqual(["app-server", "--stdio"]);
    expect(argv.join(" ")).not.toContain("model_reasoning_effort");
    expect(argv).toContain("hooks");
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(alive(pid)).toBe(false);
    // 之后的非强制请求用这次拉到的，不再起进程
    const again = await list({ provider: "codex-cli", path: codexCmd });
    expect(again.source).toBe("app-server");
    expect(spawns()).toBe(1);
  });

  it("缓存缺失：自动问一次 app-server；失败只试一次，之后不再起进程", async () => {
    process.env.FAKE_CODEX_MODE = "error";
    const first = await list({ provider: "codex-cli", path: codexCmd });
    expect(first.source).toBe("none");
    expect(first.error).toContain("not logged in");
    const second = await list({ provider: "codex-cli", path: codexCmd });
    expect(second.error).toContain("not logged in");
    expect(spawns()).toBe(1);
  });

  it("缓存超过 24 小时：自动问一次；失败时退回缓存并带上可读的错误", async () => {
    writeCache(new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString());
    process.env.FAKE_CODEX_MODE = "exit";
    const r = await list({ provider: "codex-cli", path: codexCmd });
    expect(r.source).toBe("cache");
    expect(r.models.map((m: any) => m.id)).toEqual(["fx-cached", "fx-luna"]);
    expect(r.error).toBeTruthy();
    expect(spawns()).toBe(1);
  });

  it("超时：报错、退回缓存、子进程被杀掉", async () => {
    __setCliModelsTimeout(1_500);
    writeCache(new Date().toISOString());
    process.env.FAKE_CODEX_MODE = "hang";
    const r = await list({ provider: "codex-cli", path: codexCmd, refresh: true });
    expect(r.error).toMatch(/没有在 \d+ 秒内返回模型列表/);
    expect(r.source).toBe("cache");
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(alive(pid)).toBe(false);
  }, 20_000);

  it("翻页有上限：nextCursor 一直不结束也会停下", async () => {
    writeFileSync(join(root, "codex-loop.json"), JSON.stringify({ pages: { "": page(["fx-a"], "loop"), loop: page(["fx-b"], "loop") } }));
    process.env.FAKE_CODEX_FIXTURE = join(root, "codex-loop.json");
    const r = await list({ provider: "codex-cli", path: codexCmd, refresh: true });
    expect(r.source).toBe("app-server");
    expect(logLines().filter((l) => l.method === "model/list")).toHaveLength(10);
    expect(r.models.map((m: any) => m.id)).toEqual(["fx-a", "fx-b"]);
  });

  it("同一个可执行文件同时只有一个请求", async () => {
    const [a, b] = await Promise.all([list({ provider: "codex-cli", path: codexCmd, refresh: true }), list({ provider: "codex-cli", path: codexCmd, refresh: true })]);
    expect(a).toBe(b);
    expect(spawns()).toBe(1);
  });

  it("拉取成功后再拉失败：退回上次拉到的（不是更旧的缓存）；重启后也先用上次拉到的", async () => {
    writeCache(new Date(Date.now() - 3600_000).toISOString());
    const ok = await list({ provider: "codex-cli", path: codexCmd, refresh: true });
    expect(ok.models.map((m: any) => m.id)).toEqual(["fx-sol", "fx-luna"]);
    process.env.FAKE_CODEX_MODE = "error";
    const failed = await list({ provider: "codex-cli", path: codexCmd, refresh: true });
    expect(failed.source).toBe("app-server");
    expect(failed.models.map((m: any) => m.id)).toEqual(["fx-sol", "fx-luna"]);
    expect(failed.error).toContain("not logged in");
    // 模拟重启：内存清掉、cli-models.json 留着；缓存比它旧，所以用上次拉到的，不起进程
    await __resetCliModels({ disk: false });
    const before = spawns();
    const restarted = await list({ provider: "codex-cli", path: codexCmd });
    expect(restarted.source).toBe("app-server");
    expect(restarted.models.map((m: any) => m.id)).toEqual(["fx-sol", "fx-luna"]);
    expect(restarted.error).toBeUndefined();
    expect(spawns()).toBe(before);
    // Codex 之后自己刷新了缓存（更新）：用缓存
    writeCache(new Date(Date.now() + 1000).toISOString());
    const newer = await list({ provider: "codex-cli", path: codexCmd, offline: true });
    expect(newer.source).toBe("cache");
    // cli-models.json 里只有模型 / 默认值，没有账号信息
    const file = readFileSync(join(tmp.dir, "cli-models.json"), "utf8");
    expect(file).not.toMatch(/SECRET|identity|secret@/);
  });

  it("「拉取模型」碰上后台那次（只读了缓存）：等它结束后自己真的问一次", async () => {
    writeCache(new Date().toISOString());
    const auto = list({ provider: "codex-cli", path: codexCmd });
    const pulled = list({ provider: "codex-cli", path: codexCmd, refresh: true });
    expect((await auto).source).toBe("cache");
    expect((await pulled).source).toBe("app-server");
    expect(spawns()).toBe(1);
  });

  it("可执行文件不存在 / 没填路径：可读的错误", async () => {
    const r = await list({ provider: "codex-cli", path: join(root, "nope", "codex.exe"), refresh: true });
    expect(r.source).toBe("none");
    expect(r.error).toMatch(/找不到可执行文件|启动 Codex 失败|cannot find|not find|ENOENT|系统找不到/i);
    expect((await list({ provider: "codex-cli", path: " " })).error).toBe("请先填写可执行文件路径");
  });
});

describe("cli_models · Claude Code", () => {
  it("initialize 控制请求拿到模型；default 行解析成默认模型；档位来自 initialize / --help；不带 account", async () => {
    const r = await list({ provider: "claude-cli", path: claudeCmd, refresh: true });
    expect(r.source).toBe("cli");
    expect(r.models.map((m: any) => m.id)).toEqual(["fx-claude-a", "fx-claude-b"]);
    expect(r.models[0]).toMatchObject({ name: "FX Claude A", efforts: ["low", "medium", "high"] });
    expect(r.defaultModel).toBe("fx-claude-default");
    expect(r.effortLevels).toEqual(["low", "medium", "high"]);
    expect(JSON.stringify(r)).not.toContain("secret");
    const sent = logLines().filter((l) => l.type);
    expect(sent.map((l) => l.type)).toEqual(["control_request"]);
    const argv = logLines().find((l) => l.argv)!.argv as string[];
    expect(argv).toEqual(expect.arrayContaining(["-p", "--input-format", "stream-json", "--no-session-persistence", "--strict-mcp-config"]));
    expect(argv).not.toContain("--bare");
    expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  });

  it("CLI 自己报告的默认模型优先，没有时用 settings.json；initialize 没有档位时读 --help", async () => {
    writeFileSync(join(claudeHome, "settings.json"), JSON.stringify({ model: "fx-claude-b" }));
    const fixture = structuredClone(claudeFixture);
    fixture.initialize.models[1] = { value: "fx-claude-a", displayName: "FX Claude A", description: "a" } as any;
    writeFileSync(join(root, "claude2.json"), JSON.stringify(fixture));
    process.env.FAKE_CLAUDE_FIXTURE = join(root, "claude2.json");
    const r = await list({ provider: "claude-cli", path: claudeCmd, refresh: true });
    expect(r.defaultModel).toBe("fx-claude-default");
    expect(r.effortLevels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    // 从没拉过（offline，不起进程）：只能用 settings.json
    await __resetCliModels();
    const off = await list({ provider: "claude-cli", path: claudeCmd, offline: true });
    expect(off.defaultModel).toBe("fx-claude-b");
  });

  it("重启后（只读文件）显示名 / 档位 / 默认模型还在；再拉失败时也照常给上次的，带错误", async () => {
    await list({ provider: "claude-cli", path: claudeCmd, refresh: true });
    await __resetCliModels({ disk: false });
    const before = spawns();
    const off = await list({ provider: "claude-cli", path: claudeCmd, offline: true });
    expect(off.source).toBe("cli");
    expect(off.models[0]).toMatchObject({ id: "fx-claude-a", name: "FX Claude A", efforts: ["low", "medium", "high"] });
    expect(off.defaultModel).toBe("fx-claude-default");
    expect(off.effortLevels).toEqual(["low", "medium", "high"]);
    expect(spawns()).toBe(before);
    process.env.FAKE_CLAUDE_MODE = "error";
    const failed = await list({ provider: "claude-cli", path: claudeCmd, refresh: true });
    expect(failed.error).toContain("not logged in");
    expect(failed.models.map((m: any) => m.id)).toEqual(["fx-claude-a", "fx-claude-b"]);
    expect(readFileSync(join(tmp.dir, "cli-models.json"), "utf8")).not.toContain("secret@");
  });

  it("旧版 CLI 不认识参数：用最少的参数重试", async () => {
    process.env.FAKE_CLAUDE_MODE = "badflag";
    const r = await list({ provider: "claude-cli", path: claudeCmd, refresh: true });
    expect(r.source).toBe("cli");
    expect(r.models).toHaveLength(2);
    expect(spawns()).toBe(2);
  });

  it("失败：可读的错误、空列表；offline 不起进程", async () => {
    process.env.FAKE_CLAUDE_MODE = "error";
    const r = await list({ provider: "claude-cli", path: claudeCmd, refresh: true });
    expect(r.source).toBe("none");
    expect(r.error).toContain("not logged in");
    expect(r.models).toEqual([]);
    await __resetCliModels();
    const before = spawns();
    const off = await list({ provider: "claude-cli", path: claudeCmd, offline: true });
    expect(off.source).toBe("none");
    expect(spawns()).toBe(before);
  });

  it("超时：子进程被杀掉", async () => {
    __setCliModelsTimeout(1_500);
    process.env.FAKE_CLAUDE_MODE = "hang";
    const r = await list({ provider: "claude-cli", path: claudeCmd, refresh: true });
    expect(r.error).toMatch(/没有在 \d+ 秒内返回模型列表/);
    expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  }, 20_000);
});

describe("Codex 运行（cli_run / cli_generate_json）的模型与档位", () => {
  const turns = () => logLines().filter((l) => l.method === "thread/start" || l.method === "turn/start");
  const run = async (model: string, effort: string) => {
    const events: any[] = [];
    await cliCommands.cli_run({ args: { kind: "codex", path: codexCmd, prompt: "p", model, effort, requestId: `r${Math.random()}` } }, { emit: (e: any) => events.push(e) } as any);
    return events;
  };
  beforeEach(() => {
    writeFileSync(join(codexHome, "config.toml"), 'model = "fx-astra"\nmodel_reasoning_effort = "ultra"\n');
    writeCache(new Date().toISOString(), [
      { slug: "fx-astra", priority: 1, default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "ultra" }] },
      { slug: "fx-luna", priority: 2, default_reasoning_level: "low", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }] },
    ]);
  });

  it("跟随 CLI 配置：不传模型、不传档位、不加 -c 覆盖", async () => {
    const events = await run("", "");
    expect(events.at(-1)).toEqual({ type: "done", ok: true });
    const [thread, turn] = turns();
    expect(thread.params.model).toBeNull();
    expect(turn.params).not.toHaveProperty("effort");
    const argv = logLines().find((l) => l.argv)!.argv as string[];
    expect(argv.join(" ")).not.toContain("model_reasoning_effort");
  });

  it("选了档位：按轮次传；模型不支持（含 config.toml 里的默认档位）就改用模型自己的默认档位", async () => {
    await run("fx-astra", "ultra");
    expect(turns()[1].params.effort).toBe("ultra");
    writeFileSync(logFile, "");
    await run("fx-luna", "ultra");
    expect(turns()[0].params.model).toBe("fx-luna");
    expect(turns()[1].params.effort).toBe("low");
    writeFileSync(logFile, "");
    await run("fx-luna", ""); // config.toml 的 ultra 它不支持
    expect(turns()[1].params.effort).toBe("low");
  });

  it("上游没有这个模型、档位被拒绝：重试一次，不带档位", async () => {
    process.env.FAKE_CODEX_REJECT = "ultra";
    const events = await run("fx-unknown", "ultra");
    expect(events.at(-1)).toEqual({ type: "done", ok: true });
    const t = turns().filter((l) => l.method === "turn/start");
    expect(t.map((l) => l.params.effort ?? null)).toEqual(["ultra", null]);
  });

  it("结构化（动态归纳）同样按用户的档位，不再强塞 medium", async () => {
    const out = await cliCommands.cli_generate_json({
      args: { kind: "codex", path: codexCmd, prompt: "p", model: "", effort: "", requestId: `j${Math.random()}`, schema: '{"type":"object"}', addDir: root, maxTurns: 1 },
    });
    expect(out.output).toBe('{"ok":true}');
    const turn = turns().find((l) => l.method === "turn/start")!;
    expect(turn.params).not.toHaveProperty("effort");
    expect(turn.params.outputSchema).toEqual({ type: "object" });
  });
});

describe("stderr 上的警告不算失败；进程真的提前退出时报出真正的原因", () => {
  const errorOf = (p: Promise<unknown>) => p.then(() => "", (e) => (e instanceof Error ? e.message : String(e)));
  const chat = async (kind: "codex" | "claude") => {
    const events: any[] = [];
    const path = kind === "codex" ? codexCmd : claudeCmd;
    await cliCommands.cli_run({ args: { kind, path, prompt: "p", model: "", effort: "", requestId: `w${Math.random()}` } }, { emit: (e: any) => events.push(e) } as any);
    return events;
  };
  const json = (kind: "codex" | "claude") =>
    cliCommands.cli_generate_json({
      args: { kind, path: kind === "codex" ? codexCmd : claudeCmd, prompt: "p", model: "", effort: "", requestId: `wj${Math.random()}`, schema: '{"type":"object"}', addDir: "", maxTurns: 1 },
    }) as Promise<any>;
  beforeEach(() => {
    process.env.FAKE_CODEX_STDERR = "warn";
    process.env.FAKE_CLAUDE_STDERR = "warn";
  });

  it("Codex 启动时在 stderr 打「忽略了不认识的配置项」（ERROR 级日志）但照常服务：对话、结构化、拉取模型都成功", async () => {
    const events = await chat("codex");
    expect(events.at(-1)).toEqual({ type: "done", ok: true });
    expect(events).toContainEqual({ type: "delta", text: '{"ok":true}' });
    expect((await json("codex")).output).toBe('{"ok":true}');
    const r = await list({ provider: "codex-cli", path: codexCmd, refresh: true });
    expect(r.source).toBe("app-server");
    expect(r.error).toBeUndefined();
  });

  it("Codex 结构化：警告之后进程真的退出了，错误里是真正的原因和退出码，不是开头那段配置警告", async () => {
    process.env.FAKE_CODEX_MODE = "crash";
    const error = await errorOf(json("codex"));
    expect(error).toBe("Codex app-server 提前退出（退出码 7）：Error: fake codex crashed after turn/start");
  });

  it("Codex 对话：警告之后什么都没说就退出，报退出码，不拿警告的最后一行当原因", async () => {
    process.env.FAKE_CODEX_MODE = "vanish";
    const events = await chat("codex");
    expect(events.at(-1)).toEqual({ type: "error", message: "Codex app-server 提前退出（退出码 7）" });
  });

  it("拉取 Codex 模型：警告之后退出，报退出码，不拿警告的最后一行当原因", async () => {
    process.env.FAKE_CODEX_MODE = "exit";
    const r = await list({ provider: "codex-cli", path: codexCmd, refresh: true });
    expect(r.error).toBe("Codex 提前退出（退出码 3）");
  });

  it("Claude Code：stderr 有警告照常成功；真的退出时不把警告里的 unrecognized 当成旧版参数去重试，报真正的原因", async () => {
    expect((await chat("claude")).at(-1)).toEqual({ type: "done", ok: true });
    expect((await json("claude")).output).toBe('{"ok":true}');
    expect((await list({ provider: "claude-cli", path: claudeCmd, refresh: true })).error).toBeUndefined();
    process.env.FAKE_CLAUDE_MODE = "crash";
    writeFileSync(logFile, "");
    const events = await chat("claude");
    expect(events.at(-1)).toEqual({ type: "error", message: "Claude Code CLI 提前退出（退出码 7）：Error: fake claude crashed" });
    expect(spawns()).toBe(1);
    expect(await errorOf(json("claude"))).toBe("Claude Code CLI 提前退出（退出码 7）：Error: fake claude crashed");
  });

  it("Codex 对话：回答写到一半进程死了：已经流出的半句留着，但最后报提前退出和原因，不当成正常写完", async () => {
    process.env.FAKE_CODEX_MODE = "midcrash";
    const events = await chat("codex");
    expect(events).toContainEqual({ type: "delta", text: "half an ans" });
    expect(events).not.toContainEqual({ type: "done", ok: true });
    expect(events.at(-1)).toEqual({ type: "error", message: "Codex app-server 提前退出（退出码 7）：Error: fake codex crashed mid-answer" });
  });

  it("Claude Code 对话：回答写到一半进程死了（没有 result 行）：同样报提前退出和原因，不重试", async () => {
    process.env.FAKE_CLAUDE_MODE = "midcrash";
    writeFileSync(logFile, "");
    const events = await chat("claude");
    expect(events).toContainEqual({ type: "delta", text: "half an ans" });
    expect(events).not.toContainEqual({ type: "done", ok: true });
    expect(events.at(-1)).toEqual({ type: "error", message: "Claude Code CLI 提前退出（退出码 7）：Error: fake claude crashed mid-answer" });
    expect(spawns()).toBe(1);
  });

  it("Claude Code 结构化：输出过 system/init 行之后才死：报提前退出和原因，不把 init 行当成失败结果", async () => {
    process.env.FAKE_CLAUDE_MODE = "midcrash";
    expect(await errorOf(json("claude"))).toBe("Claude Code CLI 提前退出（退出码 7）：Error: fake claude crashed mid-answer");
  });

  it("可执行文件（原生安装的 .exe）被卸载 / 挪走：对话和结构化都报「启动 … 失败：」全角冒号的原句（界面按它认，见 cliReasonText）", async () => {
    const missing = (name: string) => join(root, "gone", isWin ? `${name}.exe` : name);
    const run = async (kind: "codex" | "claude") => {
      const events: any[] = [];
      await cliCommands.cli_run(
        { args: { kind, path: missing(kind), prompt: "p", model: "", effort: "", requestId: `m${Math.random()}` } },
        { emit: (e: any) => events.push(e) } as any,
      );
      return events;
    };
    const claude = await run("claude");
    expect(claude).toHaveLength(1);
    expect(claude[0].type).toBe("error");
    expect(claude[0].message).toMatch(/^启动 Claude Code CLI 失败：spawn .*claude(\.exe)? ENOENT$/);
    const codex = await run("codex");
    expect(codex.at(-1).type).toBe("error");
    expect(codex.at(-1).message).toMatch(/^启动 Codex app-server 失败：spawn .*codex(\.exe)? ENOENT$/);
    const error = await errorOf(
      cliCommands.cli_generate_json({
        args: { kind: "claude", path: missing("claude"), prompt: "p", model: "", effort: "", requestId: `mj${Math.random()}`, schema: '{"type":"object"}', addDir: "", maxTurns: 1 },
      }) as Promise<unknown>,
    );
    expect(error).toMatch(/^启动 Claude Code CLI 失败：spawn .*ENOENT$/);
  });
});

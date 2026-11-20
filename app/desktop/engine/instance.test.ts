import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireInstance, bootTimeMs, engineFromProcess, engineProcess, inspectProcess, LOCK_FRESH_MS, parseWindowsProcess,
  windowsProcessQueryArgs, type ProcessState,
} from "./instance.js";

// 不会是活进程的 pid（Windows / Linux 的 pid 都远小于它）
const DEAD = 2 ** 30 + 7;

/** Win32_Process 查询的一行输出（windowsProcessQueryArgs 的格式） */
const winRow = (name: string, command: string | null, startedMs: number | null = null, executable: string | null = null) =>
  JSON.stringify({ Name: name, ExecutablePath: executable, CommandLine: command, StartedMs: startedMs }) + "\r\n";

describe("acquireInstance：引擎启动时对停止请求的处理", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sm-instance-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("写着本进程 pid 的停止请求留着（界面在引擎写 pid 之前就退出了）", () => {
    writeFileSync(join(dir, "engine.stop"), String(process.pid));
    const release = acquireInstance(dir);
    expect(release).toBeTypeOf("function");
    expect(readFileSync(join(dir, "engine.stop"), "utf8")).toBe(String(process.pid));
    expect(readFileSync(join(dir, "engine.pid"), "utf8")).toBe(String(process.pid));
    release!();
    expect(existsSync(join(dir, "engine.pid"))).toBe(false);
  });

  it("写着别的 pid 的停止请求是过期文件，删掉", () => {
    writeFileSync(join(dir, "engine.stop"), String(DEAD));
    const release = acquireInstance(dir);
    expect(release).toBeTypeOf("function");
    expect(existsSync(join(dir, "engine.stop"))).toBe(false);
    release!();
  });

  it("空的或乱写的停止文件也删掉", () => {
    writeFileSync(join(dir, "engine.stop"), "");
    acquireInstance(dir)!();
    expect(existsSync(join(dir, "engine.stop"))).toBe(false);
  });

  it("已有活着的引擎：不拿锁，也不动它的停止请求", () => {
    writeFileSync(join(dir, "engine.pid"), String(process.pid));
    writeFileSync(join(dir, "engine.stop"), String(process.pid));
    expect(acquireInstance(dir, DEAD, { isEngine: () => true })).toBeUndefined();
    expect(readFileSync(join(dir, "engine.stop"), "utf8")).toBe(String(process.pid));
  });
});

describe("acquireInstance：引擎被强制结束后留下的锁", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sm-instance-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  /** 上一个引擎被强制结束（关终端、断电），engine.pid 和锁目录都留着 */
  const leftover = (owner: number) => {
    writeFileSync(join(dir, "engine.pid"), String(owner));
    mkdirSync(join(dir, "engine.lock"));
    writeFileSync(join(dir, "engine.lock", "pid"), String(owner));
  };
  const age = (path: string, ms: number) => {
    const at = new Date(Date.now() - ms);
    utimesSync(path, at, at);
  };
  const ME = DEAD - 1;

  it("pid 已被别的进程复用（比如浏览器）：照样拿到锁，写上自己的 pid", () => {
    leftover(process.pid);
    const release = acquireInstance(dir, ME, { isEngine: () => false });
    expect(release).toBeTypeOf("function");
    expect(readFileSync(join(dir, "engine.pid"), "utf8")).toBe(String(ME));
    expect(readFileSync(join(dir, "engine.lock", "pid"), "utf8")).toBe(String(ME));
    release!();
    expect(existsSync(join(dir, "engine.lock"))).toBe(false);
    expect(existsSync(join(dir, "engine.pid"))).toBe(false);
  });

  it("进程身份查不出来：心跳和 pid 文件都很旧就当锁过期，有新心跳就当引擎还在", () => {
    leftover(process.pid);
    writeFileSync(join(dir, "engine.heartbeat"), String(Date.now()));
    expect(acquireInstance(dir, ME, { isEngine: () => null })).toBeUndefined();
    age(join(dir, "engine.heartbeat"), LOCK_FRESH_MS + 60_000);
    age(join(dir, "engine.pid"), LOCK_FRESH_MS + 60_000);
    const release = acquireInstance(dir, ME, { isEngine: () => null });
    expect(release).toBeTypeOf("function");
    release!();
  });

  it("确实是在跑的引擎：不抢锁", () => {
    leftover(process.pid);
    expect(acquireInstance(dir, ME, { isEngine: () => true })).toBeUndefined();
    expect(readFileSync(join(dir, "engine.lock", "pid"), "utf8")).toBe(String(process.pid));
  });

  it("提升权限运行的引擎（没权限碰它、命令行读不到）：心跳新鲜就不抢锁，两个引擎不会同时截图（复审 guard-engine#3）", () => {
    leftover(process.pid);
    writeFileSync(join(dir, "engine.heartbeat"), String(Date.now()));
    // 非提升的查询对提升权限的进程只拿得到名字：按查询输出认不出身份
    const isEngine = () => engineFromProcess(parseWindowsProcess(winRow("node.exe", null)), "C:/app/engine/main.js", "win32");
    expect(isEngine()).toBeNull();
    expect(acquireInstance(dir, ME, { isEngine, processState: () => "denied" })).toBeUndefined();
    // 没权限、命令行读到了却不像引擎：也先看心跳（宁可等心跳过期，也不同时跑两个）
    expect(acquireInstance(dir, ME, { isEngine: () => false, processState: () => "denied" })).toBeUndefined();
    expect(readFileSync(join(dir, "engine.lock", "pid"), "utf8")).toBe(String(process.pid));
    // 心跳停了很久（那个引擎其实早就没了、pid 被别的提升权限的进程复用）：照样拿到锁
    age(join(dir, "engine.heartbeat"), LOCK_FRESH_MS + 60_000);
    age(join(dir, "engine.pid"), LOCK_FRESH_MS + 60_000);
    const release = acquireInstance(dir, ME, { isEngine, processState: () => "denied" });
    expect(release).toBeTypeOf("function");
    release!();
  });

  it("有权限、确认不是引擎（pid 被复用）：心跳新鲜也照样拿锁；进程已经没了直接拿", () => {
    leftover(process.pid);
    writeFileSync(join(dir, "engine.heartbeat"), String(Date.now()));
    const release = acquireInstance(dir, ME, { isEngine: () => false, processState: () => "alive" });
    expect(release).toBeTypeOf("function");
    release!();
    leftover(process.pid);
    const again = acquireInstance(dir, ME, { isEngine: () => true, processState: () => "gone" });
    expect(again).toBeTypeOf("function");
    again!();
  });

  it("锁目录里没有 pid 文件：刚建的先让着，放了很久的当作崩溃留下的", () => {
    mkdirSync(join(dir, "engine.lock"));
    expect(acquireInstance(dir, ME, { isEngine: () => false })).toBeUndefined();
    age(join(dir, "engine.lock"), LOCK_FRESH_MS + 60_000);
    const release = acquireInstance(dir, ME, { isEngine: () => false });
    expect(release).toBeTypeOf("function");
    release!();
  });
});

describe("acquireInstance：按开机时间判断锁过期（A16）", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sm-instance-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const ME = DEAD - 1;
  const age = (path: string, ms: number) => {
    const at = new Date(Date.now() - ms);
    utimesSync(path, at, at);
  };
  /** 上一个引擎一分钟前还在写心跳（还在 LOCK_FRESH_MS 之内），随后被结束，pid / 锁 / 心跳都留着 */
  const leftoverMinuteAgo = (owner: number) => {
    writeFileSync(join(dir, "engine.pid"), String(owner));
    mkdirSync(join(dir, "engine.lock"));
    writeFileSync(join(dir, "engine.lock", "pid"), String(owner));
    writeFileSync(join(dir, "engine.heartbeat"), String(Date.now() - 60_000));
    for (const file of ["engine.pid", join("engine.lock", "pid"), "engine.lock", "engine.heartbeat"]) age(join(dir, file), 60_000);
  };
  // 提升权限的系统进程复用了旧 pid：没权限碰它，命令行也读不到
  const denied = (isEngine: (pid: number) => boolean | null) => ({ isEngine, processState: (): ProcessState => "denied" });

  it("开机时刻按 uptime 推算", () => {
    expect(bootTimeMs(1_000_000, 100)).toBe(900_000);
    expect(bootTimeMs(1_000_000, 0.5)).toBe(999_500);
    // 缺省用真实的 os.uptime()：开机一定在现在之前
    expect(bootTimeMs()).toBeLessThanOrEqual(Date.now());
  });

  it("快速重启：心跳早于开机，即使旧 pid 被提升权限的进程复用（denied）也拿得到锁", () => {
    leftoverMinuteAgo(process.pid);
    const isEngine = vi.fn((): boolean | null => null);
    // 开机已经十分钟：这些文件是这次开机写的、心跳还新鲜，宁可等心跳过期也不抢锁（复审 guard-engine#3 照旧）
    expect(acquireInstance(dir, ME, { ...denied(isEngine), bootTime: () => Date.now() - 10 * 60_000 })).toBeUndefined();
    expect(isEngine).toHaveBeenCalled();
    // 30 秒前刚开机：一分钟前写的 pid、锁、心跳都属于上一次开机，写它们的进程不可能还活着。
    // 身份照样要查（认不出才看心跳），确认是引擎时不能被开机时刻推翻（见下一个用例）
    isEngine.mockClear();
    const release = acquireInstance(dir, ME, { ...denied(isEngine), bootTime: () => Date.now() - 30_000 });
    expect(release).toBeTypeOf("function");
    expect(isEngine).toHaveBeenCalled();
    expect(readFileSync(join(dir, "engine.pid"), "utf8")).toBe(String(ME));
    expect(readFileSync(join(dir, "engine.lock", "pid"), "utf8")).toBe(String(ME));
    release!();
  });

  it("pid 文件早于推算的开机时刻（开机后对时把墙钟往前拨了）、但确认就是引擎：照样让着，不抢锁", () => {
    leftoverMinuteAgo(process.pid);
    const bootTime = () => Date.now() - 30_000;
    expect(acquireInstance(dir, ME, { isEngine: () => true, processState: () => "alive", bootTime })).toBeUndefined();
    // 提升权限运行、但命令行读得到、认得出是引擎：同样让着
    expect(acquireInstance(dir, ME, { ...denied(() => true), bootTime })).toBeUndefined();
    expect(readFileSync(join(dir, "engine.pid"), "utf8")).toBe(String(process.pid));
    expect(readFileSync(join(dir, "engine.lock", "pid"), "utf8")).toBe(String(process.pid));
  });

  it("只有心跳是上一次开机的、engine.pid 是这次开机写的（引擎刚起来还没写心跳）：认不出身份时照旧让着", () => {
    leftoverMinuteAgo(process.pid);
    // 这次开机的引擎刚写下 pid 和锁
    writeFileSync(join(dir, "engine.pid"), String(process.pid));
    writeFileSync(join(dir, "engine.lock", "pid"), String(process.pid));
    expect(acquireInstance(dir, ME, { ...denied(() => null), bootTime: () => Date.now() - 30_000 })).toBeUndefined();
    expect(readFileSync(join(dir, "engine.lock", "pid"), "utf8")).toBe(String(process.pid));
  });

  it("锁目录里没有 pid 文件、是上一次开机建的：当作崩溃留下的，不必等两分钟", () => {
    mkdirSync(join(dir, "engine.lock"));
    age(join(dir, "engine.lock"), 60_000);
    expect(acquireInstance(dir, ME, { isEngine: () => false, bootTime: () => Date.now() - 10 * 60_000 })).toBeUndefined();
    const release = acquireInstance(dir, ME, { isEngine: () => false, bootTime: () => Date.now() - 30_000 });
    expect(release).toBeTypeOf("function");
    release!();
  });

  it("开机时刻只差几秒（uptime 的误差）不算上一次开机", () => {
    leftoverMinuteAgo(process.pid);
    // 文件是 60 秒前写的，推算出的开机时刻是 58 秒前：在误差之内，还当作这次开机写的
    expect(acquireInstance(dir, ME, { ...denied(() => null), bootTime: () => Date.now() - 58_000 })).toBeUndefined();
  });
});

describe("acquireInstance：注销后马上重新登录、快速启动下关机再开机（uptime 不归零），旧 pid 被复用", () => {
  let dir = "";
  let child: ChildProcess | undefined;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sm-instance-")); });
  afterEach(() => {
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    child = undefined;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const ME = DEAD - 1;
  const ENTRY = "C:\\Users\\someone\\AppData\\Local\\Programs\\ScreenMemoDesktop\\resources\\engine\\desktop\\engine\\main.js";
  /** 开机已经三天：注销 / 快速启动都不让 os.uptime() 归零，上一个会话留下的文件都算「这次开机之后」写的 */
  const bootTime = () => Date.now() - 3 * 24 * 3_600_000;
  const age = (path: string, ms: number) => {
    const at = new Date(Date.now() - ms);
    utimesSync(path, at, at);
  };
  /** 上一个会话的引擎 30 秒前还在写心跳，注销时被直接结束：pid、锁、心跳都留着，心跳在两分钟之内 */
  const killedAtLogoff = (owner: number) => {
    writeFileSync(join(dir, "engine.pid"), String(owner));
    mkdirSync(join(dir, "engine.lock"));
    writeFileSync(join(dir, "engine.lock", "pid"), String(owner));
    writeFileSync(join(dir, "engine.heartbeat"), String(Date.now() - 30_000));
    for (const file of ["engine.pid", join("engine.lock", "pid"), "engine.lock", "engine.heartbeat"]) age(join(dir, file), 30_000);
  };
  /** 旧 pid 落在别的会话的系统进程上：没有权限（denied），Win32_Process 只回得到名字，命令行为空 */
  const csrss = (startedMs: number | null) => ({
    processState: (): ProcessState => "denied",
    inspect: () => {
      const found = parseWindowsProcess(winRow("csrss.exe", null, startedMs));
      return { engine: engineFromProcess(found, ENTRY, "win32"), ...(found?.startedAt !== undefined ? { startedAt: found.startedAt } : {}) };
    },
  });

  it("旧 pid 被登录时新起的 csrss 复用（创建在 pid 文件之后）：认出不是写文件的那个引擎，照样拿锁，不白等两分钟", () => {
    killedAtLogoff(process.pid);
    const release = acquireInstance(dir, ME, { ...csrss(Date.now() - 10_000), bootTime });
    expect(release).toBeTypeOf("function");
    expect(readFileSync(join(dir, "engine.pid"), "utf8")).toBe(String(ME));
    expect(readFileSync(join(dir, "engine.lock", "pid"), "utf8")).toBe(String(ME));
    release!();
  });

  it("只剩锁目录（engine.pid 已删）：按锁里 pid 文件自己的修改时间比", () => {
    killedAtLogoff(process.pid);
    rmSync(join(dir, "engine.pid"));
    const release = acquireInstance(dir, ME, { ...csrss(Date.now() - 10_000), bootTime });
    expect(release).toBeTypeOf("function");
    release!();
  });

  it("进程比 pid 文件早创建（就是写文件的那个进程，比如提升权限运行的引擎）、或者查不到创建时刻：照旧看心跳，不抢锁", () => {
    killedAtLogoff(process.pid);
    expect(acquireInstance(dir, ME, { ...csrss(Date.now() - 60_000), bootTime })).toBeUndefined();
    expect(acquireInstance(dir, ME, { ...csrss(null), bootTime })).toBeUndefined();
    // 差几秒（时间精度、正赶上对时）不算复用
    expect(acquireInstance(dir, ME, { ...csrss(Date.now() - 27_000), bootTime })).toBeUndefined();
    // 认出就是引擎时，创建时刻再晚也让着（宁可不抢，也不两个引擎同时截图）
    expect(acquireInstance(dir, ME, { processState: () => "denied", inspect: () => ({ engine: true, startedAt: Date.now() }), bootTime })).toBeUndefined();
    expect(readFileSync(join(dir, "engine.lock", "pid"), "utf8")).toBe(String(process.pid));
  });

  it.runIf(process.platform === "win32")("真实查询：pid 文件写下之后才创建的进程，即使没有权限碰它也不当成写文件的引擎", async () => {
    child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    await new Promise<void>((resolve, reject) => { child!.once("spawn", resolve); child!.once("error", reject); });
    // 文件是 30 秒前写的，这个进程刚创建：它只可能是复用了旧 pid
    killedAtLogoff(child.pid!);
    // 当成没有权限碰它（别的会话的系统进程那样）：不能按「确认不是引擎」直接抢，只能看创建时刻
    const release = acquireInstance(dir, ME, { processState: () => "denied", bootTime });
    expect(release).toBeTypeOf("function");
    release!();
  }, 30_000);
});

describe("engineProcess：按命令行认引擎", () => {
  it("不认识的入口不算引擎；按入口脚本认得出（真实查询本进程）", () => {
    expect(engineProcess(process.pid, "Z:/no/such/entry-7f3a.js")).toBe(false);
    if (process.argv[1]) expect(engineProcess(process.pid, process.argv[1])).toBe(true);
  }, 30_000);

  it("查询输出：没有进程 → false；有进程、读不到命令行（提升权限）→ 认不出（null）；命令行按入口 / engine/main.js / memo-engine 认", () => {
    const entry = "C:\\Program Files\\ScreenMemo\\resources\\engine\\desktop\\engine\\main.js";
    const win = (output: string) => engineFromProcess(parseWindowsProcess(output), entry, "win32");
    expect(win("")).toBe(false);
    expect(win("\r\n")).toBe(false);
    expect(win(winRow("node.exe", null))).toBeNull();
    expect(win(winRow("node.exe", ""))).toBeNull();
    expect(win(winRow("node.exe", `"C:\\Program Files\\ScreenMemo\\resources\\engine\\node.exe" "${entry}"`))).toBe(true);
    expect(engineFromProcess(parseWindowsProcess(winRow("node.exe", "node D:\\dev\\app\\dist-desktop\\engine\\main.js")), "", "win32")).toBe(true);
    expect(engineFromProcess(parseWindowsProcess(winRow("memo-engine.exe", "memo-engine.exe --run")), "", "win32")).toBe(true);
    expect(win(winRow("chrome.exe", "\"C:\\chrome.exe\" --type=renderer"))).toBe(false);
    expect(engineFromProcess({ command: "/usr/local/bin/node /app/dist-desktop/engine/main.js" }, "", "darwin")).toBe(true);
    expect(engineFromProcess({ command: "/usr/bin/vim notes.txt" }, "", "darwin")).toBe(false);
  });

  it("解析 Win32_Process 查询的输出：名字、可执行文件、命令行、创建时刻；BOM、缺项都不出错，不是 JSON 抛错", () => {
    expect(parseWindowsProcess("")).toBeNull();
    expect(parseWindowsProcess(`\uFEFF${winRow("csrss.exe", null, 1_795_135_548_254)}`))
      .toEqual({ name: "csrss.exe", executable: "", command: "", startedAt: 1_795_135_548_254 });
    expect(parseWindowsProcess(winRow("node.exe", "node main.js", null, "C:\\node.exe")))
      .toEqual({ name: "node.exe", executable: "C:\\node.exe", command: "node main.js" });
    expect(() => parseWindowsProcess("锟斤拷")).toThrow();
  });
});

describe.runIf(process.platform === "win32")("Win32_Process 查询（实例锁和 engine_status 共用）", () => {
  let dir = "";
  let child: ChildProcess | undefined;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sm-instance-")); });
  afterEach(() => {
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    child = undefined;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("控制台是 OEM 代码页（没开 UTF-8 全球语言支持的中文系统是 936）时，路径里的中文和 é 也原样读回来，认得出引擎", async () => {
    // 打包版装在用户目录下：中文本地账户、José 这样的用户名会原样出现在引擎的命令行里
    const folder = join(dir, "用户 张三 José", "resources", "engine", "desktop", "engine");
    mkdirSync(folder, { recursive: true });
    const entry = join(folder, "main.js");
    writeFileSync(entry, "setInterval(() => {}, 1000);");
    const spawnedAt = Date.now();
    child = spawn(process.execPath, [entry], { stdio: "ignore", windowsHide: true });
    await new Promise<void>((resolve, reject) => { child!.once("spawn", resolve); child!.once("error", reject); });
    const args = windowsProcessQueryArgs(child.pid!);
    // 模拟那样的系统：PowerShell 起来时输出编码是 OEM 代码页 936（之后查询自己设的编码要能盖过它）
    args[args.length - 1] = `[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(936); ${args.at(-1)}`;
    const found = parseWindowsProcess(execFileSync("powershell.exe", args, { encoding: "utf8", windowsHide: true, timeout: 30_000 }));
    expect(found?.name).toBe("node.exe");
    expect(found?.command).toContain(entry);
    expect(engineFromProcess(found, entry)).toBe(true);
    // 创建时刻是墙钟毫秒（时区换算对）：就在刚才拉起它的时候
    expect(found?.startedAt).toBeGreaterThanOrEqual(spawnedAt - 2_000);
    expect(found?.startedAt).toBeLessThanOrEqual(Date.now() + 2_000);
  }, 30_000);

  it("查本进程：认得出入口脚本，创建时刻和按 process.uptime() 推算的一致；没有的 pid 认成「不是引擎」", () => {
    const identity = inspectProcess(process.pid, process.argv[1] ?? "");
    expect(identity.startedAt).toBeDefined();
    expect(Math.abs(identity.startedAt! - (Date.now() - process.uptime() * 1000))).toBeLessThan(3_000);
    expect(inspectProcess(DEAD)).toEqual({ engine: false });
  }, 30_000);
});

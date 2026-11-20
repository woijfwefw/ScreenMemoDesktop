// Windows 原生助手（native/windows，Rust）：用 build-native.mjs 真构建一份到临时目录（不碰 native/bin 里可能正被后台录制
// 使用的助手），再在 crate 里跑一遍 cargo test（纯函数：NotifyIconSettings 的路径展开与认条目、IsPromoted 的写入规则、
// 开机通知的重试节奏、appId / 排序 / 小写规则、协议解析与错误文案……都在 Rust 的单元测试里）。
// 这里另外从外面核对产物本身：GUI 子系统、版本资源里的文件说明和产品名（通知区域设置和系统通知显示的就是它），
// 并真的跑一下助手，只发不碰系统的请求（不显示图标、不截屏），看管道上的 UTF-8 收发。不碰注册表。只在 Windows 上跑。
// 没装 cargo 时这里会失败并说明要装什么，而不是静默跳过。
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNative, runCargo, WINDOWS_TARGET } from "./build-native.mjs";

describe.skipIf(process.platform !== "win32")("Windows 原生助手（Rust 构建产物）", () => {
  let dir = "";
  let helper = "";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sm-native-build-"));
    // 冷构建（第一次编 windows crate）要一两分钟
    await buildNative({ force: true, outputDir: dir });
    helper = join(dir, "screenmemo-native.exe");
  }, 600_000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("cargo test 全部通过（Rust 单元测试和产物的集成测试；会弹托盘图标的真机测试默认忽略）", async () => {
    // 输出照样打到终端，失败时能看到是哪一条；release 复用上面 cargo build 编好的依赖
    await runCargo(["test", "--release", "--locked", "--target", WINDOWS_TARGET]);
  }, 600_000);

  it("版本资源里的文件说明和产品名是 ScreenMemo，原始文件名是 screenmemo-native.exe；临时文件不留下", () => {
    const script =
      "$i = [Diagnostics.FileVersionInfo]::GetVersionInfo($env:SM_HELPER); " +
      "[Console]::Out.Write($i.FileDescription + '|' + $i.ProductName + '|' + $i.OriginalFilename)";
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      env: { ...process.env, SM_HELPER: helper },
      windowsHide: true,
      timeout: 60_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("ScreenMemo|ScreenMemo|screenmemo-native.exe");
    expect(readdirSync(dir).filter((name) => name.startsWith("screenmemo-native"))).toEqual(["screenmemo-native.exe"]);
  });

  it("按 GUI 子系统编译：没有控制台的父进程（引擎、Electron）拉起它时，Windows 不再配隐藏控制台和 conhost.exe", () => {
    const image = readFileSync(helper);
    const header = image.readUInt32LE(0x3c);
    expect(image.toString("latin1", header, header + 4)).toBe("PE\0\0");
    // 可选头里 Subsystem 的偏移（PE32 / PE32+ 一样）：2 = IMAGE_SUBSYSTEM_WINDOWS_GUI，3 = 控制台
    expect(image.readUInt16LE(header + 4 + 20 + 68)).toBe(2);
  });

  it("没有控制台也照样走管道：请求按 UTF-8 读、响应按 UTF-8 写（中文不乱），stdin 关了就退出，stderr 干净", () => {
    // 只用不碰系统的请求：不认识的操作、坏的 JSON、缺参数的 showIndicator（参数检查在显示图标之前）
    const result = spawnSync(helper, [], {
      input: ['{"id":"请求-1","operation":"nope"}', "not json", '{"id":3,"operation":"showIndicator","args":{"tooltip":"录制中"}}', ""].join("\n"),
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    // 原样是 UTF-8 的中文（不是 \u 转义、也不是 ANSI 代码页）
    expect(result.stdout).toContain('"id":"请求-1"');
    const lines = result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { id: unknown; error?: string });
    expect(lines).toHaveLength(3);
    expect(lines[0]).toEqual({ id: "请求-1", error: "Unknown native operation: nope" });
    expect(lines[1].id).toBeNull();
    expect(typeof lines[1].error).toBe("string");
    expect(lines[2]).toEqual({ id: 3, error: "A stop label is required." });
  });

  it("没有改动时再构建一次：产物不动（dev.mjs 每次启动都会调，不能每次都把运行中的助手挪开）", async () => {
    const before = readFileSync(helper);
    const { mtimeMs } = statSync(helper);
    await buildNative({ outputDir: dir });
    expect(readFileSync(helper).equals(before)).toBe(true);
    expect(statSync(helper).mtimeMs).toBe(mtimeMs);
    expect(readdirSync(dir).filter((name) => name.startsWith("screenmemo-native"))).toEqual(["screenmemo-native.exe"]);
  }, 120_000);
});

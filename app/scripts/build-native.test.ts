// Windows 原生助手（native/windows，Rust）：用 build-native.mjs 真构建一份到临时目录（不碰 native/bin 里可能正被后台录制
// 使用的助手），再在 crate 里跑一遍 cargo test（纯函数：NotifyIconSettings 的路径展开与认条目、IsPromoted 的写入规则、
// 开机通知的重试节奏、appId / 排序 / 小写规则、协议解析与错误文案……都在 Rust 的单元测试里）。
// 这里另外从外面核对产物本身：GUI 子系统、版本资源里的文件说明和产品名（通知区域设置和系统通知显示的就是它），
// 并真的跑一下助手，只发不碰系统的请求（不显示图标、不截屏），看管道上的 UTF-8 收发。不碰注册表。只在 Windows 上跑。
// 没装 cargo 时这里会失败并说明要装什么，而不是静默跳过。
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildNative,
  CARGO_TARGET_DIR,
  cargoEnvironment,
  cargoFailureHint,
  LOCK_HINT,
  remapPathConfig,
  runCargo,
  RUST_SETUP,
  WINDOWS_TARGET,
} from "./build-native.mjs";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");

/** PE32+ 导入表里的 DLL 名。 */
function importedDlls(image: Buffer): string[] {
  const pe = image.readUInt32LE(0x3c);
  const sections = image.readUInt16LE(pe + 6);
  const optional = pe + 24;
  const sectionTable = optional + image.readUInt16LE(pe + 20);
  const offsetOf = (rva: number) => {
    for (let index = 0; index < sections; index++) {
      const header = sectionTable + index * 40;
      const size = Math.max(image.readUInt32LE(header + 8), image.readUInt32LE(header + 16));
      const address = image.readUInt32LE(header + 12);
      if (rva >= address && rva < address + size) return rva - address + image.readUInt32LE(header + 20);
    }
    throw new Error(`RVA ${rva} is outside every section`);
  };
  const names: string[] = [];
  // 数据目录 1（导入表）：PE32+ 的数据目录从可选头 112 字节处开始，每项 8 字节
  for (let descriptor = offsetOf(image.readUInt32LE(optional + 112 + 8)); image.readUInt32LE(descriptor + 12) !== 0; descriptor += 20) {
    const name = offsetOf(image.readUInt32LE(descriptor + 12));
    names.push(image.toString("latin1", name, image.indexOf(0, name)));
  }
  return names;
}

describe("调 cargo 的环境与失败提示", () => {
  it("不把 RUSTFLAGS / CARGO_ENCODED_RUSTFLAGS 传给 cargo（不分大小写）：它们会整个顶掉 config 里的 crt-static", () => {
    const { env, dropped } = cargoEnvironment({
      PATH: "C:\\bin",
      RustFlags: "-C target-cpu=native",
      CARGO_ENCODED_RUSTFLAGS: "-Dwarnings",
      Cargo_Target_Dir: "D:\\elsewhere",
      CARGO_BUILD_JOBS: "4",
    });
    expect(dropped.sort()).toEqual(["CARGO_ENCODED_RUSTFLAGS", "RustFlags"]);
    expect(env).toEqual({ PATH: "C:\\bin", CARGO_BUILD_JOBS: "4", CARGO_TARGET_DIR });
    expect(cargoEnvironment({ PATH: "x" }).dropped).toEqual([]);
  });

  it("终端能上色时让 cargo 照样上色（stderr 经管道转发），开发者自己设了就不动", () => {
    expect(cargoEnvironment({}, { color: true }).env.CARGO_TERM_COLOR).toBe("always");
    expect(cargoEnvironment({}, { color: false }).env.CARGO_TERM_COLOR).toBeUndefined();
    expect(cargoEnvironment({ cargo_term_color: "never" }, { color: true }).env).toEqual({ cargo_term_color: "never", CARGO_TARGET_DIR });
  });

  it("只有缺工具链 / 链接器 / rc.exe 时才附安装说明；Cargo.lock 过期说怎么更新；编译错误、测试失败不加", () => {
    expect(cargoFailureHint("error: toolchain '1.95.0-x86_64-pc-windows-msvc' is not installed\n")).toBe(RUST_SETUP);
    expect(cargoFailureHint("error: linker `link.exe` not found\n  |\n  = note: program not found\n")).toBe(RUST_SETUP);
    expect(cargoFailureHint("note: the msvc targets depend on the msvc linker but `link.exe` was not found\n")).toBe(RUST_SETUP);
    expect(
      cargoFailureHint("error[E0463]: can't find crate for `std`\n  = note: the `x86_64-pc-windows-msvc` target may not be installed"),
    ).toBe(RUST_SETUP);
    expect(
      cargoFailureHint(
        "thread 'main' panicked at build.rs:10:10:\ncompiling the Win32 resources (screenmemo-native.rc) failed: is the Windows SDK (rc.exe) installed?",
      ),
    ).toBe(RUST_SETUP);
    expect(
      cargoFailureHint(
        "error: the lock file D:\\x\\Cargo.lock needs to be updated but --locked was passed to prevent this\n" +
          "If you want to try to generate the lock file without accessing the network, remove the --locked flag and use --offline instead.",
      ),
    ).toBe(LOCK_HINT);
    expect(cargoFailureHint("error: cannot update the lock file D:\\x\\Cargo.lock because --locked was passed to prevent this")).toBe(
      LOCK_HINT,
    );
    expect(cargoFailureHint("error[E0308]: mismatched types\n --> src/main.rs:3:5\nerror: could not compile `screenmemo-native`")).toBe("");
    expect(cargoFailureHint("test tray::tests::clip ... FAILED\nerror: test failed, to rerun pass `--bin screenmemo-native`")).toBe("");
    expect(cargoFailureHint("")).toBe("");
  });

  it("构建机路径映射成固定前缀：--config 的值是合法的 TOML 数组（反斜杠、引号都转义）；位置查不到就少一项", () => {
    const args = remapPathConfig({ cargoHome: "C:\\Users\\Zoë \"x\"\\.cargo", sysroot: "C:\\Users\\a\\.rustup\\toolchains\\1.95.0-x86_64-pc-windows-msvc" });
    expect(args[0]).toBe("--config");
    const [key, value] = args[1].split(/=(.*)/s);
    expect(key).toBe(`target.${WINDOWS_TARGET}.rustflags`);
    // TOML 基本字符串和 JSON 字符串的转义规则在这里一致，所以能用 JSON 解析回来核对
    expect(JSON.parse(value)).toEqual([
      "--remap-path-prefix=C:\\Users\\Zoë \"x\"\\.cargo=/cargo",
      "--remap-path-prefix=C:\\Users\\a\\.rustup\\toolchains\\1.95.0-x86_64-pc-windows-msvc=/rust-sysroot",
    ]);
    expect(remapPathConfig({ cargoHome: "D:\\c", sysroot: null })[1]).toBe(`target.${WINDOWS_TARGET}.rustflags=["--remap-path-prefix=D:\\\\c=/cargo"]`);
    expect(remapPathConfig({ cargoHome: null, sysroot: null })).toEqual([]);
  });

  it("crate 自己的 target/（不在 crate 目录里跑 cargo --manifest-path 时产物落在这里）被 git 忽略", () => {
    const result = spawnSync("git", ["-C", appDir, "check-ignore", "-q", "--no-index", "native/windows/target/release/x.exe"], {
      windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    // 源码本身当然不能被忽略
    const source = spawnSync("git", ["-C", appDir, "check-ignore", "-q", "--no-index", "native/windows/src/main.rs"], { windowsHide: true });
    expect(source.status).toBe(1);
  });
});

describe.skipIf(process.platform !== "win32")("Windows 原生助手（Rust 构建产物）", () => {
  let dir = "";
  let helper = "";
  const savedRustflags = process.env.RUSTFLAGS;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sm-native-build-"));
    // 开发机 / CI 上常见的 RUSTFLAGS（-C target-cpu=native、-D warnings……）会整个顶掉 .cargo/config.toml 里的 crt-static：
    // 这里故意设一个，构建和下面的 cargo test 都必须不受影响（产物不导入 C 运行时，见下面的用例和 tests/identity.rs）
    process.env.RUSTFLAGS = "-Cdebuginfo=0";
    // 冷构建（第一次编 windows crate）要一两分钟
    await buildNative({ force: true, outputDir: dir });
    helper = join(dir, "screenmemo-native.exe");
  }, 600_000);

  afterAll(() => {
    if (savedRustflags === undefined) delete process.env.RUSTFLAGS;
    else process.env.RUSTFLAGS = savedRustflags;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("C 运行时静态链接：只导入系统 DLL，没有 VCRUNTIME140.dll / api-ms-win-crt-*（环境里有 RUSTFLAGS 也一样）", () => {
    const dlls = importedDlls(readFileSync(helper)).map((name) => name.toLowerCase());
    expect(dlls).toContain("kernel32.dll");
    expect(dlls.filter((name) => /^(vcruntime|msvcp|msvcr|ucrtbase|concrt|api-ms-win-crt-)/.test(name))).toEqual([]);
  });

  it("发行包里不带构建机的路径：依赖源码、标准库的位置都映射成 /cargo、/rust-sysroot（默认装法下这些路径含用户名）", () => {
    const text = readFileSync(helper).toString("latin1");
    const home = process.env.USERPROFILE ?? "";
    const leaks = [process.env.CARGO_HOME, process.env.RUSTUP_HOME, home && join(home, ".cargo"), home && join(home, ".rustup")]
      .filter((needle): needle is string => Boolean(needle))
      .filter((needle) => text.toLowerCase().includes(needle.toLowerCase()));
    expect(leaks).toEqual([]);
    // 依赖源码和工具链的路径都只剩映射后的相对前缀，前面不再有盘符
    expect(text).not.toMatch(/[A-Za-z]:\\[^\0]{0,200}?\\registry\\src\\/);
    expect(text).not.toMatch(/[A-Za-z]:\\[^\0]{0,200}?\\toolchains\\/);
    expect(text).toContain("/cargo\\registry\\src\\");
  });

  it("产物可复现：/Brepro 下 PE 里没有链接时间戳（源码没变时重编逐字节相同，切分支不会触发换助手）", () => {
    const image = readFileSync(helper);
    const header = image.readUInt32LE(0x3c);
    // COFF 文件头的 TimeDateStamp：/Brepro 时是内容哈希，不再是当前时间（落在构建前后的这几分钟里）
    const stamp = image.readUInt32LE(header + 8) * 1000;
    expect(Math.abs(stamp - Date.now())).toBeGreaterThan(3_600_000);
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

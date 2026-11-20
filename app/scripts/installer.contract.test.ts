// 安装器 / 打包的契约测试：build/installer.nsh、macOS 的 LaunchAgent plist、electron-builder.json
// 和 TS 侧的约定（C4 的登录项名字、paths.ts 的数据目录）对得上；不真的打包，也绝不运行生成的安装器。
// 最后一组会运行一个只插了 installer.nsh 几个宏的小程序（不是安装器：什么都不装，$INSTDIR 和 APPDATA 都指向临时目录，
// 应用的 exe 名是随机的，不可能撞上真实进程），对着临时目录里的假引擎验证停止、查找、结束的实际行为。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { dataDir } from "../desktop/shared/paths.ts";
import { LOGIN_ITEM_NAME, MAC_LOGIN_PLIST, MAC_LOGIN_SERVICE } from "../desktop/login-item.ts";

// 约定 C4：Windows 登录项（Run / StartupApproved\Run）的值名；macOS LaunchAgent 的 Label 和 plist 文件名。
// MAC_LOGIN_PLIST 就是传给 app.setLoginItemSettings / getLoginItemSettings 的 serviceName：Electron 把它原样交给
// [SMAppService agentServiceWithPlistName:]，那里要的是 Contents/Library/LaunchAgents/ 里的完整文件名（带 .plist），
// 不会自己补扩展名；传成 Label 的话系统找不到这个 agent，status 永远是 not-found。
// 值从 desktop/login-item.ts 导入，主进程注册和安装器清理用的是同一份名字；字面量再断言一次，免得两边一起被改错。
const MAC_LOGIN_LABEL = MAC_LOGIN_SERVICE;

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

type BuilderConfig = {
  appId: string;
  productName: string;
  win: { icon: string };
  nsis: { oneClick?: boolean; perMachine?: boolean; include: string };
  mac: { icon: string; extraFiles?: { from: string; to: string }[] };
};

const builderConfig = JSON.parse(readFileSync(join(appDir, "electron-builder.json"), "utf8")) as BuilderConfig;
const installerPath = join(appDir, builderConfig.nsis.include);
const plistPath = join(appDir, "build", "mac", "LaunchAgents", MAC_LOGIN_PLIST);
const nsisTemplates = join(dirname(require.resolve("app-builder-lib/package.json")), "templates", "nsis");

/** 去掉整行注释（; 或 # 开头），保留行号无关的代码行 */
function nsisCode(source: string): string[] {
  return source.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !/^[;#]/.test(line));
}

function macroBody(lines: string[], name: string): string[] {
  const start = lines.findIndex((line) => new RegExp(`^!macro\\s+${name}(\\s|$)`).test(line));
  expect(start, `缺少宏 ${name}`).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, index) => index > start && /^!macroend\b/i.test(line));
  expect(end, `宏 ${name} 没有 !macroend`).toBeGreaterThan(start);
  return lines.slice(start + 1, end);
}

/** 每一行外面套着哪些 LogicLib 条件块（${if} / ${ifNot} …… ${endIf}） */
function withEnclosingBlocks(lines: string[]): { line: string; blocks: string[] }[] {
  const stack: string[] = [];
  return lines.map((line) => {
    const current = { line, blocks: [...stack] };
    if (/^\$\{(if|ifNot|unless)\}/i.test(line)) stack.push(line);
    else if (/^\$\{(endIf|endUnless)\}/i.test(line)) stack.pop();
    return current;
  });
}

/** 只认这里用到的几种值：string / true / false / string 数组 */
function parsePlist(source: string): Record<string, string | boolean | string[]> {
  const dict = /<dict>([\s\S]*)<\/dict>/.exec(source.replace(/<!--[\s\S]*?-->/g, ""))?.[1] ?? "";
  const entries: Record<string, string | boolean | string[]> = {};
  const pattern = /<key>([^<]+)<\/key>\s*(?:<string>([^<]*)<\/string>|<(true|false)\/>|<array>([\s\S]*?)<\/array>)/g;
  for (const match of dict.matchAll(pattern)) {
    const [, key, text, flag, array] = match;
    entries[key] = text !== undefined ? text
      : flag !== undefined ? flag === "true"
        : [...(array ?? "").matchAll(/<string>([^<]*)<\/string>/g)].map((item) => item[1]);
  }
  return entries;
}

describe("登录项名字（主进程注册和安装器共用）", () => {
  it("值名、Label、plist 文件名都是约定的字面量", () => {
    expect(LOGIN_ITEM_NAME).toBe("ScreenMemoDesktop");
    expect(MAC_LOGIN_LABEL).toBe("com.fqyw.screenmemo.desktop.login");
    expect(MAC_LOGIN_PLIST).toBe("com.fqyw.screenmemo.desktop.login.plist");
  });
});

describe("electron-builder.json", () => {
  it("通过 electron-builder 自己的配置校验", async () => {
    const { validateConfiguration } = require("app-builder-lib/out/util/config/config.js") as {
      validateConfiguration: (config: unknown, logger: { isEnabled: boolean }) => Promise<void>;
    };
    await expect(validateConfiguration(builderConfig, { isEnabled: false })).resolves.toBeUndefined();
  });

  it("引用的随仓库文件都存在", () => {
    const referenced = [
      builderConfig.win.icon,
      builderConfig.mac.icon,
      builderConfig.nsis.include,
      ...(builderConfig.mac.extraFiles ?? []).map((entry) => entry.from),
    ];
    for (const file of referenced) expect(existsSync(join(appDir, file)), file).toBe(true);
  });

  it("NSIS 按用户安装并引入 build/installer.nsh", () => {
    // installer.nsh 按当前用户找数据目录（%APPDATA%）、删 HKCU 下的登录项，前提是按用户安装
    expect(builderConfig.nsis).toMatchObject({ oneClick: true, perMachine: false, include: "build/installer.nsh" });
  });

  it("macOS 把 LaunchAgent plist 放进 Contents/Library/LaunchAgents/，文件名就是 serviceName", () => {
    // mac 上 extraFiles 的根目录是 .app/Contents
    const agents = (builderConfig.mac.extraFiles ?? []).filter((entry) => posix.dirname(entry.to) === "Library/LaunchAgents");
    expect(agents).toHaveLength(1);
    const [agent] = agents;
    // 打进包里的文件名必须和传给 setLoginItemSettings 的 serviceName 一字不差（含 .plist）
    expect(posix.basename(agent.to)).toBe(MAC_LOGIN_PLIST);
    expect(agent.from).toBe(`build/mac/LaunchAgents/${MAC_LOGIN_PLIST}`);
  });
});

describe("macOS LaunchAgent plist", () => {
  const plist = parsePlist(readFileSync(plistPath, "utf8"));

  it("Label 是 serviceName 去掉 .plist", () => {
    expect(MAC_LOGIN_PLIST.endsWith(".plist")).toBe(true);
    expect(basename(plistPath)).toBe(MAC_LOGIN_PLIST);
    expect(plist.Label).toBe(MAC_LOGIN_PLIST.slice(0, -".plist".length));
    expect(plist.Label).toBe(MAC_LOGIN_LABEL);
  });

  it("拉起 app 主程序并带 --background，启动器退出不连带引擎，也不保活", () => {
    const executable = `Contents/MacOS/${builderConfig.productName}`;
    expect(plist.BundleProgram).toBe(executable);
    expect(plist.ProgramArguments).toEqual([executable, "--background"]);
    expect(plist.RunAtLoad).toBe(true);
    expect(plist.AbandonProcessGroup).toBe(true);
    expect(plist).not.toHaveProperty("KeepAlive");
    expect(plist.AssociatedBundleIdentifiers).toEqual([builderConfig.appId]);
  });
});

describe("build/installer.nsh", () => {
  const source = readFileSync(installerPath, "utf8");
  const lines = nsisCode(source);

  it("卸载时删 Run 和 StartupApproved\\Run 的登录项，而且都包在 ${ifNot} ${isUpdated} 里", () => {
    const body = withEnclosingBlocks(macroBody(lines, "customUnInstall"));
    const deletions = body.filter(({ line }) => /^DeleteReg/i.test(line));
    expect(deletions.map(({ line }) => line)).toEqual([
      `DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "${LOGIN_ITEM_NAME}"`,
      `DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run" "${LOGIN_ITEM_NAME}"`,
    ]);
    for (const { blocks } of deletions) {
      expect(blocks.some((block) => /^\$\{ifNot\}\s+\$\{isUpdated\}$/i.test(block))).toBe(true);
    }
    // 别处不许碰注册表：更新时安装器会静默跑旧版卸载程序，任何漏在条件外面的删除都会把开机启动关掉
    expect(lines.filter((line) => /^DeleteReg/i.test(line))).toHaveLength(deletions.length);
  });

  const template = nsisCode(readFileSync(join(nsisTemplates, "include", "allowOnlyOneInstallerInstance.nsh"), "utf8"));
  const stopEngine = "!insertmacro screenMemoStopEngine";
  /** 复制件里换掉的两个宏，换回模板的名字以后应该和模板逐行一致 */
  const asTemplate = (line: string) => line
    .replace(/^!insertmacro screenMemoFindProcess /, "!insertmacro FIND_PROCESS ")
    .replace(/^!insertmacro screenMemoKillProcess /, "!insertmacro KILL_PROCESS ");
  /** 模板按 $INSTDIR 比前缀不带分隔符（Programs\app 会把 Programs\appium-inspector 也算进来），复制件要带上 */
  const withSeparator = (line: string) => line.replace("StartsWith('$INSTDIR', ", "StartsWith('$INSTDIR\\', ");
  /** Windows PowerShell 5.1 里单个 CimInstance 的 .Count 是 $null：模板在只有一个进程匹配时当成没找到，复制件先 @() 成数组 */
  const asArray = (line: string) => line.replace("if ((Get-CimInstance ", "if (@(Get-CimInstance ");

  it("覆盖 customCheckAppRunning：和默认一样先探测 PowerShell，再走默认流程的复制件", () => {
    expect(macroBody(lines, "customCheckAppRunning")).toEqual([
      "!insertmacro IS_POWERSHELL_AVAILABLE",
      "!insertmacro screenMemoCheckAppRunning",
    ]);
    expect(macroBody(template, "CHECK_APP_RUNNING")).toContain("!insertmacro customCheckAppRunning");
    // 覆盖以后模板不再引入 getProcessInfo.nsh、不再声明 $pid（复制件要用），所以要自己补上
    const guard = template.indexOf("!ifmacrondef customCheckAppRunning");
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(template.slice(guard + 1, guard + 4)).toEqual(['!include "getProcessInfo.nsh"', "Var pid", "!endif"]);
    expect(template).toContain("!macro IS_POWERSHELL_AVAILABLE");
    expect(lines).toContain('!include "getProcessInfo.nsh"');
    expect(lines).toContain("Var pid");
  });

  it("复制件和 app-builder-lib 的 _CHECK_APP_RUNNING 逐行一致，只多一行停引擎、查找和结束换成自己的宏", () => {
    // electron-builder 升级后模板一变这里就失败：照新模板重新复制，再把停引擎那一行插回原位、换回自己的两个宏
    const copy = macroBody(lines, "screenMemoCheckAppRunning");
    expect(copy.filter((line) => line !== stopEngine).map(asTemplate)).toEqual(macroBody(template, "_CHECK_APP_RUNNING"));
    // 模板的 FIND_PROCESS / KILL_PROCESS 一处都不许再用（它们按不带分隔符的前缀找进程，也看不见没有 PowerShell 时的引擎）
    expect(lines.filter((line) => /^!insertmacro\s+(FIND_PROCESS|KILL_PROCESS)\b/.test(line))).toEqual([]);
    expect(copy.filter((line) => line.startsWith("!insertmacro screenMemoFindProcess "))).toHaveLength(3);
    expect(copy.filter((line) => line.startsWith("!insertmacro screenMemoKillProcess "))).toHaveLength(2);
  });

  it("screenMemoFindProcess / screenMemoKillProcess 是模板 FIND_PROCESS / KILL_PROCESS 的复制件：前缀带分隔符、按数组数，最后再按 engine.pid 找引擎", () => {
    const templateFind = macroBody(template, "FIND_PROCESS");
    const templateKill = macroBody(template, "KILL_PROCESS");
    // 替换必须真的命中模板里那一行 PowerShell，否则模板措辞一变，这里就成了没改
    expect(templateFind.filter((line) => withSeparator(line) !== line)).toHaveLength(1);
    expect(templateFind.filter((line) => asArray(line) !== line)).toHaveLength(1);
    expect(templateKill.filter((line) => withSeparator(line) !== line)).toHaveLength(1);

    const find = macroBody(lines, "screenMemoFindProcess");
    expect(lines).toContain("!macro screenMemoFindProcess _FILE _RETURN");
    expect(find.slice(0, templateFind.length)).toEqual(templateFind.map((line) => asArray(withSeparator(line))));
    // 不管走的是 PowerShell 还是 tasklist，没找到时都再按 engine.pid 找一次引擎
    expect(find.slice(templateFind.length)).toEqual([
      "${if} ${_RETURN} != 0",
      "!insertmacro screenMemoEnginePid ${_RETURN}",
      "${if} ${_RETURN} != 0",
      "StrCpy ${_RETURN} 0",
      "${else}",
      "StrCpy ${_RETURN} 1",
      "${endIf}",
      "${endIf}",
    ]);

    const kill = macroBody(lines, "screenMemoKillProcess");
    expect(lines).toContain("!macro screenMemoKillProcess _FILE _FORCE");
    expect(kill.slice(0, templateKill.length)).toEqual(templateKill.map(withSeparator));
    expect(kill.slice(templateKill.length)).toEqual(["!insertmacro screenMemoTerminateEngine"]);

    // 整个文件里按 $INSTDIR 比前缀的地方都带分隔符
    expect(lines.filter((line) => line.includes("StartsWith('$INSTDIR'"))).toEqual([]);
    expect(lines.filter((line) => line.includes("StartsWith('$INSTDIR\\', 'CurrentCultureIgnoreCase')"))).toHaveLength(2);
  });

  it("用户确认要关（或静默 / 更新）之后才停引擎：在 doStopProcess: 之后、第一次结束进程之前", () => {
    const copy = macroBody(lines, "screenMemoCheckAppRunning");
    const at = copy.indexOf(stopEngine);
    expect(copy.filter((line) => line === stopEngine)).toHaveLength(1);
    expect(copy.slice(at - 2, at)).toEqual(["doStopProcess:", 'DetailPrint "$(appClosing)"']);
    expect(copy[at + 1]).toMatch(/^!insertmacro screenMemoKillProcess /);
    // 「正在运行」提示和取消即退出的 Quit 都在它前面，取消安装时录制不受影响
    const prompt = copy.findIndex((line) => line.startsWith("MessageBox MB_OKCANCEL"));
    expect(prompt).toBeGreaterThanOrEqual(0);
    expect(prompt).toBeLessThan(at);
    expect(copy.slice(prompt + 1, prompt + 2)).toEqual(["Quit"]);
    // 别处不许再停引擎
    expect(lines.filter((line) => line === stopEngine)).toHaveLength(1);
  });

  it("按 engine.pid → engine.stop 的协议停引擎，最多等 8 s", () => {
    // 这些只是文字核对；System::Call 的签名写错一个字符照样能编译，真正的保障是下面「运行时」那一组
    const open = macroBody(lines, "screenMemoOpenEngine").join("\n");
    expect(open).toContain('ExpandEnvStrings $R0 "%APPDATA%"');
    expect(open).toContain('StrCpy $R0 "$R0\\ScreenMemoDesktop"');
    expect(open).toContain('FileOpen $R1 "$R0\\engine.pid" r');
    expect(open).toContain('${if} $R5 != "$INSTDIR\\"');
    const body = macroBody(lines, "screenMemoStopEngine").join("\n");
    expect(body).toContain("!insertmacro screenMemoOpenEngine");
    // 先写临时文件，再整体替换成 engine.stop（同 engine-control.ts 的 writeStopFile）
    expect(body).toContain('StrCpy $R4 "$R0\\engine.stop.$R1.tmp"');
    expect(body).toContain('StrCpy $R5 "$R0\\engine.stop"');
    expect(body).toMatch(/MoveFileExW\(w R4, w R5, i 1\)/);
    expect(body).toMatch(/WaitForSingleObject\(p R3, i 8000\)/);
    // 找引擎、停引擎、结束引擎都只认 screenMemoOpenEngine 认出来的进程
    for (const name of ["screenMemoEnginePid", "screenMemoTerminateEngine"]) {
      expect(macroBody(lines, name)).toContain("!insertmacro screenMemoOpenEngine");
    }
  });

  it.runIf(process.platform === "win32")("找的数据目录和 paths.ts 的默认目录一致", () => {
    const saved = { appData: process.env.APPDATA, dataDir: process.env.SCREENMEMO_DATA_DIR };
    const root = mkdtempSync(join(tmpdir(), "screenmemo-installer-"));
    try {
      process.env.APPDATA = root;
      delete process.env.SCREENMEMO_DATA_DIR;
      expect(dataDir()).toBe(join(root, "ScreenMemoDesktop"));
    } finally {
      if (saved.appData === undefined) delete process.env.APPDATA; else process.env.APPDATA = saved.appData;
      if (saved.dataDir === undefined) delete process.env.SCREENMEMO_DATA_DIR; else process.env.SCREENMEMO_DATA_DIR = saved.dataDir;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// 本机有 electron-builder 缓存的 NSIS 时，用 electron-builder 的模板真的编译一遍（-WX：警告也算失败），
// 安装器、卸载程序两种构建各一次。没有缓存（CI、非 Windows）就跳过。
const nsisCache = process.env.ELECTRON_BUILDER_CACHE
  ?? (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "electron-builder", "Cache") : "");
const nsisDir = join(nsisCache, "nsis", "nsis-3.0.4.1");
const nsisResources = join(nsisCache, "nsis", "nsis-resources-3.4.1");
const makensis = join(nsisDir, "Bin", "makensis.exe");
const canCompile = process.platform === "win32" && nsisCache !== "" && existsSync(makensis) && existsSync(nsisResources);

/** 两种 harness 共用的开头：模板的 include、isUpdated、installer.nsh 和它要的 define / LangString */
function harnessHead(outFile: string, appExecutable: string): string[] {
  return [
    "Unicode true",
    `!addincludedir "${join(nsisTemplates, "include")}"`,
    `!addplugindir /x86-unicode "${join(nsisResources, "plugins", "x86-unicode")}"`,
    '!include "StdUtils.nsh"',
    // electron-builder 的 NsisScriptGenerator.flags(["updated"]) 生成的就是这一段
    "!macro _isUpdated _a _b _t _f",
    '  ${StdUtils.TestParameter} $R9 "updated"',
    '  StrCmp "$R9" "true" `${_t}` `${_f}`',
    "!macroend",
    '!define isUpdated `"" isUpdated ""`',
    `!include "${installerPath}"`,
    `!define APP_EXECUTABLE_FILENAME "${appExecutable}"`,
    `!define PRODUCT_NAME "${builderConfig.productName}"`,
    '!define APP_GUID "screenmemo-installer-contract"',
    `Name "${builderConfig.productName}"`,
    `OutFile "${outFile}"`,
    "RequestExecutionLevel user",
    'LangString appRunning 1033 "running"',
    'LangString appClosing 1033 "closing"',
    'LangString appCannotBeClosed 1033 "cannot be closed"',
    '!include "allowOnlyOneInstallerInstance.nsh"',
  ];
}

function compileNsis(directory: string, lines: string[], defines: string[] = []) {
  const script = join(directory, "harness.nsi");
  writeFileSync(script, [...lines, ""].join("\r\n"));
  const args = ["-WX", "-V2", "-INPUTCHARSET", "UTF8", ...defines.map((name) => `-D${name}`), script];
  return spawnSync(makensis, args, { env: { ...process.env, NSISDIR: nsisDir }, encoding: "utf8", windowsHide: true });
}

describe.runIf(canCompile)("makensis 编译", () => {
  const scratch: string[] = [];
  afterEach(() => { for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true }); });

  for (const mode of ["installer", "uninstaller"] as const) {
    it(`${mode} 构建没有错误和警告`, () => {
      const directory = mkdtempSync(join(tmpdir(), "screenmemo-nsis-"));
      scratch.push(directory);
      const result = compileNsis(directory, [
        ...harnessHead(join(directory, "harness.exe"), `${builderConfig.productName}.exe`),
        "!ifdef BUILD_UNINSTALLER",
        "  Section",
        '    WriteUninstaller "$PLUGINSDIR\\uninstall.exe"',
        "  SectionEnd",
        "  Function un.checkAppRunning",
        "    !insertmacro CHECK_APP_RUNNING",
        "  FunctionEnd",
        '  Section "un.install"',
        "    Call un.checkAppRunning",
        "    !insertmacro customUnInstall",
        "  SectionEnd",
        "!else",
        "  Section",
        "    !insertmacro CHECK_APP_RUNNING",
        "  SectionEnd",
        "!endif",
      ], mode === "uninstaller" ? ["BUILD_UNINSTALLER"] : []);
      expect(result.error).toBeUndefined();
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    }, 60_000);
  }
});

// System::Call 的签名（OpenProcess 的访问掩码、QueryFullProcessImageNameW 的 *i、WaitForSingleObject……）要到运行时
// 才由插件解析，写错一个字符照样能编译、上面的文字核对也照样通过：*i R5 写成 i R5 会让安装器访问冲突崩溃，
// 掩码少了 SYNCHRONIZE 会让 8 s 等待立刻返回、引擎被直接结束。所以这里把宏真的跑一遍。
// 跑的是只插了这几个宏的静默小程序，不是安装器：$INSTDIR、APPDATA 都指向临时目录，应用 exe 名随机，
// 默认流程按 exe 名 / $INSTDIR 结束进程时碰不到任何真实进程；「引擎」是临时目录里的 node 副本跑的假引擎。
describe.runIf(canCompile)("运行时：只插安装器宏的静默小程序 + 假引擎", () => {
  let root = "";
  let harnessExe = "";
  let instDir = "";
  let engineExe = "";
  let siblingExe = "";
  let fakeEngine = "";
  let dataCount = 0;
  const children: ChildProcess[] = [];

  beforeAll(() => {
    // 长路径：临时目录带 8.3 短名时，QueryFullProcessImageNameW 返回的是长名，前缀会对不上
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "screenmemo-nsis-run-")));
    const build = join(root, "build");
    mkdirSync(build);
    harnessExe = join(build, "harness.exe");
    const result = compileNsis(build, [
      ...harnessHead(harnessExe, `screenmemo-harness-${randomUUID()}.exe`),
      "SilentInstall silent",
      "Var /GLOBAL CmdPath",
      "Var /GLOBAL PowerShellPath",
      "Var /GLOBAL testCase",
      "Var /GLOBAL testResult",
      "Section",
      "  ReadEnvStr $INSTDIR SCREENMEMO_TEST_INSTDIR",
      // 没拿到临时目录就什么都不做：$INSTDIR 为空时按前缀找进程会把所有进程都算进来
      "  StrLen $0 $INSTDIR",
      "  ${if} $0 < 10",
      "    Quit",
      "  ${endIf}",
      "  ReadEnvStr $testCase SCREENMEMO_TEST_CASE",
      '  StrCpy $CmdPath "$SYSDIR\\cmd.exe"',
      '  StrCpy $PowerShellPath "$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe"',
      "  ReadEnvStr $0 SCREENMEMO_TEST_POWERSHELL",
      '  ${if} $0 != "off"',
      "    !insertmacro IS_POWERSHELL_AVAILABLE",
      "  ${else}",
      "    StrCpy $IsPowerShellAvailable 1",
      "  ${endIf}",
      '  StrCpy $testResult ""',
      '  ${if} $testCase == "stop"',
      "    !insertmacro screenMemoStopEngine",
      '    StrCpy $testResult "done"',
      '  ${elseIf} $testCase == "find"',
      '    !insertmacro screenMemoFindProcess "${APP_EXECUTABLE_FILENAME}" $R0',
      "    StrCpy $testResult $R0",
      '  ${elseIf} $testCase == "check"',
      "    !insertmacro screenMemoCheckAppRunning",
      '    StrCpy $testResult "done"',
      "  ${endIf}",
      "  ReadEnvStr $1 SCREENMEMO_TEST_RESULT",
      "  FileOpen $0 $1 w",
      '  FileWrite $0 "$IsPowerShellAvailable $testResult"',
      "  FileClose $0",
      "SectionEnd",
    ]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);

    // 按用户安装的布局：$INSTDIR\resources\engine\node.exe；旁边放一个名字以 app 开头的兄弟目录
    instDir = join(root, "app");
    engineExe = join(instDir, "resources", "engine", "node.exe");
    mkdirSync(dirname(engineExe), { recursive: true });
    copyFileSync(process.execPath, engineExe);
    siblingExe = join(root, "appium", "node.exe");
    mkdirSync(dirname(siblingExe));
    copyFileSync(engineExe, siblingExe);

    // 假引擎：argv = [数据目录（"-" = 不写 engine.pid，只是个普通进程）, 看到停止请求后多久退出（毫秒；never = 不理）]
    fakeEngine = join(root, "fake-engine.mjs");
    writeFileSync(fakeEngine, [
      'import { readFileSync, rmSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "const [dataDir, delay] = process.argv.slice(2);",
      "setTimeout(() => process.exit(3), 60_000);",
      'if (dataDir !== "-") {',
      '  const pidPath = join(dataDir, "engine.pid");',
      "  writeFileSync(pidPath, String(process.pid));",
      '  if (delay !== "never") {',
      "    const timer = setInterval(() => {",
      '      let request = "";',
      '      try { request = readFileSync(join(dataDir, "engine.stop"), "utf8").trim(); } catch { return; }',
      "      if (request !== String(process.pid)) return;",
      "      clearInterval(timer);",
      "      setTimeout(() => { rmSync(pidPath, { force: true }); process.exit(0); }, Number(delay));",
      "    }, 20);",
      "  }",
      "}",
      "",
    ].join("\n"));
  }, 120_000);

  afterEach(async () => {
    for (const child of children.splice(0)) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exited = new Promise((accept) => child.once("exit", accept));
      child.kill();
      await exited;
    }
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });

  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /** 每个用例一份自己的 APPDATA（数据目录在它下面的 ScreenMemoDesktop） */
  function freshAppData(): { appData: string; dataDir: string } {
    const appData = join(root, `appdata-${++dataCount}`);
    const directory = join(appData, "ScreenMemoDesktop");
    mkdirSync(directory, { recursive: true });
    return { appData, dataDir: directory };
  }

  async function startProcess(executable: string, dataDir: string | null, delay: number | "never" = "never"): Promise<number> {
    const child = spawn(executable, [fakeEngine, dataDir ?? "-", String(delay)], { stdio: "ignore", windowsHide: true });
    children.push(child);
    await new Promise<void>((accept, reject) => { child.once("spawn", accept); child.once("error", reject); });
    const pid = child.pid!;
    if (dataDir) {
      const pidPath = join(dataDir, "engine.pid");
      const deadline = Date.now() + 15_000;
      while (!(existsSync(pidPath) && readFileSync(pidPath, "utf8") === String(pid))) {
        if (Date.now() > deadline) throw new Error("假引擎没写出 engine.pid");
        await new Promise((accept) => setTimeout(accept, 20));
      }
    }
    return pid;
  }

  function runHarness(testCase: "stop" | "find" | "check", options: { appData: string; instDir?: string; powerShell: boolean }) {
    const target = options.instDir ?? instDir;
    // 只在自己的临时目录里动手
    expect(target.toLowerCase().startsWith(root.toLowerCase())).toBe(true);
    const resultPath = join(options.appData, "result.txt");
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^appdata$/i.test(name)));
    Object.assign(env, {
      APPDATA: options.appData,
      SCREENMEMO_TEST_INSTDIR: target,
      SCREENMEMO_TEST_CASE: testCase,
      SCREENMEMO_TEST_POWERSHELL: options.powerShell ? "on" : "off",
      SCREENMEMO_TEST_RESULT: resultPath,
    });
    const started = performance.now();
    const result = spawnSync(harnessExe, [], { env, timeout: 60_000, windowsHide: true });
    const elapsed = performance.now() - started;
    expect(result.error).toBeUndefined();
    // *i 写成 i 之类的签名错误会在这里以 0xC0000005 崩掉
    expect(result.status).toBe(0);
    expect(existsSync(resultPath), "小程序没走完（中途 Quit 了）").toBe(true);
    const [powerShell, value] = readFileSync(resultPath, "utf8").split(" ");
    return { elapsed, powerShell, value };
  }

  const stopRequest = (dataDir: string) => {
    const path = join(dataDir, "engine.stop");
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  };

  it("停引擎：写出内容是引擎 pid 的 engine.stop，一直等到引擎自己收尾退出", async () => {
    const { appData, dataDir: directory } = freshAppData();
    const pid = await startProcess(engineExe, directory, 1500);
    const { elapsed, value } = runHarness("stop", { appData, powerShell: false });
    expect(value).toBe("done");
    expect(stopRequest(directory)).toBe(String(pid));
    // 引擎看到停止请求后还要 1.5 s 才退出：小程序返回时它已经退出，说明真的在等（而不是等待立刻失败）
    expect(alive(pid)).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(1500);
    expect(elapsed).toBeLessThan(8000);
    expect(readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  }, 60_000);

  it("停引擎：$INSTDIR 大小写不同也认", async () => {
    const { appData, dataDir: directory } = freshAppData();
    const pid = await startProcess(engineExe, directory, 100);
    const { value } = runHarness("stop", { appData, instDir: instDir.toUpperCase(), powerShell: false });
    expect(value).toBe("done");
    expect(stopRequest(directory)).toBe(String(pid));
    expect(alive(pid)).toBe(false);
  }, 60_000);

  it("停引擎：只认 \"$INSTDIR\\\" 下的引擎，名字以它开头的兄弟目录（Programs\\appium）里的不算", async () => {
    const { appData, dataDir: directory } = freshAppData();
    const pid = await startProcess(siblingExe, directory, 100);
    const { value } = runHarness("stop", { appData, powerShell: false });
    expect(value).toBe("done");
    expect(stopRequest(directory)).toBeNull();
    expect(alive(pid)).toBe(true);
  }, 60_000);

  it("没有 PowerShell、只有引擎在跑（登录启动后的常态）：照样当作正在运行，先让引擎正常停下", async () => {
    const { appData, dataDir: directory } = freshAppData();
    const pid = await startProcess(engineExe, directory, 100);
    const { value } = runHarness("check", { appData, powerShell: false });
    expect(value).toBe("done");
    expect(stopRequest(directory)).toBe(String(pid));
    expect(alive(pid)).toBe(false);
  }, 60_000);

  it("没有 PowerShell、引擎 8 s 内没停下：直接结束它，不卡在「无法关闭」", async () => {
    const { appData, dataDir: directory } = freshAppData();
    const pid = await startProcess(engineExe, directory, "never");
    const { elapsed, value } = runHarness("check", { appData, powerShell: false });
    expect(value).toBe("done");
    expect(stopRequest(directory)).toBe(String(pid));
    expect(alive(pid)).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(8000);
  }, 60_000);

  it("PowerShell 那条：$INSTDIR 下只有一个进程（不是引擎，没有 engine.pid）也找得到", async (context) => {
    // 也顺带证明前缀带上 "\" 以后整条命令还是对的：命令写坏了 PowerShell 会以非 0 退出，这里就成了「没找到」
    const { appData } = freshAppData();
    await startProcess(engineExe, null);
    const { powerShell, value } = runHarness("find", { appData, powerShell: true });
    if (powerShell !== "0") context.skip();
    expect(value).toBe("0");
  }, 60_000);

  it("PowerShell 那条：名字以 $INSTDIR 开头的兄弟目录里的进程不算 ScreenMemo，也不会被结束", async (context) => {
    // 起两个：模板只数得出两个及以上的匹配，一个的话它本来也看不见，测不出前缀的问题
    const { appData } = freshAppData();
    const pids = [await startProcess(siblingExe, null), await startProcess(siblingExe, null)];
    const { powerShell, value } = runHarness("check", { appData, powerShell: true });
    if (powerShell !== "0") context.skip();
    expect(value).toBe("done");
    expect(pids.map(alive)).toEqual([true, true]);
  }, 60_000);
});

// 安装器 / 打包的契约测试：build/installer.nsh、macOS 的 LaunchAgent plist、electron-builder.json
// 和 TS 侧的约定（C4 的登录项名字、paths.ts 的数据目录）对得上；不真的打包，也绝不运行生成的安装器。
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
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

  it("复制件和 app-builder-lib 的 _CHECK_APP_RUNNING 逐行一致，只多一行停引擎", () => {
    // electron-builder 升级后模板一变这里就失败：照新模板重新复制，再把停引擎那一行插回原位
    const copy = macroBody(lines, "screenMemoCheckAppRunning");
    expect(copy.filter((line) => line !== stopEngine)).toEqual(macroBody(template, "_CHECK_APP_RUNNING"));
  });

  it("用户确认要关（或静默 / 更新）之后才停引擎：在 doStopProcess: 之后、第一次 KILL_PROCESS 之前", () => {
    const copy = macroBody(lines, "screenMemoCheckAppRunning");
    const at = copy.indexOf(stopEngine);
    expect(copy.filter((line) => line === stopEngine)).toHaveLength(1);
    expect(copy.slice(at - 2, at)).toEqual(["doStopProcess:", 'DetailPrint "$(appClosing)"']);
    expect(copy[at + 1]).toMatch(/^!insertmacro KILL_PROCESS /);
    // 「正在运行」提示和取消即退出的 Quit 都在它前面，取消安装时录制不受影响
    const prompt = copy.findIndex((line) => line.startsWith("MessageBox MB_OKCANCEL"));
    expect(prompt).toBeGreaterThanOrEqual(0);
    expect(prompt).toBeLessThan(at);
    expect(copy.slice(prompt + 1, prompt + 2)).toEqual(["Quit"]);
    // 别处不许再停引擎
    expect(lines.filter((line) => line === stopEngine)).toHaveLength(1);
  });

  it("按 engine.pid → engine.stop 的协议停引擎，最多等 8 s", () => {
    const body = macroBody(lines, "screenMemoStopEngine").join("\n");
    expect(body).toContain('ExpandEnvStrings $R0 "%APPDATA%"');
    expect(body).toContain('StrCpy $R0 "$R0\\ScreenMemoDesktop"');
    expect(body).toContain('FileOpen $R1 "$R0\\engine.pid" r');
    // 先写临时文件，再整体替换成 engine.stop（同 engine-control.ts 的 writeStopFile）
    expect(body).toContain('StrCpy $R4 "$R0\\engine.stop.$R1.tmp"');
    expect(body).toContain('StrCpy $R5 "$R0\\engine.stop"');
    expect(body).toMatch(/MoveFileExW\(w R4, w R5, i 1\)/);
    expect(body).toMatch(/WaitForSingleObject\(p R3, i 8000\)/);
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
// 安装器、卸载程序两种构建各一次。只编译，绝不运行生成的 exe。没有缓存（CI、非 Windows）就跳过。
const nsisCache = process.env.ELECTRON_BUILDER_CACHE
  ?? (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "electron-builder", "Cache") : "");
const nsisDir = join(nsisCache, "nsis", "nsis-3.0.4.1");
const nsisResources = join(nsisCache, "nsis", "nsis-resources-3.4.1");
const makensis = join(nsisDir, "Bin", "makensis.exe");
const canCompile = process.platform === "win32" && nsisCache !== "" && existsSync(makensis) && existsSync(nsisResources);

describe.runIf(canCompile)("makensis 编译", () => {
  const scratch: string[] = [];
  afterEach(() => { for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true }); });

  function harness(directory: string): string {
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
      `!define APP_EXECUTABLE_FILENAME "${builderConfig.productName}.exe"`,
      `!define PRODUCT_NAME "${builderConfig.productName}"`,
      '!define APP_GUID "screenmemo-installer-contract"',
      `Name "${builderConfig.productName}"`,
      `OutFile "${join(directory, "harness.exe")}"`,
      "RequestExecutionLevel user",
      'LangString appRunning 1033 "running"',
      'LangString appClosing 1033 "closing"',
      'LangString appCannotBeClosed 1033 "cannot be closed"',
      '!include "allowOnlyOneInstallerInstance.nsh"',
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
      "",
    ].join("\r\n");
  }

  for (const mode of ["installer", "uninstaller"] as const) {
    it(`${mode} 构建没有错误和警告`, () => {
      const directory = mkdtempSync(join(tmpdir(), "screenmemo-nsis-"));
      scratch.push(directory);
      const script = join(directory, "harness.nsi");
      writeFileSync(script, harness(directory));
      const args = ["-WX", "-V2", "-INPUTCHARSET", "UTF8", ...(mode === "uninstaller" ? ["-DBUILD_UNINSTALLER"] : []), script];
      const result = spawnSync(makensis, args, { env: { ...process.env, NSISDIR: nsisDir }, encoding: "utf8", windowsHide: true });
      expect(result.error).toBeUndefined();
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    }, 60_000);
  }
});

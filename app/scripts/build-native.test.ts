// Windows 原生助手（native/windows/ScreenMemoNative.cs）：用 build-native.mjs 真编译一份到临时目录（不碰 native/bin 里
// 可能正被后台录制使用的助手），核对版本资源里的产品名（通知区域设置和系统通知显示的就是它），再编一个引用这个 exe 的小程序，
// 调用 NotifyIconSettings 的纯函数：ExecutablePath 里 {KNOWNFOLDERID} 的展开、认出属于自己 exe 的条目。
// 不运行助手本身、不碰注册表。只在 Windows 上跑（要 .NET Framework 自带的 csc）。
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNative, windowsCompiler } from "./build-native.mjs";

/** FOLDERID_ProgramFilesX64：C:\Program Files */
const PROGRAM_FILES = "{6D809377-6AF0-444B-8957-A3773F02200E}";
/** FOLDERID_UserProgramFiles：%LOCALAPPDATA%\Programs（按用户安装的 NSIS 安装包装在这里） */
const USER_PROGRAMS = "{5CD7AEE2-2219-4A67-B85D-6C9CE15660CB}";
const UNKNOWN = "{00000000-0000-0000-0000-0000000000A1}";

// 测试程序：stdin 每行一条「操作\t参数…」，stdout 每行一个结果（null 写成 <null>）。
// folder 注册假的已知文件夹，expand / own 用这些假的解析；known / own-real 用真的 SHGetKnownFolderPath。
const HARNESS = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text;

internal static class Harness
{
    private static readonly Dictionary<Guid, string> Folders = new Dictionary<Guid, string>();

    private static string Fake(Guid id)
    {
        string path;
        return Folders.TryGetValue(id, out path) ? path : null;
    }

    private static string Text(string value) { return value ?? "<null>"; }
    private static string Flag(bool value) { return value ? "true" : "false"; }

    private static void Main()
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            var parts = line.Split('\t');
            var owns = new List<string>();
            for (var index = 2; index < parts.Length; index++) owns.Add(parts[index]);
            string result;
            switch (parts[0])
            {
                case "folder": Folders[new Guid(parts[1])] = parts[2]; result = "ok"; break;
                case "expand": result = Text(NotifyIconSettings.ExpandExecutablePath(parts[1], Fake)); break;
                case "same": result = Flag(NotifyIconSettings.SamePath(parts[1], parts[2])); break;
                case "own": result = Flag(NotifyIconSettings.IsOwnEntry(parts[1], owns, Fake)); break;
                case "known": result = Text(NotifyIconSettings.KnownFolderPath(new Guid(parts[1]))); break;
                case "own-real": result = Flag(NotifyIconSettings.IsOwnEntry(parts[1], owns, NotifyIconSettings.KnownFolderPath)); break;
                case "version":
                    var info = FileVersionInfo.GetVersionInfo(parts[1]);
                    result = info.FileDescription + "|" + info.ProductName + "|" + info.OriginalFilename;
                    break;
                default: result = "unknown operation"; break;
            }
            Console.Out.Write(result);
            Console.Out.Write('\n');
        }
    }
}
`;

describe.skipIf(process.platform !== "win32")("Windows 原生助手（编译产物）", () => {
  let dir = "";
  let helper = "";
  let harness = "";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sm-native-build-"));
    await buildNative({ force: true, outputDir: dir });
    helper = join(dir, "screenmemo-native.exe");
    const source = join(dir, "Harness.cs");
    harness = join(dir, "harness.exe");
    writeFileSync(source, HARNESS);
    const compiled = spawnSync(await windowsCompiler(), ["/nologo", "/target:exe", `/out:${harness}`, `/r:${helper}`, source], {
      encoding: "utf8",
    });
    expect(compiled.status, `${compiled.stdout}\n${compiled.stderr}`).toBe(0);
  }, 180_000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function run(lines: string[]): string[] {
    const result = spawnSync(harness, [], { input: `${lines.join("\n")}\n`, encoding: "utf8", timeout: 60_000 });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.split("\n").slice(0, lines.length);
  }

  it("版本资源里的文件说明和产品名是 ScreenMemo（不是 screenmemo-native.exe）；暂存目录不留下", () => {
    expect(run([`version\t${helper}`])).toEqual(["ScreenMemo|ScreenMemo|screenmemo-native.exe"]);
    expect(readdirSync(dir).filter((name) => name.startsWith("screenmemo-native"))).toEqual(["screenmemo-native.exe"]);
  });

  it("ExecutablePath 以 {KNOWNFOLDERID} 开头就展开成完整路径；普通路径原样；GUID 坏了或不认识就是 null", () => {
    const results = run([
      `folder\t${PROGRAM_FILES}\tC:\\Program Files`,
      `folder\t${USER_PROGRAMS}\tC:\\Users\\someone\\AppData\\Local\\Programs\\`,
      `expand\t${PROGRAM_FILES}\\ScreenMemo\\screenmemo-native.exe`,
      `expand\t${PROGRAM_FILES.toLowerCase()}\\ScreenMemo\\screenmemo-native.exe`,
      `expand\t${USER_PROGRAMS}\\ScreenMemoDesktop\\resources\\native\\screenmemo-native.exe`,
      `expand\t${PROGRAM_FILES}`,
      `expand\tD:\\Apps\\screenmemo-native.exe`,
      `expand\t${UNKNOWN}\\x.exe`,
      `expand\t{not-a-guid}\\x.exe`,
      `expand\t{6D809377-6AF0-444B-8957-A3773F02200E\\x.exe`,
      `expand\t`,
    ]);
    expect(results).toEqual([
      "ok",
      "ok",
      "C:\\Program Files\\ScreenMemo\\screenmemo-native.exe",
      "C:\\Program Files\\ScreenMemo\\screenmemo-native.exe",
      "C:\\Users\\someone\\AppData\\Local\\Programs\\ScreenMemoDesktop\\resources\\native\\screenmemo-native.exe",
      "C:\\Program Files",
      "D:\\Apps\\screenmemo-native.exe",
      "<null>",
      "<null>",
      "<null>",
      "<null>",
    ]);
  });

  it("路径比较：不分大小写，规范化 . / 和末尾分隔符；相对路径一律不算", () => {
    expect(
      run([
        "same\tC:\\Apps\\ScreenMemo\\screenmemo-native.exe\tc:\\apps\\screenmemo\\SCREENMEMO-NATIVE.EXE",
        "same\tC:\\Apps\\.\\ScreenMemo\\screenmemo-native.exe\tC:/Apps/ScreenMemo/screenmemo-native.exe",
        "same\tC:\\Apps\\x\\..\\screenmemo-native.exe\tC:\\Apps\\screenmemo-native.exe",
        "same\tC:\\Apps\\screenmemo-native.exe\tC:\\Apps\\other.exe",
        "same\tscreenmemo-native.exe\tC:\\Apps\\screenmemo-native.exe",
        "same\t\tC:\\Apps\\screenmemo-native.exe",
      ]),
    ).toEqual(["true", "true", "true", "false", "false", "false"]);
  });

  it("认出自己的条目：展开后和本进程 exe 的任一种路径相同才算；同目录的别的程序、不认识的 GUID 都不算", () => {
    const own = "C:\\PROGRAM FILES\\screenmemo\\Screenmemo-Native.exe";
    const results = run([
      `folder\t${PROGRAM_FILES}\tC:\\Program Files`,
      `own\t${PROGRAM_FILES}\\ScreenMemo\\screenmemo-native.exe\t${own}`,
      `own\t${PROGRAM_FILES}\\ScreenMemo\\screenmemo-native.exe\tD:\\elsewhere\\screenmemo-native.exe\t${own}`,
      `own\t${PROGRAM_FILES}\\ScreenMemo\\ScreenMemoDesktop.exe\t${own}`,
      `own\tD:\\dev\\app\\native\\bin\\screenmemo-native.exe\tD:\\Dev\\App\\native\\bin\\screenmemo-native.exe`,
      `own\t${UNKNOWN}\\ScreenMemo\\screenmemo-native.exe\t${own}`,
      `own\t\t${own}`,
      `own\t${PROGRAM_FILES}\\ScreenMemo\\screenmemo-native.exe`,
    ]);
    expect(results).toEqual(["ok", "true", "true", "false", "true", "false", "false", "false"]);
  });

  it("真实的 SHGetKnownFolderPath：UserProgramFiles 是 %LOCALAPPDATA%\\Programs，按用户安装的条目能认出来", () => {
    const localAppData = process.env.LOCALAPPDATA ?? "";
    const programFiles = process.env.ProgramW6432 ?? process.env.ProgramFiles ?? "";
    const installed = join(localAppData, "Programs", "ScreenMemoDesktop", "resources", "native", "screenmemo-native.exe");
    const [userPrograms, programs, unknown, match, mismatch] = run([
      `known\t${USER_PROGRAMS}`,
      `known\t${PROGRAM_FILES}`,
      `known\t${UNKNOWN}`,
      `own-real\t${USER_PROGRAMS}\\ScreenMemoDesktop\\resources\\native\\screenmemo-native.exe\t${installed}`,
      `own-real\t${PROGRAM_FILES}\\ScreenMemoDesktop\\resources\\native\\screenmemo-native.exe\t${installed}`,
    ]);
    expect(userPrograms.toLowerCase()).toBe(join(localAppData, "Programs").toLowerCase());
    expect(programs.toLowerCase()).toBe(programFiles.toLowerCase());
    expect(unknown).toBe("<null>");
    expect(match).toBe("true");
    expect(mismatch).toBe("false");
  });
});

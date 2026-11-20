// Windows 原生助手（native/windows/ScreenMemoNative.cs）：用 build-native.mjs 真编译一份到临时目录（不碰 native/bin 里
// 可能正被后台录制使用的助手），核对版本资源里的产品名（通知区域设置和系统通知显示的就是它），再编一个引用这个 exe 的小程序，
// 调用 NotifyIconSettings / TrayNotice 的纯函数：ExecutablePath 里 {KNOWNFOLDERID} 的展开、认出属于自己 exe 的条目、
// 什么时候写 IsPromoted、开机通知的重试节奏。另外核对它是 GUI 子系统，并真的跑一下助手，只发不碰系统的请求（不显示图标、
// 不截屏），看管道上的 UTF-8 收发。不碰注册表。只在 Windows 上跑（要 .NET Framework 自带的 csc）。
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

    // 注册表值：<null> 是没有这个值，s:xxx 是字符串，其余是 DWORD
    private static object Value(string text)
    {
        if (text == "<null>") return null;
        if (text.StartsWith("s:")) return text.Substring(2);
        return Int32.Parse(text);
    }

    private static List<string> From(string[] parts, int start)
    {
        var list = new List<string>();
        for (var index = start; index < parts.Length; index++) list.Add(parts[index]);
        return list;
    }

    private static void Main()
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            var parts = line.Split('\t');
            string result;
            switch (parts[0])
            {
                case "folder": Folders[new Guid(parts[1])] = parts[2]; result = "ok"; break;
                case "expand": result = Text(NotifyIconSettings.ExpandExecutablePath(parts[1], Fake)); break;
                case "same": result = Flag(NotifyIconSettings.SamePath(parts[1], parts[2])); break;
                case "own": result = Flag(NotifyIconSettings.IsOwnEntry(parts[1], From(parts, 2), Fake)); break;
                case "known": result = Text(NotifyIconSettings.KnownFolderPath(new Guid(parts[1]))); break;
                case "own-real": result = Flag(NotifyIconSettings.IsOwnEntry(parts[1], From(parts, 2), NotifyIconSettings.KnownFolderPath)); break;
                case "write": result = Flag(NotifyIconSettings.ShouldWritePromoted(Value(parts[1]))); break;
                case "decide": result = NotifyIconSettings.Decide(parts[1], Value(parts[2]), From(parts, 3), Fake).ToString(); break;
                case "notice":
                    result = TrayNotice.AfterAttempt(parts[1] == "shown", parts[2] == "ready", Int32.Parse(parts[3]), Int32.Parse(parts[4])).ToString();
                    break;
                case "constants": result = TrayNotice.GiveUpSeconds + "|" + TrayNotice.ReaddAfterFailures; break;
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

  it("IsPromoted 只在没有这个值时写：0（用户选了隐藏）、1（已显示）、别的类型都算有人决定过，不写", () => {
    expect(run(["write\t<null>", "write\t0", "write\t1", "write\t2", "write\ts:", "write\ts:1"])).toEqual([
      "true",
      "false",
      "false",
      "false",
      "false",
      "false",
    ]);
  });

  it("条目怎么处理：不是自己的一概不动；自己的没有 IsPromoted 才写，有值的保留但算处理过", () => {
    const own = "C:\\Program Files\\ScreenMemo\\screenmemo-native.exe";
    const entry = `${PROGRAM_FILES}\\ScreenMemo\\screenmemo-native.exe`;
    const results = run([
      `folder\t${PROGRAM_FILES}\tC:\\Program Files`,
      `decide\t${entry}\t<null>\t${own}`,
      `decide\t${entry}\t0\t${own}`,
      `decide\t${entry}\t1\t${own}`,
      // 别人的条目：不管有没有值都不动
      `decide\t${PROGRAM_FILES}\\Other\\other.exe\t<null>\t${own}`,
      `decide\t${PROGRAM_FILES}\\Other\\other.exe\t0\t${own}`,
      `decide\t\t<null>\t${own}`,
    ]);
    expect(results).toEqual(["ok", "Promote", "KeepExisting", "KeepExisting", "NotOwn", "NotOwn", "NotOwn"]);
  });

  it("开机通知的重试节奏：收下就结束；任务栏在却连续失败 3 次就重新添加图标；等满 120 s 放弃", () => {
    expect(run(["constants"])).toEqual(["120|3"]);
    expect(
      run([
        "notice\tshown\tready\t0\t0",
        "notice\tshown\tready\t5\t119",
        // 任务栏还没建好：等
        "notice\tno\tno\t0\t0",
        "notice\tno\tno\t0\t60",
        // 任务栏在了、图标还没进通知区域（等 TaskbarCreated 让 NotifyIcon 自己补上）
        "notice\tno\tready\t1\t10",
        "notice\tno\tready\t2\t11",
        // 连续 3 次还不在：自己重新添加；之后每 3 次再来一遍
        "notice\tno\tready\t3\t12",
        "notice\tno\tready\t4\t13",
        "notice\tno\tready\t6\t15",
        // 任务栏不在时不重新添加（加了也会失败）
        "notice\tno\tno\t3\t12",
        // 等满了：放弃（哪怕正好该重新添加）
        "notice\tno\tno\t0\t120",
        "notice\tno\tready\t3\t120",
      ]),
    ).toEqual(["Done", "Done", "Wait", "Wait", "Wait", "Wait", "Readd", "Wait", "Readd", "Wait", "GiveUp", "GiveUp"]);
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

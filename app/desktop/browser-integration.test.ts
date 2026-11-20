import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 「和设置页的命令约定」要真的写 config.json：用临时数据目录（不碰真实的 %APPDATA%）；browser-integration.ts 本身不引用这两个模块
const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("./shared/paths.js", () => ({ dataDir: () => tmp.dir }));
vi.mock("./shared/db.js", () => ({ openDatabase: () => ({ prepare: () => ({ get: () => ({ count: 0 }) }), close() {} }) }));

import {
  bundledLauncherScript,
  compareVersions,
  createBrowserIntegration,
  DEV_EXTENSION_ID,
  findOnPath,
  HOST_NAME,
  launcherScript,
  launcherTargets,
  MIN_EXTENSION_VERSION,
  parseBrowserList,
  parseHostStatus,
  parseRegExport,
  type BrowserIntegrationOptions,
  type FsLayer,
  type HostRuntime,
  type IntegrationStatus,
  type Registry,
} from "./browser-integration.js";
import { settingsCommands } from "./settings.js";

/* ---------------- 假的文件系统和注册表（不碰真实的磁盘和 HKCU） ---------------- */

class MemoryFs implements FsLayer {
  files = new Map<string, string>();
  dirs = new Set<string>();
  writes: string[] = [];
  constructor(private readonly path: typeof win32 | typeof posix) {}
  private key(value: string): string {
    const normal = this.path.normalize(value);
    return this.path === win32 ? normal.toLowerCase() : normal;
  }
  put(file: string, text: string): void {
    this.files.set(this.key(file), text);
  }
  get(file: string): string | undefined {
    return this.files.get(this.key(file));
  }
  mkdir(directory: string): void {
    this.dirs.add(this.key(directory));
  }
  exists(value: string): boolean {
    const key = this.key(value);
    if (this.files.has(key) || this.dirs.has(key)) return true;
    const prefix = key.endsWith(this.path.sep) ? key : key + this.path.sep;
    return [...this.files.keys(), ...this.dirs].some((entry) => entry.startsWith(prefix));
  }
  readText(file: string): string | null {
    return this.files.get(this.key(file)) ?? null;
  }
  writeText(file: string, text: string): void {
    this.writes.push(file);
    this.put(file, text);
  }
  remove(file: string): void {
    this.files.delete(this.key(file));
  }
  list(directory: string): string[] {
    const prefix = this.key(directory) + this.path.sep;
    const names: string[] = [];
    for (const [key] of this.files) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (!rest.includes(this.path.sep)) names.push(rest);
    }
    return names;
  }
}

class FakeRegistry implements Registry {
  values = new Map<string, string | null>();
  reads = 0;
  writes: string[] = [];
  failWrites = new Set<string>();
  async read(key: string) {
    this.reads += 1;
    return this.values.has(key) ? { exists: true as const, value: this.values.get(key)! } : { exists: false as const, detail: "ERROR: not found" };
  }
  async write(key: string, value: string) {
    if (this.failWrites.has(key)) return "ERROR: Access is denied.";
    this.writes.push(key);
    this.values.set(key, value);
    return null;
  }
  async remove(key: string) {
    if (!this.values.has(key)) return "ERROR: not found";
    this.values.delete(key);
    return null;
  }
}

const KEY = {
  chrome: `Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
  edge: `Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
  chromium: `Software\\Chromium\\NativeMessagingHosts\\${HOST_NAME}`,
  brave: `Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`,
};

const HOME = "C:\\Users\\Ana";
const DATA = `${HOME}\\AppData\\Roaming\\ScreenMemoDesktop`;
const MANIFEST = `${DATA}\\browser-host\\${HOST_NAME}.json`;
const RESOURCES = "C:\\Program Files\\ScreenMemoDesktop\\resources";
const ENGINE = `${RESOURCES}\\engine`;
const PACKAGED: HostRuntime = {
  kind: "packaged",
  bundledLauncher: `${ENGINE}\\screenmemo-browser-host.cmd`,
  nodePath: `${ENGINE}\\node.exe`,
  hostScript: `${ENGINE}\\desktop\\browser\\host.js`,
};
const DEV_NODE = "C:\\tools\\node\\node.exe";
const DEV_HOST = "D:\\src\\app\\dist-desktop\\browser\\host.js";
const DEV: HostRuntime = { kind: "dev", bundledLauncher: null, nodePath: DEV_NODE, hostScript: DEV_HOST };
const NOW = 1_800_000_000_000;

function packagedFs(): MemoryFs {
  const fs = new MemoryFs(win32);
  fs.put(PACKAGED.bundledLauncher!, bundledLauncherScript("win32"));
  fs.put(PACKAGED.nodePath!, "MZ");
  fs.put(PACKAGED.hostScript, "// host");
  return fs;
}

function devFs(): MemoryFs {
  const fs = new MemoryFs(win32);
  fs.put(DEV_NODE, "MZ");
  fs.put(DEV_HOST, "// host");
  return fs;
}

function setup(overrides: Partial<BrowserIntegrationOptions> & { fs?: MemoryFs; registry?: FakeRegistry } = {}) {
  const fs = overrides.fs ?? packagedFs();
  const registry = overrides.registry ?? new FakeRegistry();
  const clock = { now: NOW };
  const integration = createBrowserIntegration({
    platform: "win32",
    dataDir: () => DATA,
    homeDir: HOME,
    env: { LOCALAPPDATA: `${HOME}\\AppData\\Local`, ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" },
    customDataDir: () => false,
    runtime: PACKAGED,
    devMode: false,
    now: () => clock.now,
    pidAlive: () => true,
    ...overrides,
    fs,
    registry,
  });
  return { integration, fs, registry, clock };
}

const manifestOf = (fs: MemoryFs, file = MANIFEST) => JSON.parse(fs.get(file) ?? "null");

/* ---------------- 启动器 ---------------- */

describe("启动器", () => {
  it("随包的 Windows 启动器只用相对路径，并且关掉回显（回显会弄坏 Native Messaging 分帧）", () => {
    const text = bundledLauncherScript("win32");
    expect(text.split("\r\n")[0]).toBe("@echo off");
    expect(text).toContain("\"%~dp0node.exe\" \"%~dp0desktop\\browser\\host.js\" %*");
    expect(text).not.toMatch(/[A-Z]:\\/);
    expect(launcherTargets("win32", text, PACKAGED.bundledLauncher!)).toEqual({
      node: `${ENGINE}\\node.exe`,
      host: `${ENGINE}\\desktop\\browser\\host.js`,
    });
  });

  it("随包的 POSIX 启动器从自己的目录找 node", () => {
    const text = bundledLauncherScript("darwin");
    expect(text.startsWith("#!/bin/sh\n")).toBe(true);
    expect(launcherTargets("darwin", text, "/Applications/ScreenMemo.app/Contents/Resources/engine/screenmemo-browser-host.sh")).toEqual({
      node: "/Applications/ScreenMemo.app/Contents/Resources/engine/node",
      host: "/Applications/ScreenMemo.app/Contents/Resources/engine/desktop/browser/host.js",
    });
  });

  it("绝对路径启动器：非 ASCII 路径先切 UTF-8，% 转义，自定义数据目录写进环境变量，能原样认回来", () => {
    const target = { node: "C:\\Users\\张三\\node\\node.exe", host: "D:\\100%\\host.js", dataDir: "D:\\测试数据" };
    const text = launcherScript("win32", target);
    expect(text).toContain("chcp 65001 >nul");
    expect(text).toContain("set \"SCREENMEMO_DATA_DIR=D:\\测试数据\"");
    expect(text).toContain("\"D:\\100%%\\host.js\" %*");
    expect(launcherTargets("win32", text, "D:\\x\\l.cmd")).toEqual({ node: target.node, host: target.host });
    const ascii = launcherScript("win32", { node: DEV_NODE, host: DEV_HOST });
    expect(ascii).not.toContain("chcp");
    expect(ascii).not.toContain("SCREENMEMO_DATA_DIR");
  });

  it("POSIX 绝对路径启动器给路径加单引号，带单引号的路径也能认回来", () => {
    const target = { node: "/opt/it's/node", host: "/home/a b/host.js", dataDir: "/tmp/sm" };
    const text = launcherScript("linux", target);
    expect(text).toContain("export SCREENMEMO_DATA_DIR='/tmp/sm'");
    expect(launcherTargets("linux", text, "/x/l.sh")).toEqual({ node: target.node, host: target.host });
  });
});

describe("reg export 解析", () => {
  const utf16 = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);

  it("UTF-16 文件里的默认值（含中文用户名和转义的反斜杠）", () => {
    const file = [
      "Windows Registry Editor Version 5.00",
      "",
      `[HKEY_CURRENT_USER\\${KEY.chrome}]`,
      "@=\"C:\\\\Users\\\\张三\\\\AppData\\\\Roaming\\\\ScreenMemoDesktop\\\\browser-host\\\\com.screenmemo.browser.json\"",
      "",
    ].join("\r\n");
    expect(parseRegExport(utf16(file))).toBe("C:\\Users\\张三\\AppData\\Roaming\\ScreenMemoDesktop\\browser-host\\com.screenmemo.browser.json");
  });

  it("没有默认值、默认值不是 REG_SZ、只在子键里有默认值 → null", () => {
    expect(parseRegExport(utf16("Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\X]\r\n\"other\"=\"1\"\r\n"))).toBeNull();
    expect(parseRegExport(utf16("Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\X]\r\n@=hex(2):43,00\r\n"))).toBeNull();
    expect(parseRegExport(utf16("Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\X]\r\n\r\n[HKEY_CURRENT_USER\\X\\Y]\r\n@=\"z\"\r\n"))).toBeNull();
  });
});

/* ---------------- 注册 ---------------- */

describe("注册（Windows）", () => {
  it("发行版：清单指向随包的启动器，HKCU 四个浏览器都指向同一份清单，不在数据目录写启动器", async () => {
    const { integration, fs, registry } = setup();
    const status = await integration.register();
    expect(manifestOf(fs)).toEqual({
      name: HOST_NAME,
      description: "ScreenMemo browser companion host",
      path: PACKAGED.bundledLauncher,
      type: "stdio",
      allowed_origins: [`chrome-extension://${DEV_EXTENSION_ID}/`],
    });
    for (const key of Object.values(KEY)) expect(registry.values.get(key)).toBe(MANIFEST);
    expect(fs.exists(`${DATA}\\browser-host\\screenmemo-browser-host.cmd`)).toBe(false);
    for (const browser of status.browsers) {
      expect(browser).toMatchObject({ registered: true, ownRegistration: true, manifestOk: true, state: "not_set_up", diagnosis: "never_connected" });
      expect(browser.registration.via).toBe(browser.id);
    }
    expect(status.errors).toBeUndefined();
    expect(status.launcherPath).toBe(PACKAGED.bundledLauncher);
  });

  it("只注册指定的浏览器；写注册表失败的单独报出来", async () => {
    const registry = new FakeRegistry();
    registry.failWrites.add(KEY.brave);
    const { integration } = setup({ registry });
    const status = await integration.register(["chrome", "brave"]);
    expect([...registry.values.keys()]).toEqual([KEY.chrome]);
    expect(status.errors).toEqual([{ browser: "brave", error: "ERROR: Access is denied." }]);
    expect(status.browsers.find((b) => b.id === "brave")!.diagnosis).toBe("not_registered");
  });

  it("数据目录用 SCREENMEMO_DATA_DIR 改过：发行版也在数据目录写绝对路径的启动器，把数据目录传给宿主", async () => {
    const { integration, fs } = setup({ customDataDir: () => true });
    await integration.register(["edge"]);
    const launcher = `${DATA}\\browser-host\\screenmemo-browser-host.cmd`;
    expect(manifestOf(fs).path).toBe(launcher);
    expect(fs.get(launcher)).toContain(`set "SCREENMEMO_DATA_DIR=${DATA}"`);
    expect(fs.get(launcher)).toContain(`"${PACKAGED.nodePath}" "${PACKAGED.hostScript}" %*`);
  });

  it("随包的启动器缺失（旧安装包）：退回绝对路径的启动器", async () => {
    const fs = packagedFs();
    fs.remove(PACKAGED.bundledLauncher!);
    const { integration } = setup({ fs });
    await integration.register(["chrome"]);
    expect(manifestOf(fs).path).toBe(`${DATA}\\browser-host\\screenmemo-browser-host.cmd`);
  });

  it("开发版：绝对路径的 node + dist-desktop/browser/host.js；找不到 node 时报错，不写注册表", async () => {
    const { integration, fs } = setup({ fs: devFs(), runtime: DEV, devMode: true });
    await integration.register(["chrome"]);
    expect(fs.get(`${DATA}\\browser-host\\screenmemo-browser-host.cmd`)).toContain(`"${DEV_NODE}" "${DEV_HOST}" %*`);

    const missing = setup({ fs: devFs(), runtime: { ...DEV, nodePath: null }, devMode: true });
    await expect(missing.integration.register()).rejects.toThrow("Node.js");
    expect(missing.registry.values.size).toBe(0);
  });

  it("额外的扩展 id（商店版）进 allowed_origins，格式不对的忽略", async () => {
    const { integration, fs } = setup({ extraExtensionIds: ["a".repeat(32), "not-an-id"] });
    await integration.register(["chrome"]);
    expect(manifestOf(fs).allowed_origins).toEqual([`chrome-extension://${DEV_EXTENSION_ID}/`, `chrome-extension://${"a".repeat(32)}/`]);
  });

  it("parseBrowserList：去重，拒绝不认识的浏览器", () => {
    expect(parseBrowserList(undefined)).toBeUndefined();
    expect(parseBrowserList(["edge", "edge", "chrome"])).toEqual(["edge", "chrome"]);
    expect(() => parseBrowserList(["firefox"])).toThrow("firefox");
    expect(() => parseBrowserList("chrome")).toThrow();
  });
});

describe("Edge 的查找顺序与注销", () => {
  it("Edge 自己的键没有时退回 Chromium、Chrome 的键", async () => {
    const { integration } = setup();
    await integration.register(["chrome"]);
    const status = await integration.status();
    const edge = status.browsers.find((b) => b.id === "edge")!;
    expect(edge).toMatchObject({ registered: true, ownRegistration: false });
    expect(edge.registration.via).toBe("chrome");
    expect(status.browsers.find((b) => b.id === "brave")!.registered).toBe(false);
  });

  it("断开 Edge 后 Chrome 还注册着，Edge 照样能连；再断开 Chrome 才真正断开", async () => {
    const { integration, fs } = setup();
    await integration.register(["chrome", "edge"]);
    let status = await integration.unregister(["edge"]);
    expect(status.browsers.find((b) => b.id === "edge")!.registration.via).toBe("chrome");
    expect(fs.exists(MANIFEST)).toBe(true);
    status = await integration.unregister(["chrome"]);
    expect(status.browsers.find((b) => b.id === "edge")!.registered).toBe(false);
    // 一个注册都不剩：清单删掉
    expect(fs.exists(MANIFEST)).toBe(false);
  });

  it("unregisterKeys：断开每个浏览器要删的键，按查找顺序删到第一个别人的注册为止", async () => {
    const registry = new FakeRegistry();
    const { integration, clock } = setup({ registry });
    let status = await integration.register();
    const keysOf = (id: string) => status.browsers.find((b) => b.id === id)!.unregisterKeys;
    // 注册表结果缓存 30 秒：直接改假注册表后把时钟往后拨，让 status() 重读
    const reread = async () => {
      clock.now += 31_000;
      status = await integration.status();
    };
    // 一键连接后四个键都是本应用的：只删 Edge 自己的不够，它还会读 Chromium、Chrome 的
    expect(keysOf("edge")).toEqual(["edge", "chromium", "chrome"]);
    expect(keysOf("chrome")).toEqual(["chrome"]);
    expect(keysOf("brave")).toEqual(["brave"]);
    // Chromium 的键是别人的：Edge 删了自己的就读到别人的，连不上本应用，不用碰 Chrome
    registry.values.set(KEY.chromium, "D:\\other\\com.screenmemo.browser.json");
    await reread();
    expect(keysOf("edge")).toEqual(["edge"]);
    // 只靠 Chrome 的键连着（自己的键不在）
    registry.values.delete(KEY.chromium);
    registry.values.delete(KEY.edge);
    await reread();
    expect(keysOf("edge")).toEqual(["chrome"]);
    status = await integration.unregister();
    expect(status.browsers.every((b) => b.unregisterKeys.length === 0)).toBe(true);
  });

  it("带 fallback 断开 Edge：连同它会退回去读的 Chromium、Chrome 键一起删，Edge 真的断开（#7 #10）", async () => {
    const { integration, registry } = setup();
    await integration.register();
    const status = await integration.unregister(["edge"], { fallback: true });
    const edge = status.browsers.find((b) => b.id === "edge")!;
    expect(edge.registered).toBe(false);
    expect(registry.values.has(KEY.edge)).toBe(false);
    expect(registry.values.has(KEY.chromium)).toBe(false);
    expect(registry.values.has(KEY.chrome)).toBe(false);
    // 和 Edge 无关的 Brave 不动
    expect(registry.values.get(KEY.brave)).toBe(MANIFEST);
    expect(status.browsers.find((b) => b.id === "brave")!.registered).toBe(true);
  });

  it("设置页的 browser_unregister 命令把 fallback 传下去；不带时照旧只删自己的键", async () => {
    const plain = setup();
    await plain.integration.register();
    const context = { emit() {} };
    await plain.integration.commands.browser_unregister({ browsers: ["edge"] }, context);
    expect(plain.registry.values.has(KEY.chrome)).toBe(true);
    const withFallback = setup();
    await withFallback.integration.register();
    const status = await withFallback.integration.commands.browser_unregister({ browsers: ["edge"], fallback: true }, context) as IntegrationStatus;
    expect(status.browsers.find((b) => b.id === "edge")!.registered).toBe(false);
    expect(withFallback.registry.values.has(KEY.chrome)).toBe(false);
  });

  it("删注册表失败的浏览器放进 errors，界面据此报错（#9）", async () => {
    const registry = new FakeRegistry();
    const { integration } = setup({ registry });
    await integration.register(["chrome"]);
    registry.remove = async () => "ERROR: Access is denied.";
    const status = await integration.unregister(["chrome"]);
    expect(status.errors).toEqual([{ browser: "chrome", error: "ERROR: Access is denied." }]);
    expect(status.browsers.find((b) => b.id === "chrome")!.registered).toBe(true);
  });

  it("注销只删指向本应用清单的键；别的数据目录的注册和宿主状态文件留着", async () => {
    const registry = new FakeRegistry();
    registry.values.set(KEY.brave, "D:\\sm-test\\browser-host\\com.screenmemo.browser.json");
    const fs = packagedFs();
    const statusFile = `${DATA}\\browser-host\\abcdef12-0000-4000-8000-000000000000.status`;
    fs.put(statusFile, JSON.stringify({ connected: false, updatedAt: NOW }));
    const { integration } = setup({ registry, fs });
    await integration.register(["chrome", "edge"]);
    const status = await integration.unregister();
    expect(registry.values.has(KEY.chrome)).toBe(false);
    expect(registry.values.has(KEY.edge)).toBe(false);
    expect(registry.values.get(KEY.brave)).toBe("D:\\sm-test\\browser-host\\com.screenmemo.browser.json");
    expect(status.browsers.find((b) => b.id === "brave")!.diagnosis).toBe("foreign_registration");
    expect(fs.exists(MANIFEST)).toBe(false);
    expect(fs.exists(statusFile)).toBe(true);
  });
});

/* ---------------- 断开要立刻生效：断开标记（复审 settings#1） ---------------- */

describe("断开标记 browser-host/revoked.json", () => {
  const MARKER = `${DATA}\\browser-host\\revoked.json`;
  const marker = (fs: MemoryFs) => JSON.parse(fs.get(MARKER) ?? "null");
  const CHROME_HOST = "33333333-2222-4333-8444-555555555555";
  const liveHost = (over: Record<string, unknown> = {}) => ({
    pid: 77, connected: true, browser: "chrome", updatedAt: NOW - 2_000, revocable: true, ...over,
  });

  it("断开 Chrome：标记 Chrome 和借用它的 Opera 等；Edge 自己的键还在，不标记", async () => {
    const { integration, fs } = setup();
    await integration.register();
    await integration.unregister(["chrome"], { fallback: true });
    expect(marker(fs)).toMatchObject({ all: false, brands: ["chrome"], others: true, at: NOW });
    const status = await integration.status();
    expect(status.otherVia).toBe("chrome");
  });

  it("带 fallback 断开 Edge：Edge、Chromium、Chrome 和 Opera 等都标记，Brave 不动；在 Chrome 行重新连接后去掉 Chrome 和 Edge", async () => {
    const { integration, fs } = setup();
    await integration.register();
    await integration.unregister(["edge"], { fallback: true });
    expect(marker(fs)).toMatchObject({ all: false, brands: ["chrome", "edge", "chromium"], others: true });
    // Chrome 回来了：Edge 没有自己的键时读 Chrome 的，也回来了；Opera 也一样
    await integration.register(["chrome"]);
    expect(marker(fs)).toMatchObject({ all: false, brands: ["chromium"], others: false });
    await integration.register();
    expect(fs.exists(MARKER)).toBe(false);
  });

  it("registerAlso：只写回某个浏览器的键时会跟着连回来的浏览器，设置页在「立即连接」旁列出（Opera 行写回 Chrome 的键会连回 Edge）", async () => {
    const { integration } = setup();
    let status = await integration.register();
    const alsoOf = (id: string) => status.browsers.find((b) => b.id === id)!.registerAlso;
    // 都连着：写哪个键都不会多连上谁
    expect(status.browsers.every((b) => b.registerAlso.length === 0)).toBe(true);
    status = await integration.unregister(["edge"], { fallback: true });
    // Edge、Chromium、Chrome 的键都删了：写回 Chrome 的或 Chromium 的，Edge 都会读到；写回 Edge 自己的只连 Edge
    expect(alsoOf("chrome")).toEqual(["edge"]);
    expect(alsoOf("chromium")).toEqual(["edge"]);
    expect(alsoOf("edge")).toEqual([]);
    expect(alsoOf("brave")).toEqual([]);
    // 照着做一遍：只写回 Chrome 的键，Edge 确实跟着连回来（所以按钮前要说清楚）
    status = await integration.register(["chrome"]);
    expect(status.browsers.find((b) => b.id === "edge")!).toMatchObject({ registered: true, registration: { via: "chrome" } });
    // Edge 现在靠 Chrome 的键连着，再写 Chromium 的不会多连上谁
    expect(alsoOf("chromium")).toEqual([]);
    // 全部断开后同理（Windows 上 Edge 一定装着）
    status = await integration.unregister();
    expect(alsoOf("chrome")).toEqual(["edge"]);
    // Edge 自己的键是别人的：Edge 读到它就停，写回 Chrome 的键不会让 Edge 连上本应用
    const foreign = setup();
    foreign.registry.values.set(KEY.edge, "D:\\other\\com.screenmemo.browser.json");
    const st = await foreign.integration.status();
    expect(st.browsers.find((b) => b.id === "chrome")!.registerAlso).toEqual([]);
  });

  it("macOS / Linux 各浏览器读各自的目录：registerAlso 总是空的", async () => {
    const fs = new MemoryFs(posix);
    const integration = createBrowserIntegration({
      platform: "linux",
      dataDir: () => "/home/ana/.local/share/ScreenMemoDesktop",
      homeDir: "/home/ana",
      env: {},
      customDataDir: () => false,
      runtime: { kind: "dev", bundledLauncher: null, nodePath: null, hostScript: "/opt/host.js" },
      devMode: true,
      registry: new FakeRegistry(),
      fs,
      now: () => NOW,
    });
    expect((await integration.status()).browsers.every((b) => b.registerAlso.length === 0)).toBe(true);
  });

  it("全部断开：不管什么品牌都停；重新连接后标记删掉", async () => {
    const { integration, fs } = setup();
    await integration.register();
    await integration.unregister();
    expect(marker(fs)).toMatchObject({ all: true });
    expect(fs.exists(MANIFEST)).toBe(false);
    await integration.register(["edge"]);
    expect(marker(fs)).toMatchObject({ all: false, brands: ["chrome", "chromium", "brave"], others: true });
  });

  it("别的途径重新注册了（开发脚本、手动）：读状态时自己去掉标记里的品牌", async () => {
    const { integration, fs, registry, clock } = setup();
    await integration.register();
    await integration.unregister(["brave"], { fallback: true });
    expect(marker(fs)).toMatchObject({ brands: ["brave"], others: false });
    registry.values.set(KEY.brave, MANIFEST);
    clock.now += 31_000;
    await integration.status();
    expect(fs.exists(MARKER)).toBe(false);
  });

  it("断开时正好有一次轮询在等数据进程：它拿的是断开前的注册表，不能把刚写的标记删掉（复审 verify:X）", async () => {
    for (const cached of [true, false]) {
      let release!: () => void;
      const slowWorker = new Promise<void>((resolve) => {
        release = resolve;
      });
      let sourceQueries = 0;
      const { integration, fs, registry, clock } = setup({
        dataQuery: async (command) => {
          if (command !== "browser_sources") return null;
          sourceQueries += 1;
          // 第 1 次是 register 里的读状态；第 2 次是断开前进来的那次轮询：数据进程正忙，等断开做完才回来
          if (sourceQueries === 2) await slowWorker;
          return [];
        },
      });
      await integration.register();
      // 缓存的注册表（30 秒内），或者过期后重读：都在断开之前读到，四个键都还在
      if (!cached) clock.now += 31_000;
      const poll = integration.status();
      await integration.unregister(["chrome"], { fallback: true });
      expect(marker(fs), `cached=${cached}`).toMatchObject({ brands: ["chrome"], others: true });
      release();
      await poll;
      expect(marker(fs), `cached=${cached}`).toMatchObject({ brands: ["chrome"], others: true });
      // 断开之后读到的注册表照常收窄：别的途径把 Chrome 重新注册上了
      registry.values.set(KEY.chrome, MANIFEST);
      clock.now += 31_000;
      await integration.status();
      expect(fs.exists(MARKER), `cached=${cached}`).toBe(false);
    }
  });

  it("断开后等还连着的宿主确认（它们几秒内退出），返回的状态里不再是已连接", async () => {
    let sleeps = 0;
    const { integration, fs } = await registeredWith([], { [CHROME_HOST]: liveHost() }, {
      sleep: async () => {
        sleeps += 1;
        // 宿主读到标记：写断开 disconnect 收尾，状态文件标成断开
        if (sleeps === 2) fs.put(`${DATA}\\browser-host\\${CHROME_HOST}.status`, JSON.stringify(liveHost({ connected: false, revoked: true, updatedAt: NOW })));
      },
    });
    expect((await integration.status()).browsers[0].state).toBe("connected");
    const status = await integration.unregister(["chrome"], { fallback: true });
    expect(sleeps).toBe(2);
    const chrome = status.browsers.find((b) => b.id === "chrome")!;
    expect(chrome.state).toBe("not_set_up");
    expect(chrome.sources[0]).toMatchObject({ live: false, revoked: true });
  });

  it("不等没受影响的、旧版（不检查标记）的、已经退出的宿主；一直不确认的最多等约 6 秒", async () => {
    let sleeps = 0;
    const sleep = async () => {
      sleeps += 1;
    };
    const edgeHost = "44444444-2222-4333-8444-555555555555";
    const oldHost = "55555555-2222-4333-8444-555555555555";
    const goneHost = "66666666-2222-4333-8444-555555555555";
    const quiet = await registeredWith([], {
      [edgeHost]: liveHost({ browser: "edge" }),
      [oldHost]: liveHost({ revocable: undefined }),
      [goneHost]: liveHost({ pid: 4242 }),
    }, { sleep, pidAlive: (pid) => pid !== 4242 });
    await quiet.integration.unregister(["chrome"], { fallback: true });
    expect(sleeps).toBe(0);
    // 旧版宿主还在记录：界面据此说明「连接信息已移除，但这个浏览器还在记录」
    expect((await quiet.integration.status()).browsers.find((b) => b.id === "chrome")!).toMatchObject({ registered: false, state: "connected" });

    const stuck = await registeredWith([], { [CHROME_HOST]: liveHost() }, { sleep });
    await stuck.integration.unregister(["chrome"], { fallback: true });
    expect(sleeps).toBe(30);
  });

  it("macOS / Linux 不确定 Opera 等借用谁的注册：otherVia 为 null", async () => {
    const fs = new MemoryFs(posix);
    const integration = createBrowserIntegration({
      platform: "linux",
      dataDir: () => "/home/ana/.local/share/ScreenMemoDesktop",
      homeDir: "/home/ana",
      env: {},
      customDataDir: () => false,
      runtime: { kind: "dev", bundledLauncher: null, nodePath: null, hostScript: "/opt/host.js" },
      devMode: true,
      registry: new FakeRegistry(),
      fs,
      now: () => NOW,
    });
    expect((await integration.status()).otherVia).toBeNull();
  });
});

/* ---------------- 启动时的静默修复 ---------------- */

describe("启动时修复过期的注册", () => {
  it("没注册过：什么都不写", async () => {
    const { integration, fs, registry } = setup();
    expect(await integration.repair()).toEqual({ repaired: [] });
    expect(fs.writes).toEqual([]);
    expect(registry.writes).toEqual([]);
  });

  it("发行版换了安装位置：清单里的旧启动器路径不存在了 → 重写清单，不新增注册", async () => {
    const registry = new FakeRegistry();
    registry.values.set(KEY.chrome, MANIFEST);
    const fs = packagedFs();
    fs.put(MANIFEST, JSON.stringify({ name: HOST_NAME, type: "stdio", path: "D:\\Old\\resources\\engine\\screenmemo-browser-host.cmd", allowed_origins: [`chrome-extension://${DEV_EXTENSION_ID}/`] }));
    const { integration } = setup({ registry, fs });
    let status = await integration.status();
    expect(status.browsers[0]).toMatchObject({ registered: true, manifestOk: false, diagnosis: "broken" });
    expect(status.browsers[0].manifestProblems).toContain("launcher_missing");

    expect(await integration.repair()).toEqual({ repaired: ["chrome"] });
    expect(manifestOf(fs).path).toBe(PACKAGED.bundledLauncher);
    expect(registry.writes).toEqual([]);
    status = await integration.status();
    expect(status.browsers[0]).toMatchObject({ manifestOk: true, diagnosis: "never_connected" });
    // 已经是最新的：再跑一次不写
    const before = fs.writes.length;
    expect(await integration.repair()).toEqual({ repaired: [] });
    expect(fs.writes.length).toBe(before);
  });

  it("allowed_origins 缺了扩展 id → forbidden；修复后补上", async () => {
    const registry = new FakeRegistry();
    registry.values.set(KEY.edge, MANIFEST);
    const fs = packagedFs();
    fs.put(MANIFEST, JSON.stringify({ name: HOST_NAME, type: "stdio", path: PACKAGED.bundledLauncher, allowed_origins: [] }));
    const { integration } = setup({ registry, fs });
    const edge = (await integration.status()).browsers.find((b) => b.id === "edge")!;
    expect(edge.diagnosis).toBe("forbidden");
    await integration.repair();
    expect(manifestOf(fs).allowed_origins).toEqual([`chrome-extension://${DEV_EXTENSION_ID}/`]);
  });

  it("开发版：只修真正坏掉的（node 不在了），不覆盖开发者手动指定的启动器", async () => {
    const registry = new FakeRegistry();
    registry.values.set(KEY.chrome, MANIFEST);
    const fs = devFs();
    const launcher = `${DATA}\\browser-host\\screenmemo-browser-host.cmd`;
    const customNode = "E:\\node24\\node.exe";
    fs.put(customNode, "MZ");
    fs.put(launcher, launcherScript("win32", { node: customNode, host: DEV_HOST }));
    fs.put(MANIFEST, JSON.stringify({ name: HOST_NAME, type: "stdio", path: launcher, allowed_origins: [`chrome-extension://${DEV_EXTENSION_ID}/`] }));
    const { integration } = setup({ registry, fs, runtime: DEV, devMode: true });
    expect(await integration.repair()).toEqual({ repaired: [] });
    expect(fs.get(launcher)).toContain(customNode);

    fs.remove(customNode);
    const status = await integration.status();
    expect(status.browsers[0].manifestProblems).toContain("launcher_broken");
    expect(await integration.repair()).toEqual({ repaired: ["chrome"] });
    expect(fs.get(launcher)).toContain(DEV_NODE);
  });
});

/* ---------------- 连接状态 ---------------- */

const row = (over: Record<string, unknown>) => ({
  source: "11111111-2222-4333-8444-555555555555",
  browser: "chrome",
  browserVersion: "157",
  extensionVersion: "0.2.1",
  incognitoAllowed: false,
  lastReceivedAt: NOW - 2 * 60_000,
  lastKind: "checkpoint",
  rows: 42,
  ...over,
});

async function registeredWith(rows: unknown[] | Error, statusFiles: Record<string, unknown> = {}, extra: Partial<Omit<BrowserIntegrationOptions, "fs" | "registry">> = {}) {
  const fs = packagedFs();
  for (const [source, value] of Object.entries(statusFiles)) fs.put(`${DATA}\\browser-host\\${source}.status`, JSON.stringify(value));
  const queries: string[] = [];
  const result = setup({
    fs,
    dataQuery: async (command) => {
      queries.push(command);
      if (command === "browser_sources") {
        if (rows instanceof Error) throw rows;
        return rows;
      }
      if (command === "browser_events_stats") return { count: 30, earliest: NOW - 3600_000, latest: NOW - 60_000, byKind: { checkpoint: 20, window_focus: 10 } };
      throw new Error(`未知桌面命令：${command}`);
    },
    ...extra,
  });
  await result.integration.register();
  return { ...result, queries };
}

describe("连接状态", () => {
  it("最近一行 received_at 在 7 分钟内、不是 disconnect → 已连接", async () => {
    const { integration } = await registeredWith([row({})]);
    const chrome = (await integration.status()).browsers.find((b) => b.id === "chrome")!;
    expect(chrome.state).toBe("connected");
    expect(chrome.diagnosis).toBeNull();
    expect(chrome.sources).toHaveLength(1);
    expect(chrome.sources[0]).toMatchObject({ live: true, rows: 42, browserVersion: "157", outdated: false, hidden: false });
  });

  it("最后一行是 disconnect，或者 7 分钟没有动静 → 未连接（以前连过：went_quiet）", async () => {
    let status = await (await registeredWith([row({ lastKind: "disconnect" })])).integration.status();
    expect(status.browsers[0]).toMatchObject({ state: "disconnected", diagnosis: "went_quiet" });
    status = await (await registeredWith([row({ lastReceivedAt: NOW - 8 * 60_000 })])).integration.status();
    expect(status.browsers[0]).toMatchObject({ state: "disconnected", diagnosis: "went_quiet" });
  });

  it("暂停时宿主不写行、只更新状态文件 → 已暂停", async () => {
    const source = "11111111-2222-4333-8444-555555555555";
    const { integration } = await registeredWith(
      [row({ lastReceivedAt: NOW - 30 * 60_000 })],
      { [source]: { pid: 10, connected: true, browser: "chrome", paused: true, reason: "paused", updatedAt: NOW - 20_000 } },
    );
    const chrome = (await integration.status()).browsers[0];
    expect(chrome.state).toBe("paused");
    expect(chrome.sources[0]).toMatchObject({ live: true, paused: true, reason: "paused", pid: 10 });
  });

  it("宿主只写截图保护要用的行（guardOnly）：不算「已连接」，单独的 guard_only 状态，诊断里写明（复审 S1）", async () => {
    const source = "11111111-2222-4333-8444-555555555555";
    const file = { pid: 10, connected: true, browser: "chromium", paused: false, reason: null, guardOnly: true, updatedAt: NOW - 20_000 };
    // 有新的行（guard 行照样落库）、状态文件比它旧：guardOnly 照样算数（宿主每次开关都立刻重写状态文件）
    const { integration } = await registeredWith([row({ browser: "chromium", lastReceivedAt: NOW - 5_000 })], { [source]: file });
    const status = await integration.status();
    const chromium = status.browsers.find((b) => b.id === "chromium")!;
    expect(chromium).toMatchObject({ state: "guard_only", diagnosis: null });
    expect(chromium.sources[0]).toMatchObject({ live: true, paused: false, reason: null, guardOnly: true });
    expect(await integration.diagnostics()).toContain("guardOnly=true");
    // 状态文件没有这个字段（旧版宿主）→ false
    expect(parseHostStatus({ pid: 1, connected: true })!.guardOnly).toBe(false);
    expect(parseHostStatus({ pid: 1, connected: true, guardOnly: "yes" })!.guardOnly).toBe(false);
  });

  it("同一浏览器还有正常在记的来源 → 已连接；只写守卫行的来源暂停了 → 已暂停", async () => {
    const guarded = "11111111-2222-4333-8444-555555555555";
    const normal = "22222222-2222-4333-8444-555555555555";
    const both = await registeredWith([row({}), row({ source: normal })], {
      [guarded]: { pid: 10, connected: true, browser: "chrome", guardOnly: true, updatedAt: NOW - 1_000 },
    });
    expect((await both.integration.status()).browsers.find((b) => b.id === "chrome")!.state).toBe("connected");
    const paused = await registeredWith([row({ lastReceivedAt: NOW - 30 * 60_000 })], {
      [guarded]: { pid: 10, connected: true, browser: "chrome", paused: true, reason: "paused", guardOnly: false, updatedAt: NOW - 1_000 },
    });
    expect((await paused.integration.status()).browsers.find((b) => b.id === "chrome")!.state).toBe("paused");
  });

  it("状态文件比最近一行旧：它说的「已暂停」不算数", async () => {
    const source = "11111111-2222-4333-8444-555555555555";
    const { integration } = await registeredWith(
      [row({ lastReceivedAt: NOW - 5_000 })],
      { [source]: { pid: 10, connected: true, browser: "chrome", paused: true, updatedAt: NOW - 60_000 } },
    );
    expect((await integration.status()).browsers[0].state).toBe("connected");
  });

  it("宿主进程被强行结束（状态文件停在 connected、进程不在了）→ 不算在线", async () => {
    const source = "11111111-2222-4333-8444-555555555555";
    const { integration } = await registeredWith(
      [row({ lastReceivedAt: NOW - 60_000 })],
      { [source]: { pid: 4242, connected: true, browser: "chrome", updatedAt: NOW - 90_000 } },
      { pidAlive: (pid) => pid !== 4242 },
    );
    expect((await integration.status()).browsers[0].state).toBe("disconnected");
  });

  it("关闭接收时宿主只写状态文件：没有数据库行也能显示连接，并带上状态文件里的版本", async () => {
    const source = "99999999-2222-4333-8444-555555555555";
    const { integration } = await registeredWith([], {
      [source]: { pid: 7, connected: true, browser: "edge", browserVersion: "157", extensionVersion: "0.2.0", incognitoAllowed: true, paused: false, updatedAt: NOW - 5_000 },
    });
    const edge = (await integration.status()).browsers.find((b) => b.id === "edge")!;
    expect(edge.state).toBe("connected");
    expect(edge.sources[0]).toMatchObject({ extensionVersion: "0.2.0", incognitoAllowed: true, rows: 0, lastReceivedAt: null, hasStatusFile: true });
  });

  it("anon- 来源和没有品牌的来源不出现在界面数据里；Opera 之类放进 otherSources；扩展过旧标出来", async () => {
    const { integration } = await registeredWith([
      row({ source: "anon-3b1f0000-0000-4000-8000-000000000000" }),
      row({ source: "22222222-2222-4333-8444-555555555555", browser: null }),
      row({ source: "33333333-2222-4333-8444-555555555555", browser: "opera" }),
      row({ source: "44444444-2222-4333-8444-555555555555", browser: "brave", extensionVersion: "0.0.9" }),
    ]);
    const status = await integration.status();
    expect(status.browsers.find((b) => b.id === "chrome")!.sources).toEqual([]);
    expect(status.browsers.find((b) => b.id === "chrome")!.state).toBe("not_set_up");
    expect(status.otherSources.map((s) => s.browser)).toEqual(["opera"]);
    expect(status.browsers.find((b) => b.id === "brave")!.sources[0].outdated).toBe(true);
  });

  it("协议 v1 的 0.1.x 扩展算过旧（缺 incognitoAllowed、会漏记导航）；随应用发的扩展本身不会被标", async () => {
    const { integration } = await registeredWith([row({ extensionVersion: "0.1.0", incognitoAllowed: null })]);
    const source = (await integration.status()).browsers[0].sources[0];
    expect(source).toMatchObject({ live: true, outdated: true });
    expect((await integration.diagnostics())).toContain("extension=0.1.0 [outdated]");
    const manifest = JSON.parse(readFileSync(new URL("../browser-extension/manifest.json", import.meta.url), "utf8"));
    expect(compareVersions(manifest.version, MIN_EXTENSION_VERSION)).toBeGreaterThanOrEqual(0);
  });

  it("0.2.0 扩展也算过旧：它断线重连后整批补发、不截短超长网址，宿主会跳过整批（复审 host#2）", async () => {
    expect(MIN_EXTENSION_VERSION).toBe("0.2.1");
    const { integration } = await registeredWith([row({ extensionVersion: "0.2.0" })]);
    expect((await integration.status()).browsers[0].sources[0]).toMatchObject({ live: true, outdated: true });
  });

  it("跳过的消息不算宿主错误；旧版宿主记成错误的 message_too_large 也换算成跳过的消息（复审 host#2）", async () => {
    const legacy = "11111111-2222-4333-8444-555555555555";
    const current = "22222222-2222-4333-8444-555555555555";
    const { integration } = await registeredWith([row({}), row({ source: current, browser: "edge" })], {
      [legacy]: {
        pid: 5, connected: true, browser: "chrome", updatedAt: NOW - 1_000, errorCode: "message_too_large", errorAt: NOW - 60_000,
        error: "skipped a 6291456-byte message from the extension (limit 4194304 bytes)",
      },
      [current]: { pid: 6, connected: true, browser: "edge", updatedAt: NOW - 1_000, skippedMessages: 3, skippedAt: NOW - 30_000, revocable: true },
    });
    const status = await integration.status();
    const chrome = status.browsers.find((b) => b.id === "chrome")!;
    expect(chrome.sources[0]).toMatchObject({ error: null, errorCode: null, skippedMessages: 1, skippedAt: NOW - 60_000, revocable: false });
    expect(chrome.diagnosis).toBeNull();
    expect(status.browsers.find((b) => b.id === "edge")!.sources[0]).toMatchObject({ error: null, skippedMessages: 3, skippedAt: NOW - 30_000, revocable: true });
    const text = await integration.diagnostics();
    expect(text).toContain("skipped messages: 3");
    expect(text).not.toContain("6291456");
  });

  it("开发版给出扩展文件夹（设置页第 2 步显示、可复制）；发行版、没传或文件夹里没有 manifest.json 时为 null", async () => {
    const dir = "D:\\src\\app\\browser-extension";
    const withExtension = () => {
      const fs = devFs();
      fs.put(`${dir}\\manifest.json`, "{}");
      return fs;
    };
    const statusOf = (overrides: Parameters<typeof setup>[0]) => setup(overrides).integration.status();
    expect((await statusOf({ fs: withExtension(), runtime: DEV, devMode: true, extensionDir: dir })).extensionDir).toBe(dir);
    expect((await statusOf({ fs: devFs(), runtime: DEV, devMode: true, extensionDir: dir })).extensionDir).toBeNull();
    expect((await statusOf({ fs: withExtension(), runtime: DEV, devMode: true })).extensionDir).toBeNull();
    // 发行版（devMode=false）就算传了、文件夹也在，也不给
    expect((await statusOf({ fs: withExtension(), extensionDir: dir })).extensionDir).toBeNull();
  });

  it("宿主状态文件里有启动错误 → host_error", async () => {
    const source = "11111111-2222-4333-8444-555555555555";
    const { integration } = await registeredWith([], {
      [source]: { pid: 1, connected: false, browser: "chrome", error: "node:sqlite unavailable (Node 22)", updatedAt: NOW - 10_000 },
    });
    expect((await integration.status()).browsers[0]).toMatchObject({ state: "disconnected", diagnosis: "host_error" });
  });

  it("数据进程还没有 browser_sources（或数据库打不开）：照常返回，带上错误", async () => {
    const { integration } = await registeredWith(new Error("未知桌面命令：browser_sources"));
    const status = await integration.status();
    expect(status.sourcesError).toContain("browser_sources");
    expect(status.browsers[0].state).toBe("not_set_up");
  });

  it("旧版宿主的单个 browser-host.status 按里面的 source 认领", async () => {
    const source = "55555555-2222-4333-8444-555555555555";
    const { integration, fs } = await registeredWith([]);
    fs.put(`${DATA}\\browser-host.status`, JSON.stringify({ pid: 3, connected: true, source, browser: "chrome", updatedAt: NOW - 1_000 }));
    expect((await integration.status()).browsers[0].state).toBe("connected");
  });

  it("引擎守卫状态：没有文件 / 太久没更新 / 读库失败", async () => {
    const { integration, fs, clock } = await registeredWith([]);
    expect((await integration.status()).guard).toMatchObject({ present: false, stale: true, failed: false });
    fs.put(`${DATA}\\browser-guard.status`, JSON.stringify({ failed: true, error: "database is locked", lastEventAt: NOW - 1000, live: true, updatedAt: NOW - 10_000 }));
    expect((await integration.status()).guard).toEqual({ present: true, failed: true, error: "database is locked", lastEventAt: NOW - 1000, live: true, updatedAt: NOW - 10_000, stale: false });
    clock.now += 10 * 60_000;
    expect((await integration.status()).guard.stale).toBe(true);
  });

  it("注册表结果缓存 30 秒（设置页每 5 秒轮询），注册 / 注销后立即重读", async () => {
    const { integration, registry, clock } = await registeredWith([]);
    const reads = registry.reads;
    await integration.status();
    await integration.status();
    expect(registry.reads).toBe(reads);
    clock.now += 31_000;
    await integration.status();
    expect(registry.reads).toBe(reads + 4);
  });

  it("安装检测只看文件：User Data 目录或程序文件", async () => {
    const fs = packagedFs();
    fs.mkdir(`${HOME}\\AppData\\Local\\Microsoft\\Edge\\User Data`);
    fs.put("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "MZ");
    const { integration } = setup({ fs });
    const installed = Object.fromEntries((await integration.status()).browsers.map((b) => [b.id, b.installed]));
    expect(installed).toEqual({ chrome: true, edge: true, chromium: false, brave: false });
  });
});

/* ---------------- 诊断 ---------------- */

describe("诊断信息", () => {
  it("可复制的文字：版本、注册表值、清单路径、错误、按类型的计数；不含完整来源 id，用户目录换成 ~", async () => {
    const source = "11111111-2222-4333-8444-555555555555";
    const { integration, registry } = await registeredWith([row({})], {
      [source]: { pid: 5, connected: true, browser: "chrome", error: "last error text", updatedAt: NOW - 1_000 },
    }, { readSettings: () => ({ enabled: true, excludedDomains: ["bank.example"] }), appInfo: { version: "0.1.0", electron: "44", node: "24" } });
    registry.values.delete(KEY.brave);
    const text = await integration.diagnostics();
    expect(text).toContain("app: 0.1.0 (packaged), electron 44, node 24");
    expect(text).toContain("data dir: ~\\AppData\\Roaming\\ScreenMemoDesktop");
    expect(text).not.toContain(HOME);
    expect(text).toContain(`registry: HKCU\\${KEY.chrome} = ~\\AppData`);
    expect(text).toContain(`registry: HKCU\\${KEY.brave}: registry entry not visible`);
    expect(text).toContain("settings: enabled=true excludedDomains=1 rule(s)");
    expect(text).not.toContain("bank.example");
    expect(text).toContain("extension=0.2.1");
    expect(text).toContain("host error: last error text");
    expect(text).toContain("disconnected in settings: none");
    expect(text).toContain("events by kind: checkpoint=20 window_focus=10");
    expect(text).toContain("navigation events missing");
    expect(text).toContain("source #1 (11111111…)");
    expect(text).not.toContain(source);
    expect(text).toContain("MSIX");
  });

  it("隐藏的来源只出现在诊断里", async () => {
    const { integration } = await registeredWith([row({ source: "anon-3b1f0000-0000-4000-8000-000000000000", browser: null })]);
    const text = await integration.diagnostics();
    expect(text).toContain("[hidden sources: anon- or unknown browser]");
    expect(text).toContain("source #1 (anon-3b1…)");
  });
});

/* ---------------- macOS / Linux ---------------- */

describe("macOS / Linux：清单放进各浏览器的 NativeMessagingHosts 目录", () => {
  it("默认只注册装了的浏览器（不凭空造出配置目录），注销时删掉", async () => {
    const fs = new MemoryFs(posix);
    const home = "/home/ana";
    const data = "/home/ana/.local/share/ScreenMemoDesktop";
    fs.put("/opt/screenmemo/node", "ELF");
    fs.put("/opt/screenmemo/desktop/browser/host.js", "//");
    fs.put(`${home}/.config/google-chrome/Local State`, "{}");
    const integration = createBrowserIntegration({
      platform: "linux",
      dataDir: () => data,
      homeDir: home,
      env: {},
      customDataDir: () => false,
      runtime: { kind: "dev", bundledLauncher: null, nodePath: "/opt/screenmemo/node", hostScript: "/opt/screenmemo/desktop/browser/host.js" },
      devMode: true,
      registry: new FakeRegistry(),
      fs,
      now: () => NOW,
    });
    const status = await integration.register();
    const chromeManifest = `${home}/.config/google-chrome/NativeMessagingHosts/${HOST_NAME}.json`;
    expect(manifestOf(fs, chromeManifest).path).toBe(`${data}/browser-host/screenmemo-browser-host.sh`);
    expect(fs.exists(`${home}/.config/chromium`)).toBe(false);
    expect(status.browsers.find((b) => b.id === "chrome")).toMatchObject({ installed: true, registered: true, manifestOk: true });
    expect(status.browsers.find((b) => b.id === "chromium")!.registered).toBe(false);
    expect(fs.get(`${data}/browser-host/screenmemo-browser-host.sh`)).toContain("exec '/opt/screenmemo/node' '/opt/screenmemo/desktop/browser/host.js' \"$@\"");

    const after = await integration.unregister();
    expect(fs.exists(chromeManifest)).toBe(false);
    expect(after.browsers.every((b) => !b.registered)).toBe(true);
  });
});

/* ---------------- 和设置页的命令约定 ---------------- */

describe("和设置页的命令约定（app-main.ts 把设置命令和浏览器命令合在一张表里）", () => {
  beforeEach(() => {
    tmp.dir = mkdtempSync(join(tmpdir(), "sm-browser-contract-"));
  });
  afterEach(() => {
    rmSync(tmp.dir, { recursive: true, force: true });
  });
  const config = () => JSON.parse(readFileSync(join(tmp.dir, "config.json"), "utf8"));

  it("save_browser_settings 收到设置页的 {...patch, settings: patch}：只写已知键、不多出 settings 键，返回完整设置", () => {
    writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ capture_interval_ms: 3000 }));
    const patch = { recordDownloads: true, excludedDomains: ["https://www.Bank.example/login"] };
    const saved = settingsCommands.save_browser_settings({ ...patch, settings: patch });
    expect(saved).toEqual({
      enabled: true,
      skipIncognito: true,
      excludedDomains: ["bank.example"],
      recordSearch: true,
      recordDownloads: true,
      urlDetail: "full",
    });
    expect(config()).toEqual({ capture_interval_ms: 3000, browser_record_downloads: true, excluded_domains: ["bank.example"] });
    expect(config()).not.toHaveProperty("settings");
    // 单个开关也一样（设置页每次只发改动的那一项）
    expect(settingsCommands.save_browser_settings({ enabled: false, settings: { enabled: false } })).toMatchObject({ enabled: false, recordDownloads: true });
    expect(Object.keys(config()).sort()).toEqual(["browser_extension_enabled", "browser_record_downloads", "capture_interval_ms", "excluded_domains"]);
  });

  it("浏览器命令和设置命令不重名（app-main.ts 里后展开的会盖掉先展开的）", () => {
    const { integration } = setup();
    expect(Object.keys(integration.commands).filter((name) => Object.hasOwn(settingsCommands, name))).toEqual([]);
  });
});

/* ---------------- 其他 ---------------- */

describe("杂项", () => {
  it("DEV_EXTENSION_ID 和 browser-extension/manifest.json 的 key 一致", () => {
    const manifest = JSON.parse(readFileSync(new URL("../browser-extension/manifest.json", import.meta.url), "utf8"));
    const hex = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32);
    expect([...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("")).toBe(DEV_EXTENSION_ID);
  });

  it("findOnPath：Windows 只认 node.exe，跳过相对路径和带引号的条目", () => {
    const fs = new MemoryFs(win32);
    fs.put("C:\\nvm\\node.cmd", "");
    fs.put("C:\\Program Files\\nodejs\\node.exe", "MZ");
    const env = { PATH: "relative\\bin;C:\\nvm;\"C:\\Program Files\\nodejs\"" };
    expect(findOnPath("node", "win32", env, fs)).toBe("C:\\Program Files\\nodejs\\node.exe");
    expect(findOnPath("node", "win32", { PATH: "C:\\nvm" }, fs)).toBeNull();
  });

  it("版本比较按数字逐段", () => {
    expect(compareVersions("0.10.0", "0.9.9")).toBe(1);
    expect(compareVersions("0.1", "0.1.0")).toBe(0);
    expect(compareVersions("0.0.9", "0.1.0")).toBe(-1);
  });
});

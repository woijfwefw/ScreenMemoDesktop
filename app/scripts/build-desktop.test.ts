// 构建标识（dist-desktop/build-info.json）：只用临时目录里的假编译产物，不真的跑 tsc。
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUILD_INFO_FILE, engineBuildHash, engineBuildInputs, writeBuildInfo } from "./build-desktop.mjs";

let roots: string[] = [];

/** 在新的临时目录里按给定顺序写出文件，返回目录 */
function fakeDist(files: Record<string, string>, order = Object.keys(files)): string {
  const root = mkdtempSync(join(tmpdir(), "sm-build-info-"));
  roots.push(root);
  for (const name of order) {
    const path = join(root, ...name.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, files[name]);
  }
  return root;
}

const FILES: Record<string, string> = {
  "engine/main.js": "import '../shared/paths.js';\nconsole.log('engine');\n",
  "engine/ocr-child.js": "console.log('ocr');\n",
  "shared/paths.js": "export const dataDir = () => '/tmp';\n",
  "engine-spawn.js": "export {};\n",
  "preload.cjs": "module.exports = {};\n",
};

describe("构建标识", () => {
  beforeEach(() => { roots = []; });
  afterEach(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  it("同样的内容得到同样的哈希，和文件写出的先后无关", async () => {
    const a = fakeDist(FILES);
    const b = fakeDist(FILES, Object.keys(FILES).reverse());
    const hash = await engineBuildHash(a);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(await engineBuildHash(b)).toBe(hash);
  });

  it("改一个文件、加一个文件、改名，哈希都会变", async () => {
    const root = fakeDist(FILES);
    const original = await engineBuildHash(root);
    writeFileSync(join(root, "engine", "ocr-child.js"), "console.log('ocr v2');\n");
    const edited = await engineBuildHash(root);
    expect(edited).not.toBe(original);
    writeFileSync(join(root, "shared", "extra.js"), "export {};\n");
    const added = await engineBuildHash(root);
    expect(added).not.toBe(edited);
    renameSync(join(root, "shared", "extra.js"), join(root, "shared", "renamed.js"));
    expect(await engineBuildHash(root)).not.toBe(added);
  });

  it("source map、build-info.json 自己和别的非脚本文件不算", async () => {
    const root = fakeDist(FILES);
    const original = await engineBuildHash(root);
    writeFileSync(join(root, "engine", "main.js.map"), "{\"version\":3}");
    writeFileSync(join(root, "shared", "notes.txt"), "x");
    writeFileSync(join(root, BUILD_INFO_FILE), JSON.stringify({ engineBuild: "whatever" }));
    expect(await engineBuildHash(root)).toBe(original);
  });

  it("writeBuildInfo 写出 { engineBuild }，内容就是编译产物的哈希；重写不留临时文件", async () => {
    const root = fakeDist(FILES);
    const build = await writeBuildInfo(root);
    expect(build).toBe(await engineBuildHash(root));
    const info = JSON.parse(readFileSync(join(root, BUILD_INFO_FILE), "utf8")) as Record<string, unknown>;
    expect(info).toEqual({ engineBuild: build });
    // 再写一次（已经有 build-info.json）：哈希不受它影响，结果不变
    expect(await writeBuildInfo(root)).toBe(build);
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("构建标识：编译产物之外的输入（版本号、原生助手）", () => {
  beforeEach(() => { roots = []; });
  afterEach(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  /** Windows 助手（Rust crate）里决定产物的文件 */
  const WINDOWS_SOURCES = [
    "native/windows/.cargo/config.toml",
    "native/windows/Cargo.lock",
    "native/windows/Cargo.toml",
    "native/windows/build.rs",
    "native/windows/rust-toolchain.toml",
    "native/windows/screenmemo-native.manifest",
    "native/windows/screenmemo-native.rc",
    "native/windows/src/apps.rs",
    "native/windows/src/apps/dotnet.rs",
    "native/windows/src/main.rs",
  ];

  /**
   * 假的 app 目录：package.json、两个平台的原生助手源码、build-native.mjs、应用图标，外加 dist-desktop。
   * Windows 的 crate 里还放了不该算进来的东西：target/ 下的编译产物、tests/、README、rustfmt.toml
   */
  function fakeApp(version = "0.1.0") {
    const app = fakeDist({
      "package.json": JSON.stringify({ name: "screenmemo-desktop", version }),
      ...Object.fromEntries(WINDOWS_SOURCES.map((name) => [name, `// ${name}\n`])),
      "native/windows/target/release/screenmemo-native.exe": "MZ",
      "native/windows/target/release/.fingerprint/x": "1",
      "native/windows/tests/stdio.rs": "#[test] fn a() {}\n",
      "native/windows/README.md": "# helper\n",
      "native/windows/rustfmt.toml": "max_width = 140\n",
      "native/target/x86_64-pc-windows-msvc/release/screenmemo-native.exe": "MZ",
      "native/macos/ScreenMemoNative.swift": "struct A {}\n",
      "scripts/build-native.mjs": "export {};\n",
      "build/icon.ico": "ico",
      ...Object.fromEntries(Object.entries(FILES).map(([name, content]) => [`dist-desktop/${name}`, content])),
    });
    return { app, dist: join(app, "dist-desktop") };
  }

  const hashOf = async (app: string, dist: string, platform: string) =>
    engineBuildHash(dist, await engineBuildInputs(app, platform));

  it("按平台列出：版本号、build-native.mjs、本平台的原生助手源码（Windows 还有图标），键是排好序的相对路径", async () => {
    const { app } = fakeApp();
    const keys = async (platform: string) => (await engineBuildInputs(app, platform)).map((input: { key: string }) => input.key);
    expect(await keys("win32")).toEqual([
      "build/icon.ico", ...WINDOWS_SOURCES, "package.json#version", "scripts/build-native.mjs",
    ]);
    expect(await keys("darwin")).toEqual([
      "native/macos/ScreenMemoNative.swift", "package.json#version", "scripts/build-native.mjs",
    ]);
  });

  it("只改了版本号（发版）：哈希变", async () => {
    const { app, dist } = fakeApp("0.1.0");
    const before = await hashOf(app, dist, "win32");
    expect(await hashOf(app, dist, "win32")).toBe(before);
    writeFileSync(join(app, "package.json"), JSON.stringify({ name: "screenmemo-desktop", version: "0.1.1" }));
    expect(await hashOf(app, dist, "win32")).not.toBe(before);
  });

  it("只改了本平台的原生助手源码（JS 一个字没动）：哈希变；改的是别的平台的源码：不变", async () => {
    const { app, dist } = fakeApp();
    const windows = await hashOf(app, dist, "win32");
    const mac = await hashOf(app, dist, "darwin");
    writeFileSync(join(app, "native", "windows", "src", "apps", "dotnet.rs"), "// changed\n");
    const source = await hashOf(app, dist, "win32");
    expect(source).not.toBe(windows);
    expect(await hashOf(app, dist, "darwin")).toBe(mac);
    // 只升了依赖（Cargo.lock）、换了工具链或 crt 设置：也换引擎
    writeFileSync(join(app, "native", "windows", "Cargo.lock"), "# bumped\n");
    const lock = await hashOf(app, dist, "win32");
    expect(lock).not.toBe(source);
    writeFileSync(join(app, "native", "windows", ".cargo", "config.toml"), "# no crt-static\n");
    expect(await hashOf(app, dist, "win32")).not.toBe(lock);
    writeFileSync(join(app, "native", "macos", "ScreenMemoNative.swift"), "struct A { let b = 1 }\n");
    expect(await hashOf(app, dist, "darwin")).not.toBe(mac);
  });

  it("Windows：cargo 的编译产物（target/）、测试、README 变了：哈希不变（每编一次就换引擎会打断录制）", async () => {
    const { app, dist } = fakeApp();
    const before = await hashOf(app, dist, "win32");
    const crate = join(app, "native", "windows");
    writeFileSync(join(crate, "target", "release", "screenmemo-native.exe"), "MZ v2");
    mkdirSync(join(crate, "target", "debug"), { recursive: true });
    writeFileSync(join(crate, "target", "debug", "new.d"), "deps");
    writeFileSync(join(app, "native", "target", "x86_64-pc-windows-msvc", "release", "screenmemo-native.exe"), "MZ v2");
    writeFileSync(join(crate, "tests", "stdio.rs"), "#[test] fn b() {}\n");
    writeFileSync(join(crate, "README.md"), "# helper v2\n");
    writeFileSync(join(crate, "rustfmt.toml"), "max_width = 100\n");
    expect(await hashOf(app, dist, "win32")).toBe(before);
  });

  it("编译参数（build-native.mjs）或 Windows 图标变了：哈希变", async () => {
    const { app, dist } = fakeApp();
    const before = await hashOf(app, dist, "win32");
    writeFileSync(join(app, "scripts", "build-native.mjs"), "export const flags = ['/optimize+'];\n");
    const flags = await hashOf(app, dist, "win32");
    expect(flags).not.toBe(before);
    writeFileSync(join(app, "build", "icon.ico"), "ico v2");
    expect(await hashOf(app, dist, "win32")).not.toBe(flags);
  });

  it("列出的文件不存在（没有原生助手源码的检出）也照常算出哈希，和存在时不同", async () => {
    const { app, dist } = fakeApp();
    const before = await hashOf(app, dist, "win32");
    rmSync(join(app, "build", "icon.ico"));
    rmSync(join(app, "native"), { recursive: true });
    const after = await hashOf(app, dist, "win32");
    expect(after).toMatch(/^[0-9a-f]{16}$/);
    expect(after).not.toBe(before);
  });

  it("writeBuildInfo 带上这些输入：写出的就是带输入的哈希，和只看编译产物的不同", async () => {
    const { app, dist } = fakeApp();
    const inputs = await engineBuildInputs(app, "win32");
    const build = await writeBuildInfo(dist, inputs);
    expect(build).toBe(await engineBuildHash(dist, inputs));
    expect(build).not.toBe(await engineBuildHash(dist));
    expect(JSON.parse(readFileSync(join(dist, BUILD_INFO_FILE), "utf8"))).toEqual({ engineBuild: build });
  });
});

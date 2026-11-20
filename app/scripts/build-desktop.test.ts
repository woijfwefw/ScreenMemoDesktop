// 构建标识（dist-desktop/build-info.json）：只用临时目录里的假编译产物，不真的跑 tsc。
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUILD_INFO_FILE, engineBuildHash, writeBuildInfo } from "./build-desktop.mjs";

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

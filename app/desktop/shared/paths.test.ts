import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 统计 mkdirSync 的调用：其余照用真的 fs
const fsCalls = vi.hoisted(() => ({ mkdir: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    mkdirSync: (path: string, options?: unknown) => {
      fsCalls.mkdir.push(String(path));
      return actual.mkdirSync(path, options as never);
    },
  };
});

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir, inferResourcesDir, resourcesDir } from "./paths.js";

const root = mkdtempSync(join(tmpdir(), "sm-paths-test-"));
const savedDataDir = process.env.SCREENMEMO_DATA_DIR;
const savedResources = process.env.SCREENMEMO_RESOURCES;

afterAll(() => {
  if (savedDataDir === undefined) delete process.env.SCREENMEMO_DATA_DIR;
  else process.env.SCREENMEMO_DATA_DIR = savedDataDir;
  if (savedResources === undefined) delete process.env.SCREENMEMO_RESOURCES;
  else process.env.SCREENMEMO_RESOURCES = savedResources;
  rmSync(root, { recursive: true, force: true });
});

describe("dataDir", () => {
  beforeEach(() => {
    fsCalls.mkdir.length = 0;
  });

  it("同一个目录只 mkdir 一次", () => {
    const dir = join(root, "data-a", "nested");
    process.env.SCREENMEMO_DATA_DIR = dir;
    for (let i = 0; i < 1000; i += 1) expect(dataDir()).toBe(dir);
    expect(existsSync(dir)).toBe(true);
    expect(fsCalls.mkdir.filter((path) => path === dir)).toHaveLength(1);
  });

  it("SCREENMEMO_DATA_DIR 换了：新目录照样建出来，换回去再建一次", () => {
    const a = join(root, "data-b");
    const b = join(root, "data-c");
    process.env.SCREENMEMO_DATA_DIR = a;
    dataDir();
    dataDir();
    process.env.SCREENMEMO_DATA_DIR = b;
    expect(dataDir()).toBe(b);
    expect(existsSync(b)).toBe(true);
    dataDir();
    process.env.SCREENMEMO_DATA_DIR = a;
    expect(dataDir()).toBe(a);
    expect(fsCalls.mkdir).toEqual([a, b, a]);
  });
});

describe("resourcesDir", () => {
  afterEach(() => {
    delete process.env.SCREENMEMO_RESOURCES;
  });

  it("有 SCREENMEMO_RESOURCES 就用它", () => {
    process.env.SCREENMEMO_RESOURCES = join(root, "custom");
    expect(resourcesDir()).toBe(join(root, "custom"));
  });

  it("没有环境变量：开发环境推出 app 目录（app/native 在）", () => {
    delete process.env.SCREENMEMO_RESOURCES;
    // 这个测试文件就在 app/desktop/shared 下，和 dist-desktop/shared 一样往上两层
    expect(resolve(resourcesDir())).toBe(resolve(fileURLToPath(new URL("../..", import.meta.url))));
  });
});

describe("inferResourcesDir（目录夹具）", () => {
  const make = (...parts: string[]) => {
    const dir = join(root, ...parts);
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  it("打包布局：resources/engine/desktop/shared → 原生助手在 resources/native，回退到 resources", () => {
    const resources = make("packaged", "resources");
    const moduleDir = make("packaged", "resources", "engine", "desktop", "shared");
    make("packaged", "resources", "native");
    make("packaged", "resources", "engine", "node_modules");
    expect(inferResourcesDir(moduleDir)).toBe(resources);
  });

  it("开发布局：app/dist-desktop/shared，app/native 在就用 app", () => {
    const app = make("dev", "app");
    const moduleDir = make("dev", "app", "dist-desktop", "shared");
    make("dev", "app", "native", "bin");
    // 上一层也有 native 也不往上退：近的优先
    make("dev", "native");
    expect(inferResourcesDir(moduleDir)).toBe(app);
  });

  it("两处都没有 native：保持原来的推法（往上两层）", () => {
    const moduleDir = make("bare", "x", "engine", "desktop", "shared");
    expect(inferResourcesDir(moduleDir)).toBe(resolve(moduleDir, "../.."));
  });
});

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILD_INFO_FILE, buildInfoPath, clearEngineBuild, ENGINE_BUILD_FILE, readBuildInfo, readEngineBuild, writeEngineBuild,
} from "./build-stamp.js";

let dir = "";

describe("引擎构建标识文件", () => {
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sm-build-stamp-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("读 build-info.json：有 engineBuild 才算，没有文件、坏 JSON、空串都是 null", () => {
    const path = buildInfoPath(dir);
    expect(path).toBe(join(dir, BUILD_INFO_FILE));
    expect(readBuildInfo(path)).toBeNull();
    writeFileSync(path, "{");
    expect(readBuildInfo(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ engineBuild: "" }));
    expect(readBuildInfo(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ engineBuild: 42 }));
    expect(readBuildInfo(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ engineBuild: "0123abcd" }));
    expect(readBuildInfo(path)).toBe("0123abcd");
  });

  it("写 engine.build：带上 pid，读得回来，不留临时文件", () => {
    writeEngineBuild(dir, "abc", 1234);
    expect(readEngineBuild(dir)).toEqual({ build: "abc", pid: 1234 });
    expect(JSON.parse(readFileSync(join(dir, ENGINE_BUILD_FILE), "utf8"))).toEqual({ build: "abc", pid: 1234 });
    writeEngineBuild(dir, "def", 1234);
    expect(readEngineBuild(dir)).toEqual({ build: "def", pid: 1234 });
    expect(readdirSync(dir)).toEqual([ENGINE_BUILD_FILE]);
  });

  it("内容不对的 engine.build 当作没有", () => {
    expect(readEngineBuild(dir)).toBeNull();
    writeFileSync(join(dir, ENGINE_BUILD_FILE), "abc");
    expect(readEngineBuild(dir)).toBeNull();
    writeFileSync(join(dir, ENGINE_BUILD_FILE), JSON.stringify({ build: "abc" }));
    expect(readEngineBuild(dir)).toBeNull();
    writeFileSync(join(dir, ENGINE_BUILD_FILE), JSON.stringify({ build: "abc", pid: -1 }));
    expect(readEngineBuild(dir)).toBeNull();
  });

  it("退出时只删写着自己 pid 的那份；没有文件也不抛错", () => {
    writeEngineBuild(dir, "abc", 1234);
    clearEngineBuild(dir, 5678);
    expect(readEngineBuild(dir)).toEqual({ build: "abc", pid: 1234 });
    clearEngineBuild(dir, 1234);
    expect(existsSync(join(dir, ENGINE_BUILD_FILE))).toBe(false);
    expect(() => clearEngineBuild(dir, 1234)).not.toThrow();
  });
});

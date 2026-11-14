import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./shared/db.js", () => ({ openDatabase: () => ({ prepare: () => ({ get: () => ({ count: 0 }) }), close() {} }) }));
// 临时数据目录（不碰真实的 %APPDATA%）
const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("./shared/paths.js", () => ({ dataDir: () => tmp.dir }));

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineStopsOnQuit, settingsCommands } from "./settings.js";

const config = () => JSON.parse(readFileSync(join(tmp.dir, "config.json"), "utf8"));
const base = { captureIntervalMs: 5000, phashThreshold: 12, autoStart: true };

describe("关闭 ScreenMemo 时停止录制（stop_on_quit）", () => {
  beforeEach(() => { tmp.dir = mkdtempSync(join(tmpdir(), "sm-engine-")); });
  afterEach(() => { rmSync(tmp.dir, { recursive: true, force: true }); });

  it("没有配置文件时缺省开启", () => {
    expect(engineStopsOnQuit()).toBe(true);
    expect(settingsCommands.engine_settings({}).stopOnQuit).toBe(true);
  });

  it("非布尔的脏值按缺省处理", () => {
    writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ stop_on_quit: "no" }));
    expect(engineStopsOnQuit()).toBe(true);
  });

  it("保存后读回：关闭、再打开", () => {
    settingsCommands.save_engine_settings({ settings: { ...base, stopOnQuit: false } });
    expect(config().stop_on_quit).toBe(false);
    expect(engineStopsOnQuit()).toBe(false);
    expect(settingsCommands.engine_settings({})).toEqual({ ...base, stopOnQuit: false });
    settingsCommands.save_engine_settings({ settings: { ...base, stopOnQuit: true } });
    expect(config().stop_on_quit).toBe(true);
    expect(engineStopsOnQuit()).toBe(true);
  });

  it("旧界面传来的对象没有这个字段：保留已存的值，不删键", () => {
    settingsCommands.save_engine_settings({ settings: { ...base, stopOnQuit: false } });
    settingsCommands.save_engine_settings({ settings: { ...base, autoStart: false } });
    expect(config()).toMatchObject({ stop_on_quit: false, auto_start: false });
    expect(engineStopsOnQuit()).toBe(false);
  });

  it("保存不会动其他配置项", () => {
    writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ excluded_apps: ["a.exe"], ocr_model: "mobile" }));
    settingsCommands.save_engine_settings({ settings: { ...base, stopOnQuit: false } });
    expect(config()).toMatchObject({ excluded_apps: ["a.exe"], ocr_model: "mobile", stop_on_quit: false });
  });
});

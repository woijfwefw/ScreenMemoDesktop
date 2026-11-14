/**
 * engine.heartbeat：引擎每轮写纯数字时间，退出时删掉——浏览器扩展的宿主下一次检查（最多 5 秒）就暂停记录，
 * 不用等 max(30 秒, 3 × 采集间隔) 的心跳过期。用临时数据目录和内存库，不碰真实数据目录。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../shared/db.js";
import { HostSession, POLICY_POLL_MS } from "../browser/session.js";
import { clearHeartbeat, HEARTBEAT_FILE, writeHeartbeat } from "./heartbeat.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sm-heartbeat-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("engine.heartbeat", () => {
  it("每轮写纯数字时间（格式不变）；退出时删掉，没有文件也不报错", () => {
    writeHeartbeat(dir, 1_789_000_000_000);
    expect(readFileSync(join(dir, HEARTBEAT_FILE), "utf8")).toBe("1789000000000");
    clearHeartbeat(dir);
    expect(existsSync(join(dir, HEARTBEAT_FILE))).toBe(false);
    expect(() => clearHeartbeat(dir)).not.toThrow();
  });

  it("引擎停下（心跳被删）：宿主下一次检查就暂停浏览器记录，不用等 30 秒", () => {
    const db = openDatabase(":memory:");
    let clock = new Date(2026, 10, 14, 12, 0, 0).getTime();
    const sent: any[] = [];
    const host = new HostSession({ dataDir: dir, db, send: (m) => sent.push(m), now: () => clock, pid: 4242, env: {}, log: () => {} });
    writeHeartbeat(dir, clock);
    host.handle({ type: "hello", v: 2, source: "11111111-2222-3333-4444-555555555555", browser: "chrome" });
    expect(sent[0].policy).toMatchObject({ enabled: true });

    clearHeartbeat(dir);
    clock += POLICY_POLL_MS;
    host.tick();
    expect(sent.at(-1)).toMatchObject({ type: "policy", policy: { enabled: false, reason: "paused" } });
    const kinds = (db.prepare("SELECT kind FROM browser_events ORDER BY id").all() as { kind: string }[]).map((r) => r.kind);
    expect(kinds).toEqual(["hello", "disconnect"]);
    db.close();
  });
});

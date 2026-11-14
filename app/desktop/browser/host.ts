/**
 * ScreenMemo 浏览器扩展的 Native Messaging 宿主。
 *
 * 浏览器在扩展调用 runtime.connectNative("com.screenmemo.browser") 时按注册表（Windows：HKCU\Software\…\NativeMessagingHosts）
 * 找到宿主清单，用 `cmd /d /c <path>` 起这个进程；stdin / stdout 走 Native Messaging 分帧，端口断开（浏览器关闭、扩展停用）时
 * stdin 结束，写一行 disconnect 后退出。只写本机的 screenmemo.db，不开任何端口、不联网。
 *
 * stdout 只能写协议消息：所有日志改走 stderr（浏览器带 --enable-logging 时会记下）。
 */
import { randomUUID } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../shared/db.js";
import { dataDir } from "../shared/paths.js";
import { encodeMessage, MessageReader } from "./protocol.js";
import { blankRow, browserName, insertRows, readPolicy, rowsFor, sourceId, type HostPolicy, type SessionContext } from "./record.js";

const HOST_VERSION = 1;

for (const level of ["log", "info", "debug"] as const) {
  console[level] = (...args: unknown[]) => console.error(...args);
}

const directory = dataDir();
const configPath = join(directory, "config.json");
const statusPath = join(directory, "browser-host.status");
const origin = process.argv.slice(2).find((arg) => /^(chrome-extension|moz-extension):\/\//.test(arg)) ?? process.argv[3] ?? null;

let policyStamp = "";
let policy: HostPolicy = readPolicy({});
function currentPolicy(): HostPolicy {
  let stamp = "missing";
  try {
    const stat = statSync(configPath, { bigint: true });
    stamp = `${stat.mtimeNs}:${stat.size}`;
  } catch {
    // 没有配置文件：默认规则
  }
  if (stamp !== policyStamp) {
    try {
      const value = stamp === "missing" ? {} : JSON.parse(readFileSync(configPath, "utf8"));
      policy = readPolicy(value !== null && typeof value === "object" && !Array.isArray(value) ? value : {});
      policyStamp = stamp;
    } catch (error) {
      // 写到一半的配置：沿用上一份（下一条消息再读）
      console.error("读取 config.json 失败，沿用上一份规则", error);
    }
  }
  return policy;
}

function deviceId(): string | null {
  try {
    return readFileSync(join(directory, "device_id"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

const db = openDatabase(join(directory, "screenmemo.db"));
const ctx: SessionContext = { deviceId: deviceId(), source: "", sessionId: randomUUID(), browser: null };
let helloSeen = false;
let written = 0;
let lastEventAt: number | null = null;
let lastSentPolicy = "";
let statusWrittenAt = 0;

function send(message: unknown): void {
  process.stdout.write(encodeMessage(message));
}

function policyForExtension(p: HostPolicy) {
  // 不把排除清单发给扩展：扩展不需要知道，也就不会被别的页面读到
  return { enabled: p.enabled, skipIncognito: p.skipIncognito };
}

function maybeSendPolicy(p: HostPolicy): void {
  const text = JSON.stringify(policyForExtension(p));
  if (text === lastSentPolicy) return;
  lastSentPolicy = text;
  send({ type: "policy", policy: policyForExtension(p) });
}

function writeStatus(force = false, connected = true): void {
  const now = Date.now();
  if (!force && now - statusWrittenAt < 10_000) return;
  statusWrittenAt = now;
  try {
    writeFileSync(statusPath, JSON.stringify({
      pid: process.pid, connected, sessionId: ctx.sessionId, source: ctx.source, browser: ctx.browser, origin,
      updatedAt: now, lastEventAt, written,
    }));
  } catch (error) {
    console.error("写入 browser-host.status 失败", error);
  }
}

function handle(message: unknown): void {
  if (message === null || typeof message !== "object") return;
  const m = message as Record<string, any>;
  const now = Date.now();
  const p = currentPolicy();
  if (m.type === "hello") {
    if (helloSeen) return;
    helloSeen = true;
    ctx.source = sourceId(m.source) ?? `anon-${ctx.sessionId}`;
    ctx.browser = browserName(m.browser);
    insertRows(db, ctx, [{
      ...blankRow(now, "hello"),
      detail: {
        hostVersion: HOST_VERSION,
        protocol: typeof m.v === "number" ? m.v : null,
        origin,
        browserVersion: typeof m.browserVersion === "string" ? m.browserVersion.slice(0, 40) : null,
        extensionVersion: typeof m.extensionVersion === "string" ? m.extensionVersion.slice(0, 40) : null,
        platform: typeof m.platform === "string" ? m.platform.slice(0, 20) : null,
      },
    }], now);
    lastSentPolicy = JSON.stringify(policyForExtension(p));
    send({ type: "welcome", v: HOST_VERSION, sessionId: ctx.sessionId, policy: policyForExtension(p) });
    writeStatus(true);
    return;
  }
  if (m.type === "ping") {
    send({ type: "pong", ts: now });
    return;
  }
  if (!helloSeen) return;
  const events = m.type === "event" ? [m.event] : m.type === "batch" && Array.isArray(m.events) ? m.events.slice(0, 1000) : [];
  if (events.length === 0) return;
  maybeSendPolicy(p);
  if (!p.enabled) return;
  const rows = events.flatMap((event: unknown) => rowsFor(event, p, now));
  written += insertRows(db, ctx, rows, now);
  if (rows.length > 0) lastEventAt = now;
  writeStatus();
}

let closed = false;
function shutdown(code: number): void {
  if (closed) return;
  closed = true;
  try {
    if (helloSeen) insertRows(db, ctx, [blankRow(Date.now(), "disconnect")], Date.now());
  } catch (error) {
    console.error("写入 disconnect 失败", error);
  }
  writeStatus(true, false);
  try {
    db.close();
  } catch {
    // 已经关闭
  }
  process.exitCode = code;
}

const reader = new MessageReader();
process.stdin.on("data", (chunk: Buffer) => {
  let messages: unknown[];
  try {
    messages = reader.push(chunk);
  } catch (error) {
    console.error("Native Messaging 消息无法解析，断开", error);
    shutdown(1);
    process.stdin.destroy();
    return;
  }
  for (const message of messages) {
    try {
      handle(message);
    } catch (error) {
      console.error("处理扩展消息失败", error);
      try {
        send({ type: "error", message: error instanceof Error ? error.message : String(error) });
      } catch {
        // stdout 已断开
      }
    }
  }
});
process.stdin.on("end", () => shutdown(0));
process.stdin.on("error", (error) => {
  console.error("stdin 出错", error);
  shutdown(1);
});
process.stdout.on("error", () => shutdown(0));
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    shutdown(0);
    process.exit();
  });
}

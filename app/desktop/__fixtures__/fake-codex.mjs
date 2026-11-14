// 测试 / 本机演示用的假 Codex CLI：只回答 --version 和 app-server 的 initialize / model/list，
// 以及 thread/start / turn/start（回一句固定的 {"ok":true}，用来检查传了什么模型 / 档位）。不联网、不调用模型。
// 行为由环境变量控制：
//   FAKE_CODEX_FIXTURE  fixture JSON：{ version?, pages: { "": {data, nextCursor}, "<cursor>": {...} } }
//   FAKE_CODEX_MODE     ok（默认）| hang（model/list 不回）| error（model/list 回错误）| exit（initialize 后直接退出）
//   FAKE_PID_FILE       启动时把自己的 pid 写进去（测试检查子进程有没有被杀掉）
//   FAKE_LOG            每个收到的请求追加一行 JSON（测试检查调用次数 / 参数）
//   FAKE_CODEX_REJECT   turn/start 的 effort 等于它时，像真 Codex 一样回「不支持这个档位」的错误
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const fixture = process.env.FAKE_CODEX_FIXTURE ? JSON.parse(readFileSync(process.env.FAKE_CODEX_FIXTURE, "utf8")) : { pages: { "": { data: [], nextCursor: null } } };
const log = (entry) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(entry)}\n`);

if (argv[0] === "--version") {
  process.stdout.write(`${fixture.version ?? "codex-cli 0.0.0-fake"}\n`);
  process.exit(0);
}
if (argv[0] !== "app-server") {
  process.stderr.write(`fake codex: unsupported command ${argv.join(" ")}\n`);
  process.exit(2);
}
if (process.env.FAKE_PID_FILE) writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
log({ argv });
const mode = process.env.FAKE_CODEX_MODE || "ok";
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  log({ method: msg.method, id: msg.id, params: msg.params });
  if (msg.method === "initialize") {
    // 先来一条通知、一条服务端请求：客户端都应该忽略
    send({ method: "account/updated", params: {} });
    send({ method: "item/tool/requestUserInput", id: 99, params: {} });
    send({ id: msg.id, result: { codexHome: "fake", platformFamily: "windows", platformOs: "windows", userAgent: "fake-codex" } });
    if (mode === "exit") process.exit(3);
    return;
  }
  if (msg.method === "thread/start") return send({ id: msg.id, result: { thread: { id: "fake-thread" } } });
  if (msg.method === "turn/start") {
    if (process.env.FAKE_CODEX_REJECT && msg.params?.effort === process.env.FAKE_CODEX_REJECT) {
      return send({ id: msg.id, error: { code: -32000, message: `Unsupported value: '${msg.params.effort}' is not supported with this model for 'reasoning.effort'` } });
    }
    send({ id: msg.id, result: {} });
    send({ method: "item/agentMessage/delta", params: { delta: '{"ok":true}' } });
    send({ method: "item/completed", params: { item: { type: "agentMessage", text: '{"ok":true}' } } });
    return send({ method: "turn/completed", params: { turn: { status: "completed" } } });
  }
  if (msg.method === "model/list") {
    if (mode === "hang") return;
    if (mode === "error") return send({ id: msg.id, error: { code: -32000, message: "fake: not logged in" } });
    const page = fixture.pages[msg.params?.cursor ?? ""] ?? { data: [], nextCursor: null };
    return send({ id: msg.id, result: page });
  }
});
setInterval(() => {}, 1 << 30);

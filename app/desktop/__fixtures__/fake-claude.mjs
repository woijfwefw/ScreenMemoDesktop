// 测试 / 本机演示用的假 Claude Code CLI：只回答 --version / --help 和 stream-json 的 initialize 控制请求，
// 不联网、不调用模型。环境变量：
//   FAKE_CLAUDE_FIXTURE  fixture JSON：{ version?, help?, initialize: {...} }
//   FAKE_CLAUDE_MODE     ok（默认）| hang | error | badflag（不认识 --no-session-persistence，像旧版 CLI）
//   FAKE_PID_FILE / FAKE_LOG 同 fake-codex.mjs
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const fixture = process.env.FAKE_CLAUDE_FIXTURE ? JSON.parse(readFileSync(process.env.FAKE_CLAUDE_FIXTURE, "utf8")) : { initialize: { models: [] } };
const log = (entry) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(entry)}\n`);
const mode = process.env.FAKE_CLAUDE_MODE || "ok";

if (argv[0] === "--version") {
  process.stdout.write(`${fixture.version ?? "0.0.0 (Claude Code fake)"}\n`);
  process.exit(0);
}
if (argv[0] === "--help") {
  log({ argv });
  process.stdout.write(fixture.help ?? "Usage: claude [options]\n");
  process.exit(0);
}
if (process.env.FAKE_PID_FILE) writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
log({ argv });
if (mode === "badflag" && argv.includes("--no-session-persistence")) {
  process.stderr.write("error: unknown option '--no-session-persistence'\n");
  process.exit(1);
}
if (!argv.includes("-p") || !argv.includes("stream-json")) {
  process.stderr.write("fake claude: only -p --input-format stream-json is supported\n");
  process.exit(2);
}
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  log({ type: msg.type, request: msg.request });
  if (msg.type === "user") {
    // 列表请求从不发用户消息；收到就说明调用方错了
    process.stderr.write("fake claude: user message received\n");
    process.exit(4);
  }
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    if (mode === "hang") return;
    send({ type: "keep_alive" });
    if (mode === "error") return send({ type: "control_response", response: { subtype: "error", request_id: msg.request_id, error: "fake: not logged in" } });
    send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: fixture.initialize } });
  }
});
rl.on("close", () => process.exit(0));
setInterval(() => {}, 1 << 30);

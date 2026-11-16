// 测试 / 本机演示用的假 Claude Code CLI：回答 --version / --help、stream-json 的 initialize 控制请求，
// 以及 -p 运行（提示词从 stdin 进来，回一段固定的 stream-json）。不联网、不调用模型。环境变量：
//   FAKE_CLAUDE_FIXTURE  fixture JSON：{ version?, help?, initialize: {...} }
//   FAKE_CLAUDE_MODE     ok（默认）| hang | error | badflag（不认识 --no-session-persistence，像旧版 CLI）
//                        | crash（-p 运行读完提示词后在 stderr 说一句原因，不输出任何东西，以 7 退出）
//                        | midcrash（像真 CLI 一样先输出 system/init 行，对话再流出半句回答，然后在 stderr 说一句原因、
//                          不输出 result 行就以 7 退出）
//   FAKE_CLAUDE_STDERR   warn：启动时在 stderr 打一段多行警告（里面有 unrecognized 字样），然后照常工作
//   FAKE_PID_FILE / FAKE_LOG 同 fake-codex.mjs
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const fixture = process.env.FAKE_CLAUDE_FIXTURE ? JSON.parse(readFileSync(process.env.FAKE_CLAUDE_FIXTURE, "utf8")) : { initialize: { models: [] } };
const log = (entry) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(entry)}\n`);
const mode = process.env.FAKE_CLAUDE_MODE || "ok";
/** 写完 stderr 再退出（Windows 上管道是异步写，直接 exit 可能丢字） */
const die = (code, text) => process.stderr.write(text, () => process.exit(code));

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
if (process.env.FAKE_CLAUDE_STDERR === "warn") {
  const keys = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
  process.stderr.write(
    [
      "Warning: ignoring unrecognized settings in C:\\fake home\\.claude\\settings.json (check for typos or deprecated settings):",
      ...keys.map((key) => `  - "${key}" is not a recognized setting and was ignored`),
      "",
    ].join("\n"),
  );
}
if (mode === "badflag" && argv.includes("--no-session-persistence")) {
  process.stderr.write("error: unknown option '--no-session-persistence'\n");
  process.exit(1);
}
if (!argv.includes("-p") || !argv.includes("stream-json")) {
  process.stderr.write("fake claude: only -p with stream-json output is supported\n");
  process.exit(2);
}
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

if (!argv.includes("--input-format")) {
  // -p 运行（cli_run / cli_generate_json）：提示词是 stdin 的全部内容，读完回一段 stream-json 后自己退出
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", () => {});
  process.stdin.on("end", () => {
    if (mode === "crash") return die(7, "Error: fake claude crashed\n");
    if (mode === "midcrash") {
      const lines = [{ type: "system", subtype: "init", session_id: "fake" }];
      if (!argv.includes("--json-schema")) {
        lines.push({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "half an ans" } } });
      }
      // 先把 stdout 写完再死（Windows 上管道是异步写）
      return process.stdout.write(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), () => die(7, "Error: fake claude crashed mid-answer\n"));
    }
    if (argv.includes("--json-schema")) {
      send({ type: "result", subtype: "success", is_error: false, result: '{"ok":true}', structured_output: { ok: true } });
    } else {
      send({ type: "assistant", message: { content: [{ type: "text", text: "fake answer" }] } });
      send({ type: "result", subtype: "success", is_error: false, result: "fake answer" });
    }
  });
} else {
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
}

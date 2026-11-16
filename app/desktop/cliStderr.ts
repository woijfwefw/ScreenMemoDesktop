/**
 * CLI 的 stderr 不是错误通道：Codex 把运行日志写在这里（连「忽略了 N 个不认识的配置项」这种提示都是 ERROR 级），
 * Node 写的 CLI 也常在这里打 Warning。所以 stderr 有内容从来不算失败；只有进程真的提前退出时，才从里面挑原因：
 * 去掉警告 / 日志级提示 / 配置提示，取最后几条（真正的原因一般在最后），最多 300 字。
 */

const MAX_CHARS = 300;
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
/** Rust tracing 的日志行：2026-11-14T15:23:56.983587Z ERROR codex_app_server: … */
const LOG_LINE = /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+(.*)$/;
/** Codex 对 config.toml 里不认识 / 过时的键的提示：只是提示，Codex 照常运行 */
const CONFIG_NOTICE = /unrecognized configuration settings?|deprecated settings?/i;
/** 「Warning: …」「WARNING: …」「(node:123) [DEP0040] DeprecationWarning: …」以及 Node 跟在后面的那句说明 */
const WARNING_LINE = /^(?:\(node:\d+\)\s*)?(?:\[[\w-]+\]\s*)?(?:\w*warning|warn)\b/i;
const NODE_WARNING_HINT = /^\(Use `node --trace-/;
const RUST_BACKTRACE_HINT = /^note: run with `RUST_BACKTRACE=/;

/** 一条 = 一行不缩进的开头 + 后面缩进的续行（Codex 的配置提示就是这样一整块） */
function entries(stderr: string): string[][] {
  const out: string[][] = [];
  for (const raw of stderr.replace(ANSI, "").split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    if (/^\s/.test(line) && out.length) out[out.length - 1].push(line);
    else out.push([line.trimStart()]);
  }
  return out;
}

/** 这一条是不是值得当成失败原因的话；是就返回去掉时间戳和级别后的文字 */
function meaningful(entry: string[]): string | undefined {
  const [head, ...rest] = entry;
  const log = head.match(LOG_LINE);
  if (log) {
    if (log[1] !== "ERROR") return undefined;
    const text = [log[2], ...rest].join("\n");
    return CONFIG_NOTICE.test(text) ? undefined : text;
  }
  if (WARNING_LINE.test(head) || NODE_WARNING_HINT.test(head) || RUST_BACKTRACE_HINT.test(head)) return undefined;
  return entry.join("\n");
}

/** stderr 里真正的失败原因（可能为空）：警告、提示都去掉，取最后几条，不超过 300 字 */
export function stderrReason(stderr: string): string {
  const kept = entries(stderr).map(meaningful).filter((text): text is string => !!text);
  if (!kept.length) return "";
  const picked: string[] = [];
  let length = 0;
  for (let index = kept.length - 1; index >= 0; index -= 1) {
    const size = Array.from(kept[index]).length + (picked.length ? 1 : 0);
    if (length + size > MAX_CHARS) break;
    picked.unshift(kept[index]);
    length += size;
  }
  // 最后一条自己就超长：取它的开头（报错的要点一般在第一行）
  return picked.length ? picked.join("\n") : Array.from(kept[kept.length - 1]).slice(0, MAX_CHARS).join("");
}

/** 「Codex app-server 提前退出（退出码 1）：原因」；stderr 里没有原因时只报退出码 */
export function exitMessage(label: string, stderr: string, closed: { code: number | null; signal: NodeJS.Signals | string | null }): string {
  const reason = stderrReason(stderr);
  const head = `${label} 提前退出（退出码 ${closed.code ?? closed.signal ?? "?"}）`;
  return reason ? `${head}：${reason}` : head;
}

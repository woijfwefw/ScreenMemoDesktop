/**
 * CLI 的 stderr 不是错误通道：Codex 把运行日志写在这里（连「忽略了 N 个不认识的配置项」这种提示都是 ERROR 级），
 * Node 写的 CLI 也常在这里打 Warning。所以 stderr 有内容从来不算失败；只有进程真的提前退出时，才从里面挑原因：
 * 去掉警告 / 日志级提示 / 配置提示 / 运行时的噪声，取最后几条（真正的原因一般在最后），最多 300 字。
 *
 * Node 写的 CLI（npm 装的 Claude Code、Codex 的 codex.cmd 包装）崩溃时的格式：抛出位置（file:///…:行号）+ 源码行 + ^ →
 * 空行 →「Error: …」加缩进的调用栈（属性对象的「}」不缩进）→ 空行 →「Node.js v22.x」。真正的原因是「Error: …」那一行：
 * 抛出位置那一块、调用栈、单独的「}」、运行时版本行都不算原因；报错条目只取第一行。挑出来的几条里没有报错行、
 * 前面却有时（报错那条太长，凑不进最后几条），改从最后一条报错行开始取。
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
/** 运行时版本行：「Node.js v22.12.0」「Bun v1.1.0 (Windows x64)」 */
const RUNTIME_VERSION = /^(?:Node\.js|Bun|Deno)\s+v?\d+(?:\.\d+)*\b/;
/** 单独的收尾括号（Node 打印错误属性对象时最后那个「}」） */
const LONE_BRACKET = /^[}\])]+[,;]?$/;
/** Node 未捕获异常的抛出位置：file:///C:/x/cli.js:12、node:fs:573、C:\x\cli.js:12、/usr/lib/x/cli.js:12 */
const SOURCE_LOCATION = /^(?:file:\/\/\S*|node:[\w/:-]+|[A-Za-z]:[\\/].*|\/.*|\.{1,2}[\\/].*):\d+$/;
/** 只有 ^ 标记的一行（指着源码行里出错的位置） */
const CARET_LINE = /^\^+$/;
/** 调用栈的一帧 */
const STACK_FRAME = /^\s+at\s/;
/** 报错条目的开头：Error: … / TypeError: … / Error [ERR_X]: … / error: … / thread 'main' panicked at … */
const ERROR_HEAD = /^(?:Uncaught\s+)?(?:\w*Error|\w*Exception|error)(?:\s*\[[^\]]*\])?:|\bpanicked at\b/;

/**
 * 一条 = 一行不缩进的开头 + 后面缩进的续行（Codex 的配置提示就是这样一整块）。
 * Node 的抛出位置那一块（位置之后的源码行和 ^，到空行为止，最多两行）算同一条：源码行不一定缩进
 */
function entries(stderr: string): string[][] {
  const out: string[][] = [];
  let location = 0;
  for (const raw of stderr.replace(ANSI, "").split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      location = 0;
      continue;
    }
    if (out.length && (location > 0 || /^\s/.test(line))) {
      out[out.length - 1].push(line);
      if (location > 0) location -= 1;
    } else {
      const head = line.trimStart();
      out.push([head]);
      location = SOURCE_LOCATION.test(head) ? 2 : 0;
    }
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
  if (RUNTIME_VERSION.test(head) || LONE_BRACKET.test(head) || SOURCE_LOCATION.test(head) || CARET_LINE.test(head)) return undefined;
  // 报错条目只要第一行：后面缩进的是调用栈和错误对象的属性
  if (ERROR_HEAD.test(head)) return head;
  return [head, ...rest.filter((line) => !STACK_FRAME.test(line))].join("\n");
}

const chars = (text: string) => Array.from(text).length;
const clip = (text: string) => Array.from(text).slice(0, MAX_CHARS).join("");

/** stderr 里真正的失败原因（可能为空）：警告、提示、运行时噪声都去掉，取最后几条，不超过 300 字 */
export function stderrReason(stderr: string): string {
  const kept = entries(stderr).map(meaningful).filter((text): text is string => !!text);
  if (!kept.length) return "";
  let start = kept.length;
  let length = 0;
  while (start > 0) {
    const size = chars(kept[start - 1]) + (start < kept.length ? 1 : 0);
    if (length + size > MAX_CHARS) break;
    start -= 1;
    length += size;
  }
  // 最后几条里没有报错行、前面却有：从最后一条报错行开始取（报错的要点在它的第一行）
  let lastError = kept.length - 1;
  while (lastError >= 0 && !ERROR_HEAD.test(kept[lastError])) lastError -= 1;
  if (lastError >= 0 && lastError < start) return clip(kept.slice(lastError).join("\n"));
  // 最后一条自己就超长：取它的开头（报错的要点一般在第一行）
  return start < kept.length ? kept.slice(start).join("\n") : clip(kept[kept.length - 1]);
}

/** 「Codex app-server 提前退出（退出码 1）：原因」；stderr 里没有原因时只报退出码 */
export function exitMessage(label: string, stderr: string, closed: { code: number | null; signal: NodeJS.Signals | string | null }): string {
  const reason = stderrReason(stderr);
  const head = `${label} 提前退出（退出码 ${closed.code ?? closed.signal ?? "?"}）`;
  return reason ? `${head}：${reason}` : head;
}

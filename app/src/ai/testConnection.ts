/**
 * 测试连接：用当前填写的配置（不必先保存）发一次很短的真实请求。
 * CLI 只跑 --version，不会让它真的跑模型。结果不写 AI 用量日志。
 */
import { generateText } from "ai";
import { buildModel, type ProviderEntry } from "./provider";
import { apiBase, endpointHints } from "./endpoint";
import { presetOf } from "./presets";
import { describeSdkError, type ProviderError } from "./providerErrors";
import { verifyCliAgent } from "./cliModel";

export type TestResult =
  | { ok: true; ms: number; text: string; model: string; at: number }
  | { ok: false; error: ProviderError; model: string; at: number };

const TIMEOUT_MS = 20_000;

export async function testModel(entry: ProviderEntry, modelId: string, opts: { signal?: AbortSignal } = {}): Promise<TestResult> {
  const started = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  let canceled = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("测试连接超时", "TimeoutError"));
  }, TIMEOUT_MS);
  const onAbort = () => {
    canceled = true;
    controller.abort(opts.signal?.reason);
  };
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await generateText({
      model: buildModel(entry, modelId),
      prompt: "只回复 OK",
      maxOutputTokens: 16,
      maxRetries: 0,
      abortSignal: controller.signal,
    });
    return { ok: true, ms: Date.now() - started, text: (result.text ?? "").trim(), model: modelId, at: Date.now() };
  } catch (error) {
    const url = endpointHints(entry)?.chat.url.replace("{model}", modelId) ?? apiBase(entry);
    return {
      ok: false,
      model: modelId,
      at: Date.now(),
      error: describeSdkError(error, {
        model: modelId,
        url,
        ms: Date.now() - started,
        key: entry.apiKey.trim(),
        local: !!presetOf(entry.provider).local,
        timedOut,
        canceled,
      }),
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/** CLI：只检查可执行文件能不能跑 --version */
export async function checkCli(entry: ProviderEntry): Promise<{ ok: boolean; text: string; version?: string }> {
  const kind = presetOf(entry.provider).cliKind ?? (entry.provider === "claude-cli" ? "claude" : "codex");
  try {
    const info = await verifyCliAgent(kind, entry.baseUrl.trim());
    return { ok: true, text: `${info.name} ${info.version}`.trim(), version: info.version };
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    return { ok: false, text: raw.replace(/Error invoking remote method '[^']+':\s*(?:\w*Error:\s*)?/, "") };
  }
}

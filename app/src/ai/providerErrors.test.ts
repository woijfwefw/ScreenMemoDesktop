import { describe, expect, it } from "vitest";
import {
  describeHttpError,
  describeNetError,
  describeSdkError,
  errorTitle,
  errorTone,
  formatZh,
  healthLabel,
  kindForStatus,
  kindForThrown,
  maskSecrets,
  readUpstreamMessage,
} from "./providerErrors";

const ctx = { method: "GET", url: "http://127.0.0.1:18080/v1/models", ms: 420 };
const title = (e: Parameters<typeof errorTitle>[0]) => formatZh(errorTitle(e));

describe("状态码 → 种类与标题", () => {
  it.each([
    [401, "auth", "密钥无效或没有权限（HTTP 401）", "danger"],
    [403, "auth", "密钥无效或没有权限（HTTP 403）", "danger"],
    [402, "payment", "账户余额或额度不足（HTTP 402）", "danger"],
    [404, "noList", "这个地址没有模型列表接口（HTTP 404）", "warn"],
    [405, "noList", "这个地址没有模型列表接口（HTTP 405）", "warn"],
    [429, "rateLimit", "请求太频繁（HTTP 429），稍后再试", "warn"],
    [500, "server", "服务暂时不可用（HTTP 500）", "danger"],
    [503, "server", "服务暂时不可用（HTTP 503）", "danger"],
    [418, "http", "请求失败（HTTP 418）", "danger"],
  ] as const)("%i", (status, kind, text, tone) => {
    const e = describeHttpError(status, "", ctx);
    expect(e.kind).toBe(kind);
    expect(title(e)).toBe(text);
    expect(errorTone(e)).toBe(tone);
    expect(e.host).toBe("127.0.0.1:18080");
  });

  it("Gemini 的 400 API key not valid 算密钥无效", () => {
    const body = JSON.stringify({ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } });
    expect(kindForStatus(400, body)).toBe("auth");
    expect(kindForStatus(400, '{"error":{"message":"bad field"}}')).toBe("http");
    const e = describeHttpError(400, body, ctx);
    expect(title(e)).toBe("密钥无效或没有权限（HTTP 400）");
    expect(e.upstream).toBe("API key not valid. Please pass a valid API key.");
  });
});

describe("上游消息", () => {
  it("按固定路径读 JSON", () => {
    expect(readUpstreamMessage('{"error":{"message":"Incorrect API key provided: sk-te****"}}')).toBe("Incorrect API key provided: sk-te****");
    expect(readUpstreamMessage('{"error":"plain"}')).toBe("plain");
    expect(readUpstreamMessage('{"message":"m"}')).toBe("m");
    expect(readUpstreamMessage('{"detail":"Not Found"}')).toBe("Not Found");
    expect(readUpstreamMessage('{"detail":[{"msg":"field required"}]}')).toBe("field required");
    expect(readUpstreamMessage('{"errors":[{"message":"e0"}]}')).toBe("e0");
    expect(readUpstreamMessage("")).toBeUndefined();
  });
  it("HTML 去标签、压空白、截 200 字", () => {
    const html = "<html><head><title>500 Internal Server Error</title></head><body><center><h1>500 Internal Server Error</h1></center><hr><center>nginx</center></body></html>";
    expect(readUpstreamMessage(html)).toBe("500 Internal Server Error nginx");
    expect(readUpstreamMessage("x".repeat(500))!.length).toBe(200);
  });
  it("掩码：自己的密钥和常见前缀", () => {
    expect(maskSecrets("bad key sk-test-wrong here")).toBe("bad key sk-****rong here");
    expect(maskSecrets("token abcdefgh1234 leaked", "abcdefgh1234")).toBe("token ****1234 leaked");
    expect(maskSecrets("Incorrect API key provided: sk-te****")).toBe("Incorrect API key provided: sk-te****");
    const e = describeHttpError(401, '{"error":{"message":"key sk-test-wrong rejected"}}', { ...ctx, key: "sk-test-wrong" });
    expect(e.upstream).toBe("key ****rong rejected");
  });
});

describe("网络错误", () => {
  it("拆开 Electron IPC 包装，按 net::ERR 分类", () => {
    const ipc = new Error("Error invoking remote method 'screenmemo:http': TypeError: net::ERR_CONNECTION_REFUSED");
    expect(kindForThrown(ipc)).toBe("refused");
    expect(kindForThrown(new Error("Error invoking remote method 'screenmemo:http': Error: net::ERR_NAME_NOT_RESOLVED"))).toBe("dns");
    expect(kindForThrown(new Error("net::ERR_CERT_AUTHORITY_INVALID"))).toBe("tls");
    expect(kindForThrown(new Error("net::ERR_PROXY_CONNECTION_FAILED"))).toBe("proxy");
    expect(kindForThrown(new Error("boom"))).toBe("network");
    expect(kindForThrown(new Error("Error invoking remote method 'screenmemo:http': Error: 模型请求需要 HTTP 或 HTTPS 地址"))).toBe("invalidUrl");
  });
  it("本机服务连接被拒绝说「没有启动」，其余说连接被拒绝", () => {
    const ipc = new Error("Error invoking remote method 'screenmemo:http': TypeError: net::ERR_CONNECTION_REFUSED");
    const local = describeNetError(ipc, { ...ctx, url: "http://127.0.0.1:11434/v1/models", local: true });
    expect(title(local)).toBe("本机服务没有启动（127.0.0.1:11434）");
    expect(errorTone(local)).toBe("warn");
    expect(healthLabel(local)).toBe("未启动");
    const remote = describeNetError(ipc, { ...ctx, url: "https://api.example.com/v1/models" });
    expect(title(remote)).toBe("无法连接到 api.example.com：连接被拒绝");
    expect(errorTone(remote)).toBe("danger");
  });
  it("超时与取消", () => {
    expect(title(describeNetError(new Error("x"), { ...ctx, timedOut: true }))).toBe("连接超时（20 秒）");
    const c = describeNetError(new Error("x"), { ...ctx, canceled: true });
    expect(c.kind).toBe("canceled");
    expect(errorTone(c)).toBe("none");
  });
});

describe("测试连接的 SDK 错误", () => {
  const base = { url: "http://127.0.0.1:18080/v1/chat/completions", ms: 800 };
  it("404 区分模型不存在和接口不存在", () => {
    const missing = describeSdkError(
      { statusCode: 404, responseBody: '{"error":{"message":"The model `nope` does not exist","code":"model_not_found"}}', message: "Not Found" },
      { ...base, model: "nope" },
    );
    expect(title(missing)).toBe("这个服务没有名为 nope 的模型（HTTP 404）");
    const noRoute = describeSdkError({ statusCode: 404, responseBody: "<html>404 page not found</html>", message: "Not Found" }, { ...base, model: "m" });
    expect(title(noRoute)).toBe("对话接口不存在（HTTP 404）：检查 API 地址");
  });
  it("400 请求被拒绝 + 上游原文；401 复用密钥文案", () => {
    const bad = describeSdkError({ statusCode: 400, responseBody: '{"error":{"message":"image model"}}', message: "Bad Request" }, { ...base, model: "m" });
    expect(title(bad)).toBe("请求被拒绝（HTTP 400）");
    expect(bad.upstream).toBe("image model");
    const auth = describeSdkError({ statusCode: 401, responseBody: '{"error":{"message":"Incorrect API key provided: sk-te****"}}' }, { ...base, model: "m" });
    expect(title(auth)).toBe("密钥无效或没有权限（HTTP 401）");
  });
  it("没有状态码的网络错误", () => {
    const e = describeSdkError(new Error("Error invoking remote method 'screenmemo:http': TypeError: net::ERR_CONNECTION_REFUSED"), { ...base, model: "m" });
    expect(e.kind).toBe("refused");
    const t = describeSdkError(new Error("aborted"), { ...base, model: "m", timedOut: true });
    expect(t.kind).toBe("timeout");
  });
});

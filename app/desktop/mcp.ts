import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { basename, dirname, extname, join } from 'node:path';
import { dataDir } from './shared/paths.js';

const MCP_PROTOCOL_VERSION = '2025-06-18';
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const USER_AGENT = 'ScreenMemo MCP Client/0.1';

interface McpToolConfig {
  name: string;
  dynamicName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  enabled: boolean;
}

interface McpServerConfig {
  id: string;
  name: string;
  transport: string;
  url: string;
  headers: Record<string, string>;
  enabled: boolean;
  tools: McpToolConfig[];
  lastSyncedAt: number | null;
  lastError: string | null;
}

interface McpState {
  servers: McpServerConfig[];
}

function objectSchema(): Record<string, unknown> {
  return { type: 'object', properties: {}, required: [] };
}

function serverConfig(value: McpServerConfig): McpServerConfig {
  return {
    id: value.id ?? '',
    name: value.name,
    transport: value.transport ?? 'streamable_http',
    url: value.url,
    headers: value.headers ?? {},
    enabled: value.enabled ?? true,
    tools: (value.tools ?? []).map((tool) => ({
      name: tool.name,
      dynamicName: tool.dynamicName ?? '',
      description: tool.description ?? '',
      inputSchema: tool.inputSchema ?? objectSchema(),
      enabled: tool.enabled ?? false,
    })),
    lastSyncedAt: value.lastSyncedAt ?? null,
    lastError: value.lastError ?? null,
  };
}

function readState(): McpState {
  try {
    const state = JSON.parse(readFileSync(join(dataDir(), 'mcp.json'), 'utf8'));
    return { servers: (state.servers ?? []).map(serverConfig) };
  } catch {
    return { servers: [] };
  }
}

function writeState(state: McpState): void {
  const path = join(dataDir(), 'mcp.json');
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `${basename(path, extname(path))}.tmp`);
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
}

function validateServer(value: McpServerConfig): McpServerConfig {
  const server = serverConfig(value);
  server.name = server.name.trim();
  server.url = server.url.trim();
  if (!server.name) throw new Error('MCP 服务名称为空');
  let parsed: URL;
  try {
    parsed = new URL(server.url);
  } catch {
    throw new Error('MCP URL 无效');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error('MCP URL 必须使用 http 或 https');
  }
  if (!server.transport.trim()) server.transport = 'streamable_http';
  if (!['streamable_http', 'sse'].includes(server.transport)) {
    throw new Error('MCP transport 仅支持 streamable_http 或 sse');
  }
  for (const [name, header] of Object.entries(server.headers)) {
    try {
      validateHeaderName(name);
    } catch {
      throw new Error(`MCP Header 名称无效：${name}`);
    }
    try {
      validateHeaderValue(name, header);
    } catch {
      throw new Error(`MCP Header 值无效：${name}`);
    }
  }
  if (!server.id.trim()) server.id = `mcp_${slug(server.name)}_${Math.abs(Date.now())}`;
  return server;
}

function saveServer(value: McpServerConfig): McpServerConfig {
  const server = validateServer(value);
  const state = readState();
  const index = state.servers.findIndex((item) => item.id === server.id);
  if (index < 0) state.servers.push(server);
  else state.servers[index] = server;
  writeState(state);
  return server;
}

function deleteServer(id: string): void {
  const state = readState();
  state.servers = state.servers.filter((server) => server.id !== id.trim());
  writeState(state);
}

function setToolEnabled(dynamicName: string, enabled: boolean): void {
  const state = readState();
  for (const server of state.servers) {
    const tool = server.tools.find((item) => item.dynamicName === dynamicName.trim());
    if (tool) {
      tool.enabled = enabled;
      writeState(state);
      return;
    }
  }
  throw new Error('MCP 工具不存在');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function responseExcerpt(body: string): string {
  return Array.from(body).slice(0, 800).join('');
}

function isObject(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decodeJsonRpc(raw: string, expectedId?: number): any {
  const lines = raw.split(/\r?\n/);
  const candidates = lines.some((line) => line.trimStart().startsWith('data:'))
    ? lines.filter((line) => line.trimStart().startsWith('data:'))
      .map((line) => line.trimStart().slice(5).trim())
      .filter((line) => line && line !== '[DONE]')
    : [raw.trim()];
  let lastError = '';
  for (const candidate of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch (error) {
      lastError = errorMessage(error);
      continue;
    }
    if (expectedId !== undefined && isObject(parsed)
      && ('jsonrpc' in parsed || 'id' in parsed) && parsed.id !== expectedId) continue;
    if (isObject(parsed) && 'error' in parsed) throw new Error(`MCP JSON-RPC error: ${JSON.stringify(parsed.error)}`);
    if (isObject(parsed) && 'result' in parsed) return parsed.result;
    if (isObject(parsed)) return parsed;
  }
  throw new Error(`MCP 响应解析失败${lastError ? `：${lastError}` : ''}`);
}

let previousRequestId = 0;
function requestPayload(method: string, params: unknown, expectResponse: boolean): { id: number; payload: string } {
  const id = Math.max(Date.now() * 1000, previousRequestId + 1);
  previousRequestId = id;
  return {
    id,
    payload: JSON.stringify({ jsonrpc: '2.0', method, ...(expectResponse ? { id } : {}),
      ...(params !== undefined ? { params } : {}) }),
  };
}

function headersFor(server: McpServerConfig, defaults: Record<string, string>): Headers {
  const headers = new Headers({ 'user-agent': USER_AGENT, ...defaults });
  for (const [name, value] of Object.entries(server.headers)) headers.set(name, value);
  return headers;
}

async function readResponse(response: Response, message: string): Promise<string> {
  const body = await response.text();
  if (Buffer.byteLength(body, 'utf8') > MAX_RESPONSE_BYTES) throw new Error(message);
  return body;
}

async function postRpc(
  server: McpServerConfig,
  session: { id?: string },
  method: string,
  params: unknown,
  expectResponse: boolean,
): Promise<any> {
  const { id, payload } = requestPayload(method, params, expectResponse);
  const headers = headersFor(server, {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    'mcp-protocol-version': MCP_PROTOCOL_VERSION,
    ...(session.id ? { 'mcp-session-id': session.id } : {}),
  });
  let response: Response;
  try {
    response = await fetch(server.url, { method: 'POST', headers, body: payload });
  } catch (error) {
    throw new Error(`MCP 请求失败：${errorMessage(error)}`);
  }
  const nextSession = response.headers.get('mcp-session-id')?.trim();
  if (nextSession) session.id = nextSession;
  const body = await readResponse(response, 'MCP 响应超过 5 MB');
  if (!response.ok) throw new Error(`MCP HTTP ${response.status}: ${responseExcerpt(body)}`);
  if (!expectResponse || !body.trim()) return undefined;
  return decodeJsonRpc(body, id);
}

class LegacySseSession {
  endpoint: URL;
  private buffer = '';
  private readonly decoder = new TextDecoder();

  constructor(endpoint: URL, private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.endpoint = endpoint;
  }

  async nextEvent(): Promise<{ event: string; data: string }> {
    for (;;) {
      this.buffer = this.buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const end = this.buffer.indexOf('\n\n');
      if (end >= 0) {
        const block = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 2);
        let event = 'message';
        const data: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        }
        return { event, data: data.join('\n') };
      }
      const next = await this.reader.read();
      if (next.done) throw new Error('MCP SSE 连接已关闭');
      this.buffer += this.decoder.decode(next.value, { stream: true });
      if (Buffer.byteLength(this.buffer, 'utf8') > MAX_RESPONSE_BYTES) throw new Error('MCP SSE 缓冲超过 5 MB');
    }
  }

  async waitResult(expectedId: number): Promise<any> {
    for (;;) {
      const { event, data } = await this.nextEvent();
      if (event !== 'message' || !data.trim()) continue;
      try {
        return decodeJsonRpc(data, expectedId);
      } catch (error) {
        if (errorMessage(error).startsWith('MCP JSON-RPC error:')) throw error;
      }
    }
  }

  async close(): Promise<void> {
    await this.reader.cancel().catch(() => {});
  }
}

async function connectLegacySse(server: McpServerConfig): Promise<LegacySseSession> {
  let response: Response;
  try {
    response = await fetch(server.url, { headers: headersFor(server, { accept: 'text/event-stream' }) });
  } catch (error) {
    throw new Error(`MCP SSE 连接失败：${errorMessage(error)}`);
  }
  if (!response.ok) throw new Error(`MCP SSE HTTP ${response.status}: ${responseExcerpt(await response.text())}`);
  if (!response.body) throw new Error('MCP SSE 连接已关闭');
  const base = new URL(server.url);
  const session = new LegacySseSession(base, response.body.getReader());
  try {
    for (;;) {
      const { event, data } = await session.nextEvent();
      if (event !== 'endpoint' || !data.trim()) continue;
      let endpoint: URL;
      try {
        endpoint = new URL(data.trim(), base);
      } catch {
        throw new Error('MCP SSE endpoint 无效');
      }
      if (endpoint.origin !== base.origin) throw new Error('MCP SSE endpoint 必须与服务 URL 同源');
      session.endpoint = endpoint;
      return session;
    }
  } catch (error) {
    await session.close();
    throw error;
  }
}

async function legacyPostRpc(
  server: McpServerConfig,
  session: LegacySseSession,
  method: string,
  params: unknown,
  expectResponse: boolean,
): Promise<any> {
  const { id, payload } = requestPayload(method, params, expectResponse);
  let response: Response;
  try {
    response = await fetch(session.endpoint, {
      method: 'POST',
      headers: headersFor(server, { accept: 'application/json', 'content-type': 'application/json' }),
      body: payload,
    });
  } catch (error) {
    throw new Error(`MCP SSE POST 失败：${errorMessage(error)}`);
  }
  const body = await readResponse(response, 'MCP SSE POST 响应超过 5 MB');
  if (!response.ok) throw new Error(`MCP SSE POST ${response.status}: ${responseExcerpt(body)}`);
  if (!expectResponse) return undefined;
  if (body.trim()) {
    try {
      return decodeJsonRpc(body, id);
    } catch {
      // Legacy SSE responses normally arrive on the event stream.
    }
  }
  return session.waitResult(id);
}

async function invokeMcp(server: McpServerConfig, method: string, params: unknown): Promise<any> {
  const initialize = {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'ScreenMemo', version: '0.1.0' },
  };
  if (server.transport === 'sse') {
    const session = await connectLegacySse(server);
    try {
      await legacyPostRpc(server, session, 'initialize', initialize, true);
      await legacyPostRpc(server, session, 'notifications/initialized', undefined, false);
      return await legacyPostRpc(server, session, method, params, true);
    } finally {
      await session.close();
    }
  }
  const session: { id?: string } = {};
  await postRpc(server, session, 'initialize', initialize, true);
  await postRpc(server, session, 'notifications/initialized', undefined, false);
  return postRpc(server, session, method, params, true);
}

function normalizeSchema(value: unknown): Record<string, unknown> {
  const schema = isObject(value) ? { ...value } : objectSchema();
  schema.type = 'object';
  if (!isObject(schema.properties)) schema.properties = {};
  if (!Array.isArray(schema.required)) schema.required = [];
  return schema;
}

function toolsFromResult(server: McpServerConfig, result: any): McpToolConfig[] {
  const rows: any[] = Array.isArray(result?.tools) ? result.tools : Array.isArray(result) ? result : [];
  const old = new Map(server.tools.map((tool) => [tool.name, tool.enabled]));
  return rows.filter((row) => typeof row?.name === 'string' && row.name.trim())
    .map((row) => {
      const name = row.name.trim();
      return {
        name,
        dynamicName: `mcp__${slug(server.name)}__${slug(name)}`,
        description: typeof row.description === 'string' ? Array.from(row.description).slice(0, 1500).join('') : '',
        inputSchema: normalizeSchema(row.inputSchema),
        enabled: old.get(name) ?? false,
      };
    }).slice(0, 200);
}

async function syncServer(id: string, enableToolsAfterSync?: boolean | null): Promise<unknown> {
  const state = readState();
  const index = state.servers.findIndex((server) => server.id === id.trim());
  if (index < 0) throw new Error('MCP 服务不存在');
  const server = validateServer(state.servers[index]);
  let tools: McpToolConfig[];
  try {
    const result = await invokeMcp(server, 'tools/list', {});
    if (result === undefined) throw new Error('MCP tools/list 返回空响应');
    tools = toolsFromResult(server, result);
  } catch (error) {
    const message = errorMessage(error);
    state.servers[index].lastError = message;
    try { writeState(state); } catch { /* Return the synchronization result even if its error cannot be persisted. */ }
    return { ok: false, serverId: server.id, count: 0, tools: [], error: message };
  }
  if (enableToolsAfterSync) for (const tool of tools) tool.enabled = true;
  state.servers[index].tools = tools;
  state.servers[index].lastSyncedAt = Date.now();
  state.servers[index].lastError = null;
  writeState(state);
  return { ok: true, serverId: server.id, count: tools.length, tools, error: null };
}

async function callTool(dynamicName: string, argumentsValue: unknown): Promise<unknown> {
  const state = readState();
  for (const server of state.servers) {
    if (!server.enabled) continue;
    const tool = server.tools.find((item) => item.enabled && item.dynamicName === dynamicName.trim());
    if (!tool) continue;
    const result = await invokeMcp(server, 'tools/call', { name: tool.name, arguments: argumentsValue });
    if (result === undefined) throw new Error('MCP tools/call 返回空响应');
    return { tool: dynamicName, ok: true, server_id: server.id, server_name: server.name, mcp_tool: tool.name, result };
  }
  throw new Error('MCP 工具不存在或未启用');
}

export const mcpCommands: Record<string, (args: any) => any> = {
  list_mcp_client_servers: () => readState().servers,
  save_mcp_client_server: ({ server }) => saveServer(server),
  delete_mcp_client_server: ({ id }) => deleteServer(id),
  set_mcp_client_tool_enabled: ({ dynamicName, enabled }) => setToolEnabled(dynamicName, enabled),
  sync_mcp_client_server: ({ id, enableToolsAfterSync }) => syncServer(id, enableToolsAfterSync),
  call_mcp_client_tool: ({ dynamicName, arguments: argumentsValue }) => callTool(dynamicName, argumentsValue),
};

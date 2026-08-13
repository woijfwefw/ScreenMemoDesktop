import { invoke } from "@tauri-apps/api/core";

export type AiSkillMetadata = {
  name: string;
  description: string;
  enabled: boolean;
  files: string[];
  updatedAt: number;
};

export type AiSkillContent = {
  name: string;
  description: string;
  path: string;
  content: string;
  files: string[];
};

export type McpToolConfig = {
  name: string;
  dynamicName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  enabled: boolean;
};

export type McpServerConfig = {
  id: string;
  name: string;
  transport: "streamable_http" | "sse";
  url: string;
  headers: Record<string, string>;
  enabled: boolean;
  tools: McpToolConfig[];
  lastSyncedAt?: number | null;
  lastError?: string | null;
};

export type AiIntegrations = {
  skills: AiSkillMetadata[];
  mcpServers: McpServerConfig[];
};

export async function loadAiIntegrations(): Promise<AiIntegrations> {
  const [skills, mcpServers] = await Promise.all([
    invoke<AiSkillMetadata[]>("list_ai_skills").catch(() => []),
    invoke<McpServerConfig[]>("list_mcp_client_servers").catch(() => []),
  ]);
  return { skills, mcpServers };
}

export const enabledMcpTools = (servers: McpServerConfig[]): McpToolConfig[] =>
  servers.filter((server) => server.enabled).flatMap((server) => server.tools.filter((tool) => tool.enabled));

export function redactedMcpServers(servers: McpServerConfig[]) {
  return servers.map((server) => ({
    id: server.id,
    name: server.name,
    transport: server.transport,
    url: server.url,
    enabled: server.enabled,
    headers: Object.fromEntries(Object.keys(server.headers ?? {}).map((key) => [key, "***"])),
    last_synced_at: server.lastSyncedAt ?? null,
    last_error: server.lastError ?? null,
    tools: server.tools.map((tool) => ({
      name: tool.name,
      dynamic_name: tool.dynamicName,
      description: tool.description,
      enabled: tool.enabled,
    })),
  }));
}

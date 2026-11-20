/**
 * Skills 与外部 MCP 的管理卡（AI 页首次设置、设置页 → AI 共用）。
 * 从 pages/Ai.tsx 原样搬出：设置页只要这张卡，单独成文件后打开设置页不会把整套 AI 对话页（assistant-ui、shiki、katex……）一起加载。
 */
import { useCallback, useEffect, useId, useState } from "react";
import { Checkbox } from "../../ui/Checkbox";
import { Button } from "../../ui/Button";
import { Select } from "../../ui/Select";
import { Switch } from "../../ui/Switch";
import { invoke } from "../../platform";
import { currentLang, t, tf, useT } from "../../i18n";
import {
  loadAiIntegrations,
  type AiIntegrations,
  type AiSkillMetadata,
  type McpServerConfig,
} from "../../ai/integrations";

/** 设置页用的自包含 Skills/MCP 管理卡。AI 页顶栏的「配置」入口已移除
 *  （首次未配置时仍会自动进入 ManagerView），常规入口挪到设置页。 */
export function AiIntegrationsCard() {
  const [integrations, setIntegrations] = useState<AiIntegrations>({ skills: [], mcpServers: [] });
  const reload = useCallback(async () => {
    setIntegrations(await loadAiIntegrations());
  }, []);
  useEffect(() => {
    reload().catch(() => {});
  }, [reload]);
  return <AiIntegrationsPanel integrations={integrations} onReload={reload} />;
}

/** 新建 Skill 的示例 SKILL.md（按界面语言给一份；用户会自己改） */
const skillTemplate = () =>
  currentLang() === "en"
    ? `---
name: daily-review
description: Summarize a given day's activity with evidence
---
# How to use

1. Search the Moments of the given day first.
2. Back key conclusions with screenshot evidence.
3. Write a compact summary in English.
`
    : `---
name: daily-review
description: 归纳指定日期的活动并列出证据
---
# 使用说明

1. 先搜索指定日期的动态事件。
2. 对关键结论附上截图证据。
3. 用简体中文输出紧凑总结。
`;

export function AiIntegrationsPanel({
  integrations,
  onReload,
}: {
  integrations: AiIntegrations;
  onReload: () => Promise<void>;
}) {
  useT();
  /** MCP 编辑框里「传输」这一行的标签文字：下拉的名字指向它（下拉不能包在 <label> 里） */
  const transportLabelId = useId();
  const [skillDraft, setSkillDraft] = useState<string | null>(null);
  const [mcpDraft, setMcpDraft] = useState<McpServerConfig | null>(null);
  const [headersDraft, setHeadersDraft] = useState("{}");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const run = async (key: string, action: () => Promise<void>) => {
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyKey(null);
    }
  };

  const editSkill = (skill: AiSkillMetadata) =>
    void run(`skill-read:${skill.name}`, async () => {
      const result = await invoke<{ name: string; description: string; content: string }>("read_ai_skill", {
        name: skill.name,
        path: null,
      });
      setSkillDraft(`---\nname: ${result.name}\ndescription: ${result.description}\n---\n${result.content}\n`);
    });

  const saveSkill = () =>
    void run("skill-save", async () => {
      await invoke("save_ai_skill", { content: skillDraft ?? "" });
      await onReload();
      setSkillDraft(null);
      setNotice(t("Skill 已保存，下一轮对话即可调用。"));
    });

  const setSkillEnabled = (skill: AiSkillMetadata, enabled: boolean) =>
    void run(`skill-toggle:${skill.name}`, async () => {
      await invoke("set_ai_skill_enabled", { name: skill.name, enabled });
      await onReload();
    });

  const deleteSkill = (skill: AiSkillMetadata) => {
    if (!window.confirm(tf("删除 Skill「{name}」？", { name: skill.name }))) return;
    void run(`skill-delete:${skill.name}`, async () => {
      await invoke("delete_ai_skill", { name: skill.name });
      await onReload();
    });
  };

  const startMcpEdit = (server?: McpServerConfig) => {
    const next: McpServerConfig = server
      ? { ...server, headers: { ...(server.headers ?? {}) }, tools: [...server.tools] }
      : {
          id: "",
          name: "",
          transport: "streamable_http",
          url: "",
          headers: {},
          enabled: true,
          tools: [],
          lastSyncedAt: null,
          lastError: null,
        };
    setMcpDraft(next);
    setHeadersDraft(JSON.stringify(next.headers ?? {}, null, 2));
    setError(null);
    setNotice(null);
  };

  const saveMcp = () =>
    void run("mcp-save", async () => {
      if (!mcpDraft) return;
      let headers: Record<string, string> = {};
      try {
        const parsed = JSON.parse(headersDraft || "{}");
        if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error();
        headers = Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)]));
      } catch {
        throw new Error(t("请求头必须是 JSON 对象，例如 {\"Authorization\":\"Bearer TOKEN\"}"));
      }
      const saved = await invoke<McpServerConfig>("save_mcp_client_server", {
        server: { ...mcpDraft, name: mcpDraft.name.trim(), url: mcpDraft.url.trim(), headers },
      });
      await onReload();
      setMcpDraft(null);
      setNotice(tf("MCP「{name}」已保存；同步后选择要开放给 AI 的工具。", { name: saved.name }));
    });

  const saveServerEnabled = (server: McpServerConfig, enabled: boolean) =>
    void run(`mcp-toggle:${server.id}`, async () => {
      await invoke("save_mcp_client_server", { server: { ...server, enabled } });
      await onReload();
    });

  const syncMcp = (server: McpServerConfig) =>
    void run(`mcp-sync:${server.id}`, async () => {
      const result = await invoke<{ ok: boolean; count: number; error?: string | null }>("sync_mcp_client_server", {
        id: server.id,
        enableToolsAfterSync: false,
      });
      await onReload();
      if (!result.ok) throw new Error(result.error || t("MCP 同步失败"));
      setNotice(tf("已从「{name}」同步 {n} 个工具。", { name: server.name, n: result.count }));
    });

  const setMcpToolEnabled = (dynamicName: string, enabled: boolean) =>
    void run(`mcp-tool:${dynamicName}`, async () => {
      await invoke("set_mcp_client_tool_enabled", { dynamicName, enabled });
      await onReload();
    });

  const deleteMcp = (server: McpServerConfig) => {
    if (!window.confirm(tf("删除 MCP 服务「{name}」？", { name: server.name }))) return;
    void run(`mcp-delete:${server.id}`, async () => {
      await invoke("delete_mcp_client_server", { id: server.id });
      await onReload();
    });
  };

  return (
    <>
      <section className="card st-card ai-integration-card">
        <div className="st-card-head">
          <span>Skills</span>
          <button className="link-quiet" type="button" onClick={() => void invoke("open_ai_skills_dir")}>
            {t("打开目录")}
          </button>
        </div>
        <p className="st-note">{t("每个 Skill 是一个含 YAML frontmatter 的 SKILL.md；启用后，AI 会按需读取完整说明与引用文件。")}</p>
        {integrations.skills.length === 0 && !skillDraft && (
          <div className="ai-integration-empty">{t("尚未安装 Skill。可直接粘贴 SKILL.md，或在本机 Skills 目录中创建子目录。")}</div>
        )}
        {integrations.skills.map((skill) => (
          <div className="st-row ai-integration-row" key={skill.name}>
            <div className="st-row-main">
              <div className="st-row-title">
                <span className={`st-dot${skill.enabled ? " on" : ""}`} />
                {skill.name}
              </div>
              <div className="st-row-desc">{skill.description} · {tf("{n} 个文件", { n: skill.files.length })}</div>
            </div>
            <Switch
              size="sm"
              title={skill.enabled ? t("停用 Skill") : t("启用 Skill")}
              checked={skill.enabled}
              disabled={busyKey != null}
              onChange={(next) => setSkillEnabled(skill, next)}
            />
            <Button type="button" disabled={busyKey != null} onClick={() => editSkill(skill)}>
              {t("编辑")}
            </Button>
            <Button variant="danger" type="button" disabled={busyKey != null} onClick={() => deleteSkill(skill)}>
              {t("删除")}
            </Button>
          </div>
        ))}
        {skillDraft != null ? (
          <div className="ai-integration-editor">
            <label>
              <span>SKILL.md</span>
              <textarea value={skillDraft} onChange={(event) => setSkillDraft(event.currentTarget.value)} spellCheck={false} />
            </label>
            <div className="ai-form-actions">
              <Button type="button" disabled={busyKey != null} onClick={() => setSkillDraft(null)}>
                {t("取消")}
              </Button>
              <Button variant="primary" type="button" disabled={busyKey != null || !skillDraft.trim()} onClick={saveSkill}>
                {busyKey === "skill-save" ? t("保存中…") : t("保存 Skill")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="st-row">
            <Button type="button" onClick={() => setSkillDraft(skillTemplate())}>
              {t("+ 添加 Skill")}
            </Button>
          </div>
        )}
      </section>

      <section className="card st-card ai-integration-card">
        <div className="st-card-head">{t("外部 MCP")}</div>
        <p className="st-note">{t("支持 MCP Streamable HTTP。同步服务的 tools/list 后，可逐个决定哪些工具能由 AI 调用。")}</p>
        {integrations.mcpServers.length === 0 && !mcpDraft && (
          <div className="ai-integration-empty">{t("尚未配置 MCP 服务。")}</div>
        )}
        {integrations.mcpServers.map((server) => {
          const enabledTools = server.tools.filter((item) => item.enabled).length;
          const syncing = busyKey === `mcp-sync:${server.id}`;
          return (
            <div className="ai-mcp-server" key={server.id}>
              <div className="st-row ai-integration-row">
                <div className="st-row-main">
                  <div className="st-row-title">
                    <span className={`st-dot${server.enabled && !server.lastError ? " on" : ""}`} />
                    {server.name}
                  </div>
                  <div className="st-row-desc ai-mcp-url">{server.url}</div>
                  <div className={`ai-mcp-status${server.lastError ? " error" : ""}`}>
                    {server.lastError
                      ? server.lastError
                      : server.lastSyncedAt
                        ? `${tf("{n} 个工具，已启用 {on} 个", { n: server.tools.length, on: enabledTools })} · ${new Date(server.lastSyncedAt).toLocaleString(currentLang() === "en" ? "en-US" : "zh-CN")}`
                        : t("尚未同步工具")}
                  </div>
                </div>
                <Switch
                  size="sm"
                  title={server.enabled ? t("停用服务") : t("启用服务")}
                  checked={server.enabled}
                  disabled={busyKey != null}
                  onChange={(next) => saveServerEnabled(server, next)}
                />
                <Button type="button" disabled={busyKey != null} onClick={() => syncMcp(server)}>
                  {syncing ? t("同步中…") : t("同步")}
                </Button>
                <Button type="button" disabled={busyKey != null} onClick={() => startMcpEdit(server)}>
                  {t("编辑")}
                </Button>
                <Button variant="danger" type="button" disabled={busyKey != null} onClick={() => deleteMcp(server)}>
                  {t("删除")}
                </Button>
              </div>
              {server.tools.length > 0 && (
                <details className="ai-mcp-tools">
                  <summary>{tf("工具权限（{on}/{n}）", { on: enabledTools, n: server.tools.length })}</summary>
                  <div>
                    {server.tools.map((item) => (
                      <label key={item.dynamicName} title={item.dynamicName}>
                        <Checkbox
                          checked={item.enabled}
                          disabled={busyKey != null}
                          onCheckedChange={(next) => setMcpToolEnabled(item.dynamicName, next)}
                          aria-label={item.name}
                        />
                        <span>
                          <strong>{item.name}</strong>
                          <small>{item.description || item.dynamicName}</small>
                        </span>
                      </label>
                    ))}
                  </div>
                </details>
              )}
            </div>
          );
        })}
        {mcpDraft ? (
          <div className="ai-integration-editor ai-mcp-editor">
            <label>
              <span>{t("名称")}</span>
              <input value={mcpDraft.name} onChange={(event) => setMcpDraft({ ...mcpDraft, name: event.currentTarget.value })} placeholder={t("本地工具服务")} />
            </label>
            {/* 下拉不包在 <label> 里（label 会把下拉列表里的点击转发回触发器）：名字用 labelledBy 指向这行的标签文字 */}
            <div className="ai-integration-row">
              <span id={transportLabelId}>{t("传输")}</span>
              <Select
                labelledBy={transportLabelId}
                value={mcpDraft.transport}
                onChange={(transport) => setMcpDraft({ ...mcpDraft, transport: transport as McpServerConfig["transport"] })}
                options={[
                  { value: "streamable_http", label: "Streamable HTTP" },
                  { value: "sse", label: t("SSE（旧版）") },
                ]}
              />
            </div>
            <label>
              <span>URL</span>
              <input value={mcpDraft.url} onChange={(event) => setMcpDraft({ ...mcpDraft, url: event.currentTarget.value })} placeholder="http://127.0.0.1:PORT/mcp" spellCheck={false} />
            </label>
            <label>
              <span>{t("请求头 JSON")}</span>
              <textarea className="ai-mcp-headers" value={headersDraft} onChange={(event) => setHeadersDraft(event.currentTarget.value)} spellCheck={false} />
            </label>
            <div className="ai-form-actions">
              <Button type="button" disabled={busyKey != null} onClick={() => setMcpDraft(null)}>
                {t("取消")}
              </Button>
              <Button variant="primary"
               
                type="button"
                disabled={busyKey != null || !mcpDraft.name.trim() || !mcpDraft.url.trim()}
                onClick={saveMcp}
              >
                {busyKey === "mcp-save" ? t("保存中…") : t("保存 MCP")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="st-row">
            <Button type="button" onClick={() => startMcpEdit()}>
              {t("+ 添加 MCP 服务")}
            </Button>
          </div>
        )}
      </section>
      {error && <div className="st-error ai-integration-message">{error}</div>}
      {notice && <div className="ai-integration-notice">{notice}</div>}
    </>
  );
}

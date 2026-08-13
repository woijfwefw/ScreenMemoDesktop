use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::time::Duration;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri_plugin_http::reqwest;
use tokio::sync::mpsc;

const MCP_PROTOCOL_VERSION: &str = "2025-06-18";
const MAX_RESPONSE_BYTES: usize = 5 * 1024 * 1024;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpToolConfig {
    pub name: String,
    #[serde(default)]
    pub dynamic_name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "object_schema")]
    pub input_schema: Value,
    #[serde(default)]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpServerConfig {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default = "default_transport")]
    pub transport: String,
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub tools: Vec<McpToolConfig>,
    #[serde(default)]
    pub last_synced_at: Option<i64>,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct McpState {
    #[serde(default)]
    servers: Vec<McpServerConfig>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpSyncResult {
    ok: bool,
    server_id: String,
    count: usize,
    tools: Vec<McpToolConfig>,
    error: Option<String>,
}

fn object_schema() -> Value {
    json!({"type":"object","properties":{},"required":[]})
}
fn default_true() -> bool {
    true
}
fn default_transport() -> String {
    "streamable_http".into()
}

fn state_path() -> Result<std::path::PathBuf, String> {
    Ok(super::data_dir()?.join("mcp.json"))
}

fn read_state() -> McpState {
    state_path()
        .ok()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    std::fs::rename(tmp, path).map_err(|e| e.to_string())
}

fn write_state(state: &McpState) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?;
    write_private(&state_path()?, &bytes)
}

fn slug(value: &str) -> String {
    let mut out = String::new();
    let mut underscore = false;
    for ch in value.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            underscore = false;
        } else if !underscore && !out.is_empty() {
            out.push('_');
            underscore = true;
        }
    }
    out.trim_matches('_').chars().take(48).collect()
}

fn new_id(name: &str) -> String {
    format!(
        "mcp_{}_{}",
        slug(name),
        chrono::Local::now().timestamp_millis().unsigned_abs()
    )
}

fn dynamic_name(server: &McpServerConfig, tool_name: &str) -> String {
    format!("mcp__{}__{}", slug(&server.name), slug(tool_name))
}

fn same_origin(left: &reqwest::Url, right: &reqwest::Url) -> bool {
    left.scheme() == right.scheme()
        && left
            .host_str()
            .zip(right.host_str())
            .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
        && left.port_or_known_default() == right.port_or_known_default()
}

fn validate_server(mut server: McpServerConfig) -> Result<McpServerConfig, String> {
    server.name = server.name.trim().to_string();
    server.url = server.url.trim().to_string();
    if server.name.is_empty() {
        return Err("MCP 服务名称为空".into());
    }
    let parsed = reqwest::Url::parse(&server.url).map_err(|_| "MCP URL 无效".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("MCP URL 必须使用 http 或 https".into());
    }
    if server.transport.trim().is_empty() {
        server.transport = default_transport();
    }
    if !matches!(server.transport.as_str(), "streamable_http" | "sse") {
        return Err("MCP transport 仅支持 streamable_http 或 sse".into());
    }
    for (name, value) in &server.headers {
        reqwest::header::HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| format!("MCP Header 名称无效：{name}"))?;
        reqwest::header::HeaderValue::from_str(value)
            .map_err(|_| format!("MCP Header 值无效：{name}"))?;
    }
    if server.id.trim().is_empty() {
        server.id = new_id(&server.name);
    }
    Ok(server)
}

#[tauri::command]
pub(crate) fn list_mcp_client_servers() -> Vec<McpServerConfig> {
    read_state().servers
}

#[tauri::command]
pub(crate) fn save_mcp_client_server(server: McpServerConfig) -> Result<McpServerConfig, String> {
    let server = validate_server(server)?;
    let mut state = read_state();
    if let Some(index) = state.servers.iter().position(|item| item.id == server.id) {
        state.servers[index] = server.clone();
    } else {
        state.servers.push(server.clone());
    }
    write_state(&state)?;
    Ok(server)
}

#[tauri::command]
pub(crate) fn delete_mcp_client_server(id: String) -> Result<(), String> {
    let mut state = read_state();
    state.servers.retain(|server| server.id != id.trim());
    write_state(&state)
}

#[tauri::command]
pub(crate) fn set_mcp_client_tool_enabled(dynamic_name: String, enabled: bool) -> Result<(), String> {
    let mut state = read_state();
    let mut found = false;
    for server in &mut state.servers {
        if let Some(tool) = server.tools.iter_mut().find(|tool| tool.dynamic_name == dynamic_name.trim()) {
            tool.enabled = enabled;
            found = true;
            break;
        }
    }
    if !found {
        return Err("MCP 工具不存在".into());
    }
    write_state(&state)
}

struct McpSession {
    id: Option<String>,
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .user_agent("ScreenMemo MCP Client/0.1")
        .build()
        .map_err(|e| e.to_string())
}

fn legacy_sse_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        // SSE 本身是长连接，因此不设置全局 request timeout；每个阶段单独包 timeout。
        .user_agent("ScreenMemo MCP Client/0.1")
        .build()
        .map_err(|e| e.to_string())
}

struct LegacySseSession {
    endpoint: reqwest::Url,
    rx: mpsc::Receiver<Result<String, String>>,
    buffer: String,
}

fn take_sse_event(buffer: &mut String) -> Option<(String, String)> {
    if buffer.contains('\r') {
        *buffer = buffer.replace("\r\n", "\n").replace('\r', "\n");
    }
    let end = buffer.find("\n\n")?;
    let block = buffer[..end].to_string();
    buffer.drain(..end + 2);
    let mut event = "message".to_string();
    let mut data = Vec::new();
    for line in block.lines() {
        if line.starts_with(':') {
            continue;
        }
        if let Some(value) = line.strip_prefix("event:") {
            event = value.trim().to_string();
        } else if let Some(value) = line.strip_prefix("data:") {
            data.push(value.trim_start().to_string());
        }
    }
    Some((event, data.join("\n")))
}

impl LegacySseSession {
    async fn next_event(&mut self) -> Result<(String, String), String> {
        loop {
            if let Some(event) = take_sse_event(&mut self.buffer) {
                return Ok(event);
            }
            let next = tokio::time::timeout(Duration::from_secs(30), self.rx.recv())
                .await
                .map_err(|_| "MCP SSE 响应超时".to_string())?
                .ok_or_else(|| "MCP SSE 连接已关闭".to_string())??;
            self.buffer.push_str(&next);
            if self.buffer.len() > MAX_RESPONSE_BYTES {
                return Err("MCP SSE 缓冲超过 5 MB".into());
            }
        }
    }

    async fn wait_result(&mut self, expected_id: i64) -> Result<Value, String> {
        loop {
            let (event, data) = self.next_event().await?;
            if event != "message" || data.trim().is_empty() {
                continue;
            }
            match decode_json_rpc(&data, Some(expected_id)) {
                Ok(result) => return Ok(result),
                Err(error) if error.starts_with("MCP JSON-RPC error:") => return Err(error),
                Err(_) => continue,
            }
        }
    }
}

async fn connect_legacy_sse(
    client: &reqwest::Client,
    server: &McpServerConfig,
) -> Result<LegacySseSession, String> {
    let mut request = client
        .get(&server.url)
        .header(reqwest::header::ACCEPT, "text/event-stream");
    for (name, value) in &server.headers {
        request = request.header(name, value);
    }
    let response = tokio::time::timeout(Duration::from_secs(15), request.send())
        .await
        .map_err(|_| "MCP SSE 连接超时".to_string())?
        .map_err(|e| format!("MCP SSE 连接失败：{e}"))?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        return Err(format!(
            "MCP SSE HTTP {status}: {}",
            body.chars().take(800).collect::<String>()
        ));
    }
    let (tx, rx) = mpsc::channel(32);
    tauri::async_runtime::spawn(async move {
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let value = chunk
                .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                .map_err(|error| error.to_string());
            let failed = value.is_err();
            if tx.send(value).await.is_err() || failed {
                break;
            }
        }
    });

    let base = reqwest::Url::parse(&server.url).map_err(|e| e.to_string())?;
    let mut pending = LegacySseSession {
        endpoint: base.clone(),
        rx,
        buffer: String::new(),
    };
    loop {
        let (event, data) = pending.next_event().await?;
        if event == "endpoint" && !data.trim().is_empty() {
            let endpoint = reqwest::Url::parse(data.trim())
                .or_else(|_| base.join(data.trim()))
                .map_err(|_| "MCP SSE endpoint 无效".to_string())?;
            // Legacy SSE POSTs reuse the configured authentication headers. Keep the
            // announced endpoint on the configured origin so an endpoint event cannot
            // redirect those headers to another host.
            if !same_origin(&base, &endpoint) {
                return Err("MCP SSE endpoint 必须与服务 URL 同源".into());
            }
            pending.endpoint = endpoint;
            return Ok(pending);
        }
    }
}

async fn legacy_post_rpc(
    client: &reqwest::Client,
    server: &McpServerConfig,
    session: &mut LegacySseSession,
    method: &str,
    params: Option<Value>,
    expect_response: bool,
) -> Result<Option<Value>, String> {
    let id = chrono::Local::now().timestamp_micros();
    let mut payload = json!({"jsonrpc":"2.0","method":method});
    if expect_response {
        payload["id"] = json!(id);
    }
    if let Some(params) = params {
        payload["params"] = params;
    }
    let mut request = client
        .post(session.endpoint.clone())
        .header(reqwest::header::ACCEPT, "application/json")
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(serde_json::to_vec(&payload).map_err(|e| e.to_string())?);
    for (name, value) in &server.headers {
        request = request.header(name, value);
    }
    let response = tokio::time::timeout(Duration::from_secs(30), request.send())
        .await
        .map_err(|_| "MCP SSE POST 超时".to_string())?
        .map_err(|e| format!("MCP SSE POST 失败：{e}"))?;
    let status = response.status();
    let bytes = response.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() > MAX_RESPONSE_BYTES {
        return Err("MCP SSE POST 响应超过 5 MB".into());
    }
    let body = String::from_utf8_lossy(&bytes);
    if !status.is_success() {
        return Err(format!(
            "MCP SSE POST {status}: {}",
            body.chars().take(800).collect::<String>()
        ));
    }
    if !expect_response {
        return Ok(None);
    }
    // 个别兼容服务会直接把 JSON-RPC 结果放进 POST 响应；标准旧版则从 SSE message 返回。
    if !body.trim().is_empty() {
        if let Ok(result) = decode_json_rpc(&body, Some(id)) {
            return Ok(Some(result));
        }
    }
    session.wait_result(id).await.map(Some)
}

async fn initialized_legacy_sse(
    client: &reqwest::Client,
    server: &McpServerConfig,
) -> Result<LegacySseSession, String> {
    let mut session = connect_legacy_sse(client, server).await?;
    legacy_post_rpc(
        client,
        server,
        &mut session,
        "initialize",
        Some(json!({
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name":"ScreenMemo","version":"0.1.0"}
        })),
        true,
    )
    .await?;
    legacy_post_rpc(
        client,
        server,
        &mut session,
        "notifications/initialized",
        None,
        false,
    )
    .await?;
    Ok(session)
}

fn request_headers(
    server: &McpServerConfig,
    session: &McpSession,
) -> Result<reqwest::header::HeaderMap, String> {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        reqwest::header::ACCEPT,
        reqwest::header::HeaderValue::from_static("application/json, text/event-stream"),
    );
    headers.insert(
        reqwest::header::CONTENT_TYPE,
        reqwest::header::HeaderValue::from_static("application/json"),
    );
    headers.insert(
        reqwest::header::HeaderName::from_static("mcp-protocol-version"),
        reqwest::header::HeaderValue::from_static(MCP_PROTOCOL_VERSION),
    );
    if let Some(id) = session.id.as_deref() {
        headers.insert(
            reqwest::header::HeaderName::from_static("mcp-session-id"),
            reqwest::header::HeaderValue::from_str(id).map_err(|e| e.to_string())?,
        );
    }
    for (name, value) in &server.headers {
        headers.insert(
            reqwest::header::HeaderName::from_bytes(name.as_bytes()).map_err(|e| e.to_string())?,
            reqwest::header::HeaderValue::from_str(value).map_err(|e| e.to_string())?,
        );
    }
    Ok(headers)
}

fn decode_json_rpc(raw: &str, expected_id: Option<i64>) -> Result<Value, String> {
    let candidates: Vec<&str> = if raw.lines().any(|line| line.trim_start().starts_with("data:")) {
        raw.lines()
            .filter_map(|line| line.trim_start().strip_prefix("data:"))
            .map(str::trim)
            .filter(|line| !line.is_empty() && *line != "[DONE]")
            .collect()
    } else {
        vec![raw.trim()]
    };
    let mut last_error = None;
    for candidate in candidates {
        let parsed: Value = match serde_json::from_str(candidate) {
            Ok(value) => value,
            Err(error) => {
                last_error = Some(error.to_string());
                continue;
            }
        };
        if let Some(want) = expected_id {
            let got = parsed.get("id").and_then(Value::as_i64);
            // A JSON-RPC envelope must match the in-flight request exactly. Plain
            // result objects without jsonrpc/id remain supported for small fixtures.
            if (parsed.get("jsonrpc").is_some() || parsed.get("id").is_some())
                && got != Some(want)
            {
                continue;
            }
        }
        if let Some(error) = parsed.get("error") {
            return Err(format!("MCP JSON-RPC error: {error}"));
        }
        if let Some(result) = parsed.get("result") {
            return Ok(result.clone());
        }
        // Some small local fixtures return the result object directly.
        if parsed.is_object() {
            return Ok(parsed);
        }
    }
    Err(format!(
        "MCP 响应解析失败{}",
        last_error.map(|e| format!("：{e}")).unwrap_or_default()
    ))
}

async fn post_rpc(
    client: &reqwest::Client,
    server: &McpServerConfig,
    session: &mut McpSession,
    method: &str,
    params: Option<Value>,
    expect_response: bool,
) -> Result<Option<Value>, String> {
    let id = chrono::Local::now().timestamp_micros();
    let mut payload = json!({"jsonrpc":"2.0","method":method});
    if expect_response {
        payload["id"] = json!(id);
    }
    if let Some(params) = params {
        payload["params"] = params;
    }
    let response = client
        .post(&server.url)
        .headers(request_headers(server, session)?)
        .body(serde_json::to_vec(&payload).map_err(|e| e.to_string())?)
        .send()
        .await
        .map_err(|e| format!("MCP 请求失败：{e}"))?;
    let status = response.status();
    if let Some(next) = response
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        session.id = Some(next.to_string());
    }
    let bytes = response.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() > MAX_RESPONSE_BYTES {
        return Err("MCP 响应超过 5 MB".into());
    }
    let body = String::from_utf8_lossy(&bytes);
    if !status.is_success() {
        return Err(format!("MCP HTTP {status}: {}", body.chars().take(800).collect::<String>()));
    }
    if !expect_response || body.trim().is_empty() {
        return Ok(None);
    }
    decode_json_rpc(&body, Some(id)).map(Some)
}

async fn initialized_session(
    client: &reqwest::Client,
    server: &McpServerConfig,
) -> Result<McpSession, String> {
    let mut session = McpSession { id: None };
    post_rpc(
        client,
        server,
        &mut session,
        "initialize",
        Some(json!({
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name":"ScreenMemo","version":"0.1.0"}
        })),
        true,
    )
    .await?;
    post_rpc(
        client,
        server,
        &mut session,
        "notifications/initialized",
        None,
        false,
    )
    .await?;
    Ok(session)
}

fn normalize_schema(value: Option<&Value>) -> Value {
    let mut schema = value.cloned().filter(Value::is_object).unwrap_or_else(object_schema);
    if schema.get("type").and_then(Value::as_str) != Some("object") {
        schema["type"] = json!("object");
    }
    if !schema.get("properties").is_some_and(Value::is_object) {
        schema["properties"] = json!({});
    }
    if !schema.get("required").is_some_and(Value::is_array) {
        schema["required"] = json!([]);
    }
    schema
}

fn tools_from_result(server: &McpServerConfig, result: &Value) -> Vec<McpToolConfig> {
    let rows = result
        .get("tools")
        .and_then(Value::as_array)
        .or_else(|| result.as_array())
        .cloned()
        .unwrap_or_default();
    let old: HashMap<&str, bool> = server
        .tools
        .iter()
        .map(|tool| (tool.name.as_str(), tool.enabled))
        .collect();
    rows.into_iter()
        .filter_map(|row| {
            let name = row.get("name")?.as_str()?.trim();
            if name.is_empty() {
                return None;
            }
            Some(McpToolConfig {
                name: name.to_string(),
                dynamic_name: dynamic_name(server, name),
                description: row
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .chars()
                    .take(1_500)
                    .collect(),
                input_schema: normalize_schema(row.get("inputSchema")),
                enabled: old.get(name).copied().unwrap_or(false),
            })
        })
        .take(200)
        .collect()
}

#[tauri::command]
pub(crate) async fn sync_mcp_client_server(
    id: String,
    enable_tools_after_sync: Option<bool>,
) -> Result<McpSyncResult, String> {
    let mut state = read_state();
    let index = state
        .servers
        .iter()
        .position(|server| server.id == id.trim())
        .ok_or_else(|| "MCP 服务不存在".to_string())?;
    let server = validate_server(state.servers[index].clone())?;
    let outcome: Result<Vec<McpToolConfig>, String> = async {
        let result = if server.transport == "sse" {
            let client = legacy_sse_client()?;
            let mut session = initialized_legacy_sse(&client, &server).await?;
            legacy_post_rpc(
                &client,
                &server,
                &mut session,
                "tools/list",
                Some(json!({})),
                true,
            )
            .await?
        } else {
            let client = client()?;
            let mut session = initialized_session(&client, &server).await?;
            post_rpc(
                &client,
                &server,
                &mut session,
                "tools/list",
                Some(json!({})),
                true,
            )
            .await?
        }
        .ok_or_else(|| "MCP tools/list 返回空响应".to_string())?;
        Ok(tools_from_result(&server, &result))
    }
    .await;
    match outcome {
        Ok(mut tools) => {
            if enable_tools_after_sync.unwrap_or(false) {
                for tool in &mut tools {
                    tool.enabled = true;
                }
            }
            state.servers[index].tools = tools.clone();
            state.servers[index].last_synced_at = Some(chrono::Local::now().timestamp_millis());
            state.servers[index].last_error = None;
            write_state(&state)?;
            Ok(McpSyncResult {
                ok: true,
                server_id: server.id,
                count: tools.len(),
                tools,
                error: None,
            })
        }
        Err(error) => {
            state.servers[index].last_error = Some(error.clone());
            let _ = write_state(&state);
            Ok(McpSyncResult {
                ok: false,
                server_id: server.id,
                count: 0,
                tools: Vec::new(),
                error: Some(error),
            })
        }
    }
}

#[tauri::command]
pub(crate) async fn call_mcp_client_tool(dynamic_name: String, arguments: Value) -> Result<Value, String> {
    let state = read_state();
    let (server, tool) = state
        .servers
        .iter()
        .filter(|server| server.enabled)
        .find_map(|server| {
            server
                .tools
                .iter()
                .find(|tool| tool.enabled && tool.dynamic_name == dynamic_name.trim())
                .map(|tool| (server.clone(), tool.clone()))
        })
        .ok_or_else(|| "MCP 工具不存在或未启用".to_string())?;
    let result = if server.transport == "sse" {
        let client = legacy_sse_client()?;
        let mut session = initialized_legacy_sse(&client, &server).await?;
        legacy_post_rpc(
            &client,
            &server,
            &mut session,
            "tools/call",
            Some(json!({"name":tool.name,"arguments":arguments})),
            true,
        )
        .await?
    } else {
        let client = client()?;
        let mut session = initialized_session(&client, &server).await?;
        post_rpc(
            &client,
            &server,
            &mut session,
            "tools/call",
            Some(json!({"name":tool.name,"arguments":arguments})),
            true,
        )
        .await?
    }
    .ok_or_else(|| "MCP tools/call 返回空响应".to_string())?;
    Ok(json!({
        "tool": dynamic_name,
        "ok": true,
        "server_id": server.id,
        "server_name": server.name,
        "mcp_tool": tool.name,
        "result": result
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_json_and_sse_results() {
        assert_eq!(
            decode_json_rpc(r#"{"jsonrpc":"2.0","id":7,"result":{"ok":true}}"#, Some(7))
                .unwrap()["ok"],
            true
        );
        assert_eq!(
            decode_json_rpc(
                "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":8,\"result\":{\"n\":2}}\n\n",
                Some(8)
            )
            .unwrap()["n"],
            2
        );
    }

    #[test]
    fn dynamic_tool_names_are_namespaced() {
        let server = McpServerConfig {
            id: "1".into(),
            name: "My Server".into(),
            transport: default_transport(),
            url: "http://localhost/mcp".into(),
            headers: BTreeMap::new(),
            enabled: true,
            tools: Vec::new(),
            last_synced_at: None,
            last_error: None,
        };
        assert_eq!(dynamic_name(&server, "Search Docs"), "mcp__my_server__search_docs");
    }

    #[test]
    fn parses_chunked_legacy_sse_events() {
        let mut buffer = "event: endpoint\r\ndata: /messages?session=1\r\n\r\nevent: message\ndata: {\"id\":7,\"result\":{\"ok\":true}}\n\n".to_string();
        assert_eq!(
            take_sse_event(&mut buffer),
            Some(("endpoint".into(), "/messages?session=1".into()))
        );
        assert_eq!(
            take_sse_event(&mut buffer),
            Some((
                "message".into(),
                "{\"id\":7,\"result\":{\"ok\":true}}".into()
            ))
        );
    }

    #[test]
    fn json_rpc_envelopes_must_match_expected_id() {
        assert!(decode_json_rpc(
            r#"{"jsonrpc":"2.0","result":{"ok":true}}"#,
            Some(7)
        )
        .is_err());
        assert_eq!(
            decode_json_rpc(r#"{"ok":true}"#, Some(7)).unwrap()["ok"],
            true
        );
    }

    #[test]
    fn legacy_sse_endpoint_is_same_origin() {
        let base = reqwest::Url::parse("https://example.com/sse").unwrap();
        assert!(same_origin(
            &base,
            &reqwest::Url::parse("https://example.com/messages?id=1").unwrap()
        ));
        assert!(!same_origin(
            &base,
            &reqwest::Url::parse("https://other.example/messages?id=1").unwrap()
        ));
        assert!(!same_origin(
            &base,
            &reqwest::Url::parse("http://example.com/messages?id=1").unwrap()
        ));
    }
}

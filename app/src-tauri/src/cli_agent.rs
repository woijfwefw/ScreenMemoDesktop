//! 本地 CLI Agent 接入：探测并调用机器上已安装的 Claude Code CLI / Codex CLI，
//! 让用户不配 API Key 也能用（复用其订阅登录）。
//!
//! 两个关键工程点：
//! 1. **PATH 很窄**：macOS 下从 Finder/Dock 启动的 .app 继承的是 launchd 的最小 PATH，
//!    拿不到用户 shell 里的 npm/homebrew 目录——所以先用登录 shell 取一次真实 PATH，
//!    再叠加常见安装位置逐个探测。
//! 2. **流式输出**：stdout 按行读，经 tauri Channel 推给前端（高频 token 流用
//!    Channel 比 event emit 省一层广播开销）。

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, AppHandle, Manager};

/// 已探测到的 CLI。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CliAgent {
    /// "claude" | "codex"
    kind: String,
    name: String,
    path: String,
    version: String,
}

/// 前端订阅的流式事件。
#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum CliEvent {
    Delta { text: String },
    Progress { text: String },
    Done { ok: bool },
    Error { message: String },
}

/// CLI 各自的 usage 归一化结果。input_tokens 表示总输入（包含缓存命中/写入），
/// reasoning_tokens 是 output_tokens 的子集，不重复计入 total_tokens。
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct CliUsage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    reasoning_tokens: Option<u64>,
    cache_read_tokens: Option<u64>,
    cache_write_tokens: Option<u64>,
    total_tokens: Option<u64>,
    cost_usd: Option<f64>,
    cost_kind: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliJsonResult {
    output: String,
    usage: Option<CliUsage>,
}

/// 运行中的 CLI 子进程（按请求 id 索引，供取消）。
#[derive(Default)]
pub struct CliChildren(pub Mutex<std::collections::HashMap<String, Child>>);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CliJsonChildState {
    Pending,
    Running(u32),
    Cancelled,
}

/// 结构化归纳的进程登记表。与 `CliChildren` 分开，是因为归纳命令要在当前
/// 阻塞线程里持有 Child 读取结果；取消侧只需要进程组 id 就能终止整棵进程树。
#[derive(Default)]
pub struct CliJsonChildren(Mutex<std::collections::HashMap<String, CliJsonChildState>>);

impl CliJsonChildren {
    fn begin(&self, request_id: &str) {
        if let Ok(mut map) = self.0.lock() {
            map.insert(request_id.to_string(), CliJsonChildState::Pending);
        }
    }

    /// 登记刚启动的 pid；若取消早于 spawn 到达，则返回 false，让调用方立刻回收。
    fn attach(&self, request_id: &str, pid: u32) -> bool {
        let Ok(mut map) = self.0.lock() else { return false };
        match map.get(request_id) {
            Some(CliJsonChildState::Cancelled) | None => false,
            _ => {
                map.insert(request_id.to_string(), CliJsonChildState::Running(pid));
                true
            }
        }
    }

    fn detach(&self, request_id: &str, pid: u32) {
        if let Ok(mut map) = self.0.lock() {
            if matches!(map.get(request_id), Some(CliJsonChildState::Running(p)) if *p == pid) {
                map.insert(request_id.to_string(), CliJsonChildState::Pending);
            }
        }
    }

    fn cancel(&self, request_id: &str) -> Option<u32> {
        let Ok(mut map) = self.0.lock() else { return None };
        let pid = match map.get(request_id) {
            Some(CliJsonChildState::Running(pid)) => Some(*pid),
            _ => None,
        };
        // Pending 也要留下取消墓碑，堵住“点停止比 spawn 快一步”的竞态。
        if map.contains_key(request_id) {
            map.insert(request_id.to_string(), CliJsonChildState::Cancelled);
        }
        pid
    }

    fn finish(&self, request_id: &str) {
        if let Ok(mut map) = self.0.lock() {
            map.remove(request_id);
        }
    }
}

/// 登录 shell 的 PATH（GUI 应用继承的 PATH 太窄，必须问一次用户 shell）。
fn login_shell_path() -> Option<String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let out = Command::new(&shell).args(["-lic", "echo $PATH"]).output().ok()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// 搜索目录：登录 shell PATH + 进程 PATH + 常见安装位置。
fn search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut push = |p: PathBuf| {
        if !dirs.contains(&p) {
            dirs.push(p);
        }
    };
    for src in [login_shell_path(), std::env::var("PATH").ok()].into_iter().flatten() {
        for part in std::env::split_paths(&src) {
            push(part);
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        for rel in [
            ".local/bin",
            ".npm-global/bin",
            ".bun/bin",
            ".volta/bin",
            ".claude/local",         // Claude Code 本地安装
            ".local/share/npm/bin",
            "bin",
        ] {
            push(PathBuf::from(&home).join(rel));
        }
    }
    for abs in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
        push(PathBuf::from(abs));
    }
    // npm 全局前缀：实测其 bin 目录常常不在 PATH 上（用 nvm/自管 node 时尤甚）
    if let Some(prefix) = npm_global_prefix() {
        push(PathBuf::from(&prefix).join("bin"));
    }
    // 自管 node 安装：~/.local/share/nodejs/<version>/bin
    if let Ok(home) = std::env::var("HOME") {
        let nodejs = PathBuf::from(&home).join(".local/share/nodejs");
        if let Ok(entries) = std::fs::read_dir(&nodejs) {
            for e in entries.flatten() {
                push(e.path().join("bin"));
            }
        }
    }
    dirs
}

/// `npm prefix -g`（拿不到就算了，别拖慢探测）。
fn npm_global_prefix() -> Option<String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let out = Command::new(shell).args(["-lc", "npm prefix -g 2>/dev/null"]).output().ok()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!s.is_empty()).then_some(s)
}

fn exe_names(kind: &str) -> [&'static str; 2] {
    match kind {
        "claude" => ["claude", "claude.cmd"],
        _ => ["codex", "codex.cmd"],
    }
}

fn probe_version(bin: &PathBuf) -> Option<String> {
    let out = Command::new(bin).arg("--version").output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout);
    Some(s.lines().next().unwrap_or("").trim().to_string())
}

/// 探测本机可用的 CLI Agent。
#[tauri::command]
pub fn detect_cli_agents() -> Vec<CliAgent> {
    let dirs = search_dirs();
    let mut found = Vec::new();
    for (kind, name) in [("claude", "Claude Code CLI"), ("codex", "Codex CLI")] {
        'outer: for dir in &dirs {
            for exe in exe_names(kind) {
                let p = dir.join(exe);
                if !p.is_file() {
                    continue;
                }
                if let Some(version) = probe_version(&p) {
                    found.push(CliAgent {
                        kind: kind.to_string(),
                        name: name.to_string(),
                        path: p.to_string_lossy().into_owned(),
                        version,
                    });
                    break 'outer;
                }
            }
        }
    }
    found
}

/// 手动指定路径时的校验（用户自己填 CLI 位置）。
#[tauri::command]
pub fn verify_cli_agent(kind: String, path: String) -> Result<CliAgent, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("文件不存在".into());
    }
    let version = probe_version(&p).ok_or("无法执行 --version，可能不是可用的 CLI")?;
    let name = if kind == "claude" { "Claude Code CLI" } else { "Codex CLI" };
    Ok(CliAgent { kind, name: name.into(), path, version })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliRunArgs {
    /// "claude" | "codex"
    kind: String,
    /// CLI 可执行文件路径
    path: String,
    /// 完整 prompt（含系统指令与检索到的上下文；经 stdin 传入避免命令行长度限制）
    prompt: String,
    /// 模型别名或 id，空 = CLI 默认
    model: Option<String>,
    /// 前端生成的请求 id，用于取消
    request_id: String,
    /// 推理档位（low/medium/high/xhigh/max）；空 = 跟随 CLI 自身配置
    #[serde(default)]
    effort: String,
    /// 本轮聊天附带的图片绝对路径（已落盘在 cli-sandbox 内）。
    /// claude：有图时放开 Read 工具逐个读；codex：turn/start 的 localImage 输入项。
    #[serde(default)]
    images: Vec<String>,
}

/// 结构化生成（动态归纳用）：让 CLI 用 Read 工具看本地截图，产出符合 schema 的 JSON。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliJsonArgs {
    kind: String,
    path: String,
    prompt: String,
    model: Option<String>,
    /// JSON Schema（draft-07），claude 用 --json-schema 强约束输出
    schema: String,
    /// 允许 CLI 读取的目录（claude 用 --add-dir 放开 Read）
    add_dir: String,
    /// 图片绝对路径（codex 用 -i 直接附图；claude 无该旗标，走 Read 工具）
    #[serde(default)]
    images: Vec<String>,
    /// 轮次上限：每张图一次 Read 工具轮次，要给够
    max_turns: u32,
    /// 推理档位；空 = 由调用方决定默认值
    #[serde(default)]
    effort: String,
    /// 前端生成的请求 id；结构化归纳也必须能被“停止”精确取消。
    request_id: String,
}


/// 指定模型时同时覆盖推理档位。
/// 用户 config.toml 里的 model_reasoning_effort 是给他的默认模型配的
/// （实测 "max"），我们换模型后继续继承它会被服务端拒（400 unsupported_value）。
fn codex_effort_args(model_override: bool, effort: &str) -> Vec<String> {
    if !model_override {
        return Vec::new();
    }
    vec!["-c".into(), format!("model_reasoning_effort=\"{effort}\"")]
}

/// 从服务端错误里挑一个该模型明确列出的可用档位。
fn unsupported_effort_fallback(err: &str) -> Option<String> {
    if !err.contains("reasoning.effort") && !err.contains("model_reasoning_effort") {
        return None;
    }
    for candidate in ["high", "medium", "low"] {
        if err.contains(&format!("'{candidate}'")) {
            return Some(candidate.to_string());
        }
    }
    Some("medium".into())
}

/// 构造只做文本生成的参数。
/// `minimal=true` 是回退集：某些 CLI 版本不认识隔离类旗标时用它重试一次。
///
/// 依据 2026-08 官方文档调研：
/// - claude：`--tools ""` 才是"禁用全部内建工具"的开关（不是 allowedTools 那套）；
///   `--strict-mcp-config` + 空 mcp 配置避免首轮等 MCP 连接（默认要等 30s）；
///   `--include-partial-messages` 才有真 token 增量；stream-json 必须配 `--verbose`。
/// - codex：`exec -` 强制整个 stdin 当 prompt（绕开 ARG_MAX）；`--sandbox read-only`
///   是 exec 默认值但显式写出；`--ephemeral` 不落 session 文件（隐私敏感应用必选）。
fn build_args(kind: &str, model: &Option<String>, effort: &str, minimal: bool, image_count: usize) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    let model = model.as_deref().map(str::trim).filter(|m| !m.is_empty());
    if kind == "claude" {
        args.push("-p".into());
        args.extend(["--output-format".into(), "stream-json".into(), "--verbose".into()]);
        if !minimal {
            args.push("--include-partial-messages".into());
            if image_count == 0 {
                // 纯问答：关掉全部内建工具，避免它去读写文件
                args.extend(["--tools".into(), String::new()]);
            } else {
                // 带附件：只放开 Read。附件落在 cli-sandbox（即 cwd）里，无需 --add-dir
                args.extend(["--tools".into(), "Read".into()]);
            }
            args.push("--strict-mcp-config".into());
            args.extend(["--mcp-config".into(), r#"{"mcpServers":{}}"#.into()]);
            // 保险丝：正常一轮就该结束；每张附件图多留一轮 Read
            args.extend(["--max-turns".into(), (image_count as u32 + 2).to_string()]);
        }
        if let Some(m) = model {
            args.extend(["--model".into(), m.into()]);
        }
        if !effort.is_empty() {
            args.extend(["--effort".into(), effort.into()]);
        }
    } else {
        args.push("exec".into());
        args.push("--json".into());
        // 指定模型时必须显式给档位（用户 config 里的档位常与所选模型不兼容）
        if let Some(m) = model {
            args.extend(["--model".into(), m.into()]);
            args.extend(codex_effort_args(true, if effort.is_empty() { "medium" } else { effort }));
        } else if !effort.is_empty() {
            args.extend(codex_effort_args(true, effort));
        }
        if !minimal {
            args.extend(["--sandbox".into(), "read-only".into()]);
            args.push("--skip-git-repo-check".into());
            args.push("--ephemeral".into());
            args.extend(["--color".into(), "never".into()]);
        }
        args.push("-".into()); // 整个 stdin 当 prompt
    }
    args
}

/// 行解析器：需要状态——claude 同时给增量（stream_event）与整段（assistant），
/// 见过增量后必须忽略整段，否则文本会重复一遍。
struct LineParser {
    kind: String,
    saw_delta: bool,
    saw_any: bool,
    /// result 行报告的失败（未登录/额度等），优先于"没有输出"的泛化提示
    error: Option<String>,
}

impl LineParser {
    fn new(kind: &str) -> Self {
        Self { kind: kind.to_string(), saw_delta: false, saw_any: false, error: None }
    }

    fn push(&mut self, line: &str) -> Option<String> {
        let out = self.extract(line);
        if out.is_some() {
            self.saw_any = true;
        }
        out
    }

    fn extract(&mut self, line: &str) -> Option<String> {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return None;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            // 非 JSON 行：CLI 直接吐的文本（--output-format text 或异常输出）
            return Some(format!("{trimmed}\n"));
        };
        if self.kind == "claude" {
            match v["type"].as_str() {
                // 真 token 增量（--include-partial-messages）
                Some("stream_event") => {
                    let ev = &v["event"];
                    if ev["type"] == "content_block_delta" && ev["delta"]["type"] == "text_delta" {
                        let t = ev["delta"]["text"].as_str()?;
                        self.saw_delta = true;
                        return Some(t.to_string());
                    }
                    None
                }
                // 整段助手消息：只在没有增量流时才用，否则会重复
                Some("assistant") if !self.saw_delta => {
                    let parts = v["message"]["content"].as_array()?;
                    let text: String = parts
                        .iter()
                        .filter(|p| p["type"] == "text")
                        .filter_map(|p| p["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("");
                    (!text.is_empty()).then_some(text)
                }
                // 最后一行：错误由 take_error 捕获（见下），正文兜底只在无产出时用
                Some("result") => {
                    if let Some(msg) = result_error(&v) {
                        self.error = Some(msg);
                        return None;
                    }
                    if self.saw_any {
                        None
                    } else {
                        v["result"].as_str().map(String::from)
                    }
                }
                _ => None,
            }
        } else {
            // codex --json：thread.started / item.* / turn.* 事件信封
            // 最终答复 = item.completed 且 item.type == "agent_message" 的 item.text
            let t = v["type"].as_str().unwrap_or("");
            if t == "item.completed" || t == "item.updated" {
                let item = &v["item"];
                if item["type"] == "agent_message" {
                    // item.updated 只在支持增量的版本上带部分文本；两者都取，
                    // 靠 completed 覆盖不了的情况由 saw_delta 语义避免重复
                    if t == "item.updated" {
                        let text = item["text"].as_str()?;
                        self.saw_delta = true;
                        return Some(text.to_string());
                    }
                    if !self.saw_delta {
                        return item["text"].as_str().map(String::from);
                    }
                }
                return None;
            }
            if t == "turn.failed" {
                return v["error"]["message"].as_str().map(|m| format!("\n[失败] {m}"));
            }
            None
        }
    }
}

/// 调用 CLI 并把输出流式推给前端。
///
/// 隔离与回收要点：
/// - 独立进程组（kill 时 killpg，避免 CLI 派生的 node 子进程变孤儿）；
/// - 工作目录用应用私有沙箱目录（里面没有 CLAUDE.md/.codex 等，避免读到用户项目配置）；
/// - stdin 写完立即 close（否则 CLI 会一直等输入）；stdout 读到 EOF 再回收
///   （claude 退出前最多排水 30 秒，提前 kill 会截断尾部）。
fn spawn_cli(args: &CliRunArgs, minimal: bool, path_env: Option<&str>) -> std::io::Result<Child> {
    let mut cmd = Command::new(&args.path);
    cmd.args(build_args(&args.kind, &args.model, &args.effort, minimal, args.images.len()))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(p) = path_env {
        cmd.env("PATH", p);
    }
    if let Ok(dir) = cli_sandbox_dir() {
        cmd.current_dir(dir);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()
}

/// CLI 专用的空工作目录：不含 CLAUDE.md / .codex / .mcp.json，避免读到用户项目配置。
fn cli_sandbox_dir() -> Result<PathBuf, String> {
    let dir = crate::data_dir()?.join("cli-sandbox");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// 聊天附件落盘：写进 cli-sandbox/attachments —— 它在 CLI 子进程的 cwd 之内，
/// claude 的 Read 无需 --add-dir 就能读到。返回绝对路径。
#[tauri::command]
pub fn save_chat_attachment(base64_data: String, media_type: String) -> Result<String, String> {
    use base64::Engine;
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);

    let raw = base64_data
        .split_once(',')
        .map(|(_, data)| data)
        .unwrap_or(base64_data.as_str());
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(raw)
        .map_err(|e| format!("附件图片数据无效：{e}"))?;
    if bytes.is_empty() || bytes.len() > 40 * 1024 * 1024 {
        return Err("附件图片为空或超过 40 MB".into());
    }
    let ext = match media_type.to_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        _ => "png",
    };
    let dir = cli_sandbox_dir()?.join("attachments");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // 同一条消息多张图会并发落盘；毫秒时间戳会撞名，加单调序号区分
    let now = chrono::Local::now().timestamp_micros();
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let path = dir.join(format!("chat_{now}_{}_{}.{}", std::process::id(), sequence, ext));
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(path.to_string_lossy().into_owned())
}

/// stderr 里疑似"不认识的参数"——用于决定是否用最小参数集重试一次。
fn looks_like_bad_flag(err: &str) -> bool {
    let e = err.to_lowercase();
    ["unknown option", "unknown argument", "unrecognized", "unexpected argument", "invalid option"]
        .iter()
        .any(|k| e.contains(k))
}

/// codex 对话走 app-server：唯一能拿到 token 级增量的路径（见 cli_run 里的说明）。
/// 取消复用 CliChildren，与 `exec` 路径同一套 —— cli_cancel 会 killpg 整个进程组。
fn run_codex_chat(
    args: CliRunArgs,
    on_event: Channel<CliEvent>,
    state: tauri::State<'_, CliChildren>,
) -> Result<(), String> {
    let effort = if args.effort.trim().is_empty() { "medium".to_string() } else { args.effort.clone() };
    let mut cmd = Command::new(&args.path);
    cmd.args([
        "app-server",
        "--stdio",
        // 对话不需要这些扩展；关掉可以省下每轮都要发给模型的工具说明，也避免等 MCP 启动。
        "--disable", "plugins",
        "--disable", "apps",
        "--disable", "browser_use",
        "--disable", "computer_use",
        "--disable", "hooks",
        "--disable", "multi_agent",
    ])
    .args(["-c", &format!("model_reasoning_effort=\"{effort}\"")])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    if let Some(p) = login_shell_path() {
        cmd.env("PATH", p);
    }
    let cwd = cli_sandbox_dir()?;
    cmd.current_dir(&cwd);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child = cmd.spawn().map_err(|e| format!("启动 Codex app-server 失败: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("无法写入 Codex app-server")?;
    let stdout = child.stdout.take().ok_or("无法读取 Codex app-server")?;
    let stderr_rx = drain_stderr_async(child.stderr.take());
    if let Ok(mut map) = state.0.lock() {
        map.insert(args.request_id.clone(), child);
    }

    write_json_line(
        &mut stdin,
        &serde_json::json!({
            "method": "initialize",
            "id": 1,
            "params": {
                "clientInfo": { "name": "screenmemo", "title": "ScreenMemo", "version": env!("CARGO_PKG_VERSION") },
                "capabilities": { "experimentalApi": true, "requestAttestation": false }
            }
        }),
    )?;

    std::thread::spawn(move || {
        let model = args.model.as_deref().map(str::trim).filter(|m| !m.is_empty()).map(String::from);
        let mut saw_delta = false;
        let mut fallback = String::new();
        let mut failed: Option<String> = None;

        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let Ok(v) = serde_json::from_str::<serde_json::Value>(line.trim()) else { continue };

            if v.get("id").is_some() {
                if let Some(err) = rpc_error(&v) {
                    failed = Some(err);
                    break;
                }
                match v["id"].as_i64() {
                    Some(1) => {
                        let _ = write_json_line(&mut stdin, &serde_json::json!({ "method": "initialized" }));
                        let _ = write_json_line(
                            &mut stdin,
                            &serde_json::json!({
                                "method": "thread/start",
                                "id": 2,
                                "params": {
                                    "model": model,
                                    "cwd": cwd.to_string_lossy(),
                                    "approvalPolicy": "never",
                                    "sandbox": "read-only",
                                    "ephemeral": true
                                }
                            }),
                        );
                    }
                    Some(2) => {
                        let thread_id = v["result"]["thread"]["id"].as_str().unwrap_or_default().to_string();
                        let _ = on_event.send(CliEvent::Progress { text: "正在连接模型".into() });
                        // 聊天附件：写法同 run_codex_app_server_once 的 localImage 输入项
                        let mut input = vec![serde_json::json!({ "type": "text", "text": args.prompt })];
                        input.extend(
                            args.images
                                .iter()
                                .map(|p| serde_json::json!({ "type": "localImage", "path": p })),
                        );
                        let _ = write_json_line(
                            &mut stdin,
                            &serde_json::json!({
                                "method": "turn/start",
                                "id": 3,
                                "params": {
                                    "threadId": thread_id,
                                    "input": input,
                                    "summary": "none"
                                }
                            }),
                        );
                    }
                    _ => {}
                }
                continue;
            }

            match v.get("method").and_then(|m| m.as_str()).unwrap_or("") {
                "item/agentMessage/delta" => {
                    if let Some(delta) = v["params"]["delta"].as_str() {
                        saw_delta = true;
                        let _ = on_event.send(CliEvent::Delta { text: delta.to_string() });
                    }
                }
                // 没拿到增量时（旧版本 / 被服务端合并）用完整答案兜底，避免整条空白
                "item/completed" => {
                    let item = &v["params"]["item"];
                    if item["type"] == "agentMessage" {
                        if let Some(text) = item["text"].as_str() {
                            fallback = text.to_string();
                        }
                    }
                }
                "error" => {
                    if !v["params"]["willRetry"].as_bool().unwrap_or(false) {
                        failed = Some(
                            v["params"]["error"]["message"].as_str().unwrap_or("Codex 生成失败").to_string(),
                        );
                        break;
                    }
                }
                "turn/failed" => {
                    failed = Some(v["params"]["error"]["message"].as_str().unwrap_or("Codex 生成失败").to_string());
                    break;
                }
                "turn/completed" => break,
                _ => {}
            }
        }

        let had_fallback = !fallback.is_empty();
        if failed.is_none() && !saw_delta && had_fallback {
            let _ = on_event.send(CliEvent::Delta { text: fallback });
        }
        if let Some(msg) = failed {
            let _ = on_event.send(CliEvent::Error { message: msg });
            return;
        }
        if !saw_delta && !had_fallback {
            let err = stderr_rx.recv().unwrap_or_default();
            let msg = err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("Codex 没有返回内容").to_string();
            let _ = on_event.send(CliEvent::Error { message: msg });
            return;
        }
        let _ = on_event.send(CliEvent::Done { ok: true });
    });

    Ok(())
}

#[tauri::command]
pub fn cli_run(
    args: CliRunArgs,
    on_event: Channel<CliEvent>,
    state: tauri::State<'_, CliChildren>,
) -> Result<(), String> {
    // codex 走 app-server 而不是 `exec --json`：实测 codex-cli 0.147.0 的
    // `exec --json` 只发 thread.started / turn.started / item.completed / turn.completed，
    // **一条 item.updated 都没有** —— 整段答案在单个 item.completed 里一次到达，
    // 界面上就是"想了半天然后唰地全出来"。同一个二进制走 app-server 则会发
    // item/agentMessage/delta（实测一句话切成 22 条增量，逐字到达）。
    // claude 那边 `--include-partial-messages` 本来就有真增量，保持原路径。
    if args.kind == "codex" {
        return run_codex_chat(args, on_event, state);
    }
    let path_env = login_shell_path();
    let mut child = spawn_cli(&args, false, path_env.as_deref())
        .map_err(|e| format!("启动 CLI 失败: {e}"))?;
    write_stdin(&mut child, &args.prompt);
    let stdout = child.stdout.take().ok_or("无法读取 CLI 输出")?;
    let stderr_rx = drain_stderr_async(child.stderr.take());

    if let Ok(mut map) = state.0.lock() {
        map.insert(args.request_id.clone(), child);
    }

    std::thread::spawn(move || {
        let mut parser = LineParser::new(&args.kind);
        let mut emitted = false;
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(text) = parser.push(&line) {
                emitted = true;
                let _ = on_event.send(CliEvent::Delta { text });
            }
        }
        let mut err_text = stderr_rx.recv().unwrap_or_default();
        // CLI 自己报告的失败（未登录等）比 stderr 更准确
        if let Some(msg) = parser.error.take() {
            let _ = on_event.send(CliEvent::Error { message: msg });
            return;
        }
        let _ = &mut err_text;

        // 一个字都没产出且 stderr 像是参数不认识：用最小参数集重试一次
        if !emitted && looks_like_bad_flag(&err_text) {
            if let Ok(mut retry) = spawn_cli(&args, true, path_env.as_deref()) {
                write_stdin(&mut retry, &args.prompt);
                if let Some(out) = retry.stdout.take() {
                    let mut p2 = LineParser::new(&args.kind);
                    for line in BufReader::new(out).lines().map_while(Result::ok) {
                        if let Some(text) = p2.push(&line) {
                            emitted = true;
                            let _ = on_event.send(CliEvent::Delta { text });
                        }
                    }
                }
                let retry_rx = drain_stderr_async(retry.stderr.take());
                let _ = retry.wait();
                let retry_err = retry_rx.recv().unwrap_or_default();
                let _ = on_event.send(if emitted {
                    CliEvent::Done { ok: true }
                } else {
                    CliEvent::Error {
                        message: if retry_err.trim().is_empty() { err_text } else { retry_err },
                    }
                });
                return;
            }
        }

        let _ = on_event.send(if emitted {
            CliEvent::Done { ok: true }
        } else if err_text.trim().is_empty() {
            CliEvent::Error { message: "CLI 没有返回任何内容（可能未登录，请先在终端运行一次该 CLI 完成登录）".into() }
        } else {
            CliEvent::Error { message: err_text.trim().to_string() }
        });
    });
    Ok(())
}

fn write_stdin(child: &mut Child, prompt: &str) {
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(prompt.as_bytes());
        drop(stdin); // 必须关闭，CLI 才知道输入结束
    }
}

/// 后台线程并发排空 stderr。
/// 串行「先读完 stdout 再读 stderr」会在 CLI 往 stderr 写满管道缓冲区（macOS 64KiB）时
/// 双向死锁：子进程阻塞在 write(stderr)，父进程阻塞在 read(stdout)。
fn drain_stderr_async(
    stderr: Option<std::process::ChildStderr>,
) -> std::sync::mpsc::Receiver<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let text = stderr.map(read_capped).unwrap_or_default();
        let _ = tx.send(text);
    });
    rx
}

fn read_capped<R: std::io::Read>(r: R) -> String {
    let mut out = String::new();
    let mut reader = BufReader::new(r);
    let mut buf = String::new();
    while reader.read_line(&mut buf).unwrap_or(0) > 0 {
        out.push_str(&buf);
        buf.clear();
        if out.len() > 4000 {
            break;
        }
    }
    out
}

fn terminate_process_group(pid: u32) {
    // CLI / app-server 会派生 node 与网络工作进程，只杀父进程会继续耗算力。
    #[cfg(unix)]
    unsafe {
        libc::killpg(pid as i32, libc::SIGTERM);
    }
}

fn force_kill_process_group(pid: u32) {
    #[cfg(unix)]
    unsafe {
        libc::killpg(pid as i32, libc::SIGKILL);
    }
}

struct CliJsonChildGuard {
    app: AppHandle,
    request_id: String,
    pid: u32,
}

impl Drop for CliJsonChildGuard {
    fn drop(&mut self) {
        self.app
            .state::<CliJsonChildren>()
            .detach(&self.request_id, self.pid);
    }
}

struct ManagedCliJsonChild {
    child: Child,
    _registration: CliJsonChildGuard,
}

impl Drop for ManagedCliJsonChild {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            terminate_process_group(self.child.id());
            force_kill_process_group(self.child.id());
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}

fn register_json_child(
    app: &AppHandle,
    request_id: &str,
    mut child: Child,
) -> Result<ManagedCliJsonChild, String> {
    let pid = child.id();
    if !app.state::<CliJsonChildren>().attach(request_id, pid) {
        terminate_process_group(pid);
        force_kill_process_group(pid);
        let _ = child.kill();
        let _ = child.wait();
        return Err("已取消".into());
    }
    Ok(ManagedCliJsonChild {
        child,
        _registration: CliJsonChildGuard {
            app: app.clone(),
            request_id: request_id.to_string(),
            pid,
        },
    })
}

/// 结构化生成：一次性调用，返回符合 schema 的 JSON 字符串。
///
/// 与对话模式的关键差异：**开放 Read 工具并 --add-dir 截图目录**，让 CLI 自己
/// 按路径读图（claude 的 Read 能读图片）——这是 CLI 侧唯一可靠的多图输入方式，
/// 每张图消耗一次工具轮次，所以 max_turns 要给够。
#[tauri::command]
pub async fn cli_generate_json(
    args: CliJsonArgs,
    on_event: Channel<CliEvent>,
    app: AppHandle,
    state: tauri::State<'_, CliJsonChildren>,
) -> Result<CliJsonResult, String> {
    let request_id = args.request_id.clone();
    state.begin(&request_id);
    let joined = tauri::async_runtime::spawn_blocking(move || run_json_blocking(args, on_event, app)).await;
    state.finish(&request_id);
    joined.map_err(|e| e.to_string())?
}

fn run_json_blocking(
    args: CliJsonArgs,
    on_event: Channel<CliEvent>,
    app: AppHandle,
) -> Result<CliJsonResult, String> {
    if args.kind == "codex" {
        return run_codex_app_server(args, on_event, app);
    }
    let mut cmd = Command::new(&args.path);
    cmd.arg("-p")
        // stream-json 才有逐条事件（每读一张图一条），进度才看得见；
        // 最终 result 行同样带 structured_output
        .args(["--output-format", "stream-json", "--verbose"])
        .args(["--json-schema", &args.schema])
        // 只放开 Read（要读截图），其余工具关闭
        .args(["--tools", "Read"])
        .args(["--add-dir", &args.add_dir])
        .args(["--max-turns", &args.max_turns.to_string()])
        .arg("--strict-mcp-config")
        .args(["--mcp-config", r#"{"mcpServers":{}}"#]);
    if let Some(m) = args.model.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
        cmd.args(["--model", m]);
    }
    if !args.effort.is_empty() {
        cmd.args(["--effort", &args.effort]);
    }
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(p) = login_shell_path() {
        cmd.env("PATH", p);
    }
    if let Ok(dir) = cli_sandbox_dir() {
        cmd.current_dir(dir);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let child = cmd.spawn().map_err(|e| format!("启动 CLI 失败: {e}"))?;
    let mut process = register_json_child(&app, &args.request_id, child)?;
    write_stdin(&mut process.child, &args.prompt);
    // stderr 必须并发排空（见 drain_stderr_async 的死锁说明）
    let stderr_rx = drain_stderr_async(process.child.stderr.take());
    // 边读边把工具活动推给前端当进度（CLI 一次性产出结果，没有 token 级增量，
    // 但每读一张图会有一条 assistant/tool 事件，足以让用户看到"在动"）
    let stdout = process.child.stdout.take().ok_or("无法读取 CLI 输出")?;
    let mut raw = String::new();
    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        raw.push_str(&line);
        raw.push('\n');
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line.trim()) {
            if v["type"] == "assistant" {
                if let Some(parts) = v["message"]["content"].as_array() {
                    for p in parts {
                        if p["type"] == "tool_use" {
                            let _ = on_event.send(CliEvent::Progress { text: "正在读取截图…".into() });
                        } else if let Some(t) = p["text"].as_str() {
                            let _ = on_event.send(CliEvent::Delta { text: t.to_string() });
                        }
                    }
                }
            }
        }
    }
    let _ = process.child.wait();
    let stderr_text = stderr_rx.recv().unwrap_or_default();

    // stream-json：取最后一条 type=="result" 的行（单对象格式时它就是唯一一行）
    let v: serde_json::Value = raw
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l.trim()).ok())
        .find(|v| v["type"] == "result" || v.get("subtype").is_some())
        .ok_or_else(|| format!("CLI 输出不是 JSON：{}", first_chars(&raw, &stderr_text)))?;
    // 成功判定要同时看 subtype 与 is_error：实测未登录时 CLI 会返回
    // subtype="success" 但 is_error=true、result="Not logged in · Please run /login"
    if let Some(msg) = result_error(&v) {
        return Err(msg);
    }
    let output = if let Some(obj) = v.get("structured_output").filter(|o| !o.is_null()) {
        serde_json::to_string(obj).map_err(|e| e.to_string())?
    } else {
        // 没有 structured_output（老版本 CLI 不支持 --json-schema）：从正文里抠 JSON
        let text = v["result"].as_str().unwrap_or_default();
        extract_json_block(text)
            .ok_or_else(|| format!("CLI 未产出结构化结果：{}", first_chars(text, &stderr_text)))?
    };
    Ok(CliJsonResult {
        output,
        usage: claude_result_usage(&v),
    })
}

fn json_u64(v: &serde_json::Value, key: &str) -> Option<u64> {
    v.get(key)
        .and_then(|n| n.as_u64().or_else(|| n.as_str().and_then(|s| s.parse().ok())))
}

fn claude_result_usage(v: &serde_json::Value) -> Option<CliUsage> {
    let raw = v.get("usage")?;
    let base_input = json_u64(raw, "input_tokens").unwrap_or(0);
    let cache_read = json_u64(raw, "cache_read_input_tokens").unwrap_or(0);
    let cache_write = json_u64(raw, "cache_creation_input_tokens").unwrap_or(0);
    let output = json_u64(raw, "output_tokens");
    let input = base_input + cache_read + cache_write;
    let cost = v.get("total_cost_usd").and_then(|n| n.as_f64()).filter(|n| *n >= 0.0);
    let has_tokens = input > 0 || output.is_some();
    (has_tokens || cost.is_some()).then(|| CliUsage {
        input_tokens: has_tokens.then_some(input),
        output_tokens: output,
        reasoning_tokens: None,
        cache_read_tokens: (cache_read > 0).then_some(cache_read),
        cache_write_tokens: (cache_write > 0).then_some(cache_write),
        total_tokens: output.map(|out| input + out),
        cost_usd: cost,
        cost_kind: cost.map(|_| "reported".to_string()),
    })
}

fn write_json_line(stdin: &mut std::process::ChildStdin, value: &serde_json::Value) -> Result<(), String> {
    serde_json::to_writer(&mut *stdin, value).map_err(|e| e.to_string())?;
    stdin.write_all(b"\n").map_err(|e| e.to_string())?;
    stdin.flush().map_err(|e| e.to_string())
}

fn rpc_error(v: &serde_json::Value) -> Option<String> {
    let err = v.get("error")?;
    if err.is_null() {
        return None;
    }
    Some(
        err.get("message")
            .and_then(|m| m.as_str())
            .unwrap_or_else(|| err.as_str().unwrap_or("Codex app-server 返回错误"))
            .to_string(),
    )
}

/// Codex `exec --json` 只在 item.completed 时一次性给最终答复，所以旧实现
/// 看不到 token 流。app-server 暴露 item/agentMessage/delta，并且 turn/start
/// 原生支持 localImage + outputSchema，正好覆盖动态归纳所需的三件事。
fn run_codex_app_server(
    args: CliJsonArgs,
    on_event: Channel<CliEvent>,
    app: AppHandle,
) -> Result<CliJsonResult, String> {
    let want = if args.effort.trim().is_empty() {
        "medium"
    } else {
        args.effort.trim()
    };
    match run_codex_app_server_once(&args, on_event.clone(), app.clone(), want) {
        Err(e) => {
            if let Some(fallback) = unsupported_effort_fallback(&e) {
                if fallback != want {
                    return run_codex_app_server_once(&args, on_event, app, &fallback);
                }
            }
            Err(e)
        }
        ok => ok,
    }
}

fn run_codex_app_server_once(
    args: &CliJsonArgs,
    on_event: Channel<CliEvent>,
    app: AppHandle,
    effort: &str,
) -> Result<CliJsonResult, String> {
    let mut cmd = Command::new(&args.path);
    cmd.args([
        "app-server",
        "--stdio",
        // 结构化归纳只需要模型与图片输入；关掉个人插件/浏览器/多代理，避免
        // 每个 5 分钟窗口都启动无关 MCP，并显著缩短发送给模型的工具说明。
        "--disable",
        "plugins",
        "--disable",
        "apps",
        "--disable",
        "browser_use",
        "--disable",
        "computer_use",
        "--disable",
        "hooks",
        "--disable",
        "multi_agent",
    ])
        // app-server 会在 thread/start 前按用户默认配置预热一次；用户配置里的
        // max 常与动态所选模型不兼容。预热固定 medium，正式 turn 再用 effort。
        .args(["-c", "model_reasoning_effort=\"medium\""])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(p) = login_shell_path() {
        cmd.env("PATH", p);
    }
    let cwd = cli_sandbox_dir()?;
    cmd.current_dir(&cwd);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let child = cmd.spawn().map_err(|e| format!("启动 Codex app-server 失败: {e}"))?;
    let mut process = register_json_child(&app, &args.request_id, child)?;
    let mut stdin = process.child.stdin.take().ok_or("无法写入 Codex app-server")?;
    let stdout = process.child.stdout.take().ok_or("无法读取 Codex app-server")?;
    let stderr_rx = drain_stderr_async(process.child.stderr.take());

    write_json_line(
        &mut stdin,
        &serde_json::json!({
            "method": "initialize",
            "id": 1,
            "params": {
                "clientInfo": { "name": "screenmemo", "title": "ScreenMemo", "version": env!("CARGO_PKG_VERSION") },
                "capabilities": { "experimentalApi": true, "requestAttestation": false }
            }
        }),
    )?;

    let schema: serde_json::Value =
        serde_json::from_str(&args.schema).map_err(|e| format!("JSON Schema 无效: {e}"))?;
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    let mut streamed = String::new();
    let mut answer = String::new();
    let mut completion: Option<Result<(), String>> = None;
    let mut last_error = String::new();
    let mut usage: Option<CliUsage> = None;

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(e) => {
                last_error = format!("读取 Codex app-server 失败: {e}");
                break;
            }
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line.trim()) else { continue };

        if let Some(id) = v.get("id").and_then(|id| id.as_i64()) {
            if let Some(err) = rpc_error(&v) {
                completion = Some(Err(err));
                break;
            }
            if id == 1 {
                write_json_line(&mut stdin, &serde_json::json!({ "method": "initialized" }))?;
                write_json_line(
                    &mut stdin,
                    &serde_json::json!({
                        "method": "thread/start",
                        "id": 2,
                        "params": {
                            "model": args.model.clone(),
                            "cwd": cwd.to_string_lossy(),
                            "approvalPolicy": "never",
                            "sandbox": "read-only",
                            "ephemeral": true,
                            "baseInstructions": "你是 ScreenMemo 的本地视觉归纳执行器。只完成当前结构化任务，不调用工具。",
                            "developerInstructions": "严格遵守 outputSchema；只依据输入文本与所附图片；不要调用工具或访问其他文件。"
                        }
                    }),
                )?;
            } else if id == 2 {
                let thread_id = v["result"]["thread"]["id"]
                    .as_str()
                    .ok_or("Codex app-server 未返回 thread id")?
                    .to_string();
                let mut input = vec![serde_json::json!({
                    "type": "text",
                    "text": args.prompt.clone(),
                    "text_elements": []
                })];
                input.extend(
                    args.images
                        .iter()
                        .map(|path| serde_json::json!({ "type": "localImage", "path": path })),
                );
                write_json_line(
                    &mut stdin,
                    &serde_json::json!({
                        "method": "turn/start",
                        "id": 3,
                        "params": {
                            "threadId": thread_id,
                            "input": input,
                            "effort": effort,
                            "summary": "none",
                            "outputSchema": schema.clone()
                        }
                    }),
                )?;
            }
            continue;
        }

        match v.get("method").and_then(|m| m.as_str()).unwrap_or("") {
            "thread/tokenUsage/updated" => {
                let last = &v["params"]["tokenUsage"]["last"];
                let parsed = CliUsage {
                    input_tokens: json_u64(last, "inputTokens"),
                    output_tokens: json_u64(last, "outputTokens"),
                    reasoning_tokens: json_u64(last, "reasoningOutputTokens"),
                    cache_read_tokens: json_u64(last, "cachedInputTokens"),
                    cache_write_tokens: json_u64(last, "cacheWriteInputTokens"),
                    total_tokens: json_u64(last, "totalTokens"),
                    cost_usd: None,
                    cost_kind: None,
                };
                if parsed.total_tokens.is_some()
                    || parsed.input_tokens.is_some()
                    || parsed.output_tokens.is_some()
                {
                    usage = Some(parsed);
                }
            }
            "item/agentMessage/delta" => {
                if let Some(delta) = v["params"]["delta"].as_str() {
                    streamed.push_str(delta);
                    let _ = on_event.send(CliEvent::Delta { text: delta.to_string() });
                }
            }
            "item/completed" => {
                let item = &v["params"]["item"];
                if item["type"] == "agentMessage" {
                    if let Some(text) = item["text"].as_str() {
                        answer = text.to_string();
                    }
                }
            }
            "error" => {
                let params = &v["params"];
                let message = params["error"]["message"]
                    .as_str()
                    .unwrap_or("Codex 生成失败")
                    .to_string();
                last_error = message.clone();
                if !params["willRetry"].as_bool().unwrap_or(false) {
                    completion = Some(Err(message));
                    break;
                }
            }
            "turn/completed" => {
                let turn = &v["params"]["turn"];
                completion = Some(match turn["status"].as_str().unwrap_or("failed") {
                    "completed" => Ok(()),
                    "interrupted" => Err("已取消".into()),
                    _ => Err(turn["error"]["message"]
                        .as_str()
                        .unwrap_or("Codex 生成失败")
                        .to_string()),
                });
                break;
            }
            _ => {}
        }
    }

    // app-server 是常驻进程；一轮结束后主动回收整组，否则每段都会留下一个后台进程。
    drop(reader);
    drop(stdin);
    terminate_process_group(process.child.id());
    let _ = process.child.kill();
    let _ = process.child.wait();
    let stderr_text = stderr_rx.recv().unwrap_or_default();

    match completion {
        Some(Ok(())) => {
            let raw = if answer.trim().is_empty() { streamed } else { answer };
            let output = extract_json_block(&raw)
                .ok_or_else(|| format!("Codex 未产出 JSON：{}", first_chars(&raw, &stderr_text)))?;
            Ok(CliJsonResult { output, usage })
        }
        Some(Err(e)) => Err(e),
        None if !last_error.is_empty() => Err(last_error),
        None => Err(format!("Codex app-server 提前退出：{}", first_chars("", &stderr_text))),
    }
}

/// 从 result 行判断是否失败；失败时给可操作的中文提示。
fn result_error(v: &serde_json::Value) -> Option<String> {
    let subtype = v["subtype"].as_str().unwrap_or("");
    let is_error = v["is_error"].as_bool().unwrap_or(false);
    let text = v["result"].as_str().unwrap_or("");
    if subtype == "error_max_turns" {
        return Some("CLI 轮次用尽（图片较多时可调大轮次上限）".into());
    }
    if !is_error && subtype == "success" {
        return None;
    }
    // 未登录是最常见的失败，给出确切的解决方式
    if text.contains("Not logged in") || text.contains("/login") {
        return Some("该 CLI 尚未登录：请在终端运行一次 `claude`，输入 /login 完成登录后重试".into());
    }
    Some(if text.is_empty() {
        format!("CLI 返回失败（{subtype}）")
    } else {
        format!("CLI 返回失败：{text}")
    })
}

/// 从可能带 Markdown 围栏的正文里取出第一个完整 JSON 对象。
fn extract_json_block(text: &str) -> Option<String> {
    let start = text.find('{')?;
    let bytes = text.as_bytes();
    let mut depth = 0i32;
    let mut in_str = false;
    let mut esc = false;
    for i in start..bytes.len() {
        let c = bytes[i] as char;
        if in_str {
            if esc {
                esc = false;
            } else if c == '\\' {
                esc = true;
            } else if c == '"' {
                in_str = false;
            }
            continue;
        }
        match c {
            '"' => in_str = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(text[start..=i].to_string());
                }
            }
            _ => {}
        }
    }
    None
}

fn first_chars(a: &str, b: &str) -> String {
    let s = if a.trim().is_empty() { b } else { a };
    s.trim().chars().take(300).collect()
}

/// 取消一次进行中的调用（对话 CLI 与结构化归纳共用 request id 入口）。
#[tauri::command]
pub fn cli_cancel(
    request_id: String,
    state: tauri::State<'_, CliChildren>,
    json_state: tauri::State<'_, CliJsonChildren>,
) {
    if let Ok(mut map) = state.0.lock() {
        if let Some(mut child) = map.remove(&request_id) {
            // 杀整个进程组：CLI 常派生 node 子进程，只 kill 父进程会留孤儿
            #[cfg(unix)]
            unsafe {
                libc::killpg(child.id() as i32, libc::SIGTERM);
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    if let Some(pid) = json_state.cancel(&request_id) {
        terminate_process_group(pid);
        // “停止”必须是确定性的：结构化 CLI 可能在网络/插件线程里忽略 TERM。
        force_kill_process_group(pid);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_prefers_deltas_over_full_message() {
        let mut p = LineParser::new("claude");
        assert_eq!(p.push(r#"{"type":"system","subtype":"init"}"#), None);
        // 真 token 增量
        assert_eq!(
            p.push(r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"你"}}}"#),
            Some("你".into())
        );
        // 见过增量后，整段 assistant 必须忽略（否则文本重复一遍）
        assert_eq!(
            p.push(r#"{"type":"assistant","message":{"content":[{"type":"text","text":"你好"}]}}"#),
            None
        );
        // 已有产出时不再用 result 兜底
        assert_eq!(p.push(r#"{"type":"result","subtype":"success","result":"你好"}"#), None);
    }

    #[test]
    fn claude_falls_back_to_full_message_and_result() {
        let mut p = LineParser::new("claude");
        assert_eq!(
            p.push(r#"{"type":"assistant","message":{"content":[{"type":"text","text":"整段"}]}}"#),
            Some("整段".into())
        );

        // 什么都没有时，最后的 result 兜底
        let mut q = LineParser::new("claude");
        assert_eq!(q.push(r#"{"type":"result","subtype":"success","result":"兜底"}"#), Some("兜底".into()));

        // 非 JSON 行按纯文本透传
        let mut r = LineParser::new("claude");
        assert_eq!(r.push("plain line"), Some("plain line\n".into()));
        assert_eq!(r.push("   "), None);
    }

    #[test]
    fn parses_codex_item_events() {
        let mut p = LineParser::new("codex");
        assert_eq!(p.push(r#"{"type":"thread.started","thread_id":"t1"}"#), None);
        // 无增量版本：completed 一次性给全文
        assert_eq!(
            p.push(r#"{"type":"item.completed","item":{"type":"agent_message","text":"完整回答"}}"#),
            Some("完整回答".into())
        );
        // 有增量版本：updated 给部分文本，completed 不再重复
        let mut q = LineParser::new("codex");
        assert_eq!(
            q.push(r#"{"type":"item.updated","item":{"type":"agent_message","text":"部分"}}"#),
            Some("部分".into())
        );
        assert_eq!(
            q.push(r#"{"type":"item.completed","item":{"type":"agent_message","text":"部分完整"}}"#),
            None
        );
        // 命令执行类事件不当作回答文本
        assert_eq!(
            q.push(r#"{"type":"item.completed","item":{"type":"command_execution","text":"ls"}}"#),
            None
        );
    }

    /// 真实 spawn 一个模拟 CLI，验证「参数 → 子进程 → 行解析」整条链路。
    /// 只在模拟脚本存在时运行（本机未安装真 CLI）。
    #[test]
    fn end_to_end_with_fake_cli() {
        let fake = std::path::PathBuf::from(
            "/private/tmp/claude-501/-Users-wuko-ScreenMemo/4697586c-bfd0-4969-98cb-ecaf72f21cbc/scratchpad/fakecli/claude",
        );
        if !fake.is_file() {
            return; // 模拟脚本不在（换机器/清理过），跳过
        }
        let args = CliRunArgs {
            kind: "claude".into(),
            path: fake.to_string_lossy().into_owned(),
            prompt: "上下文测试".into(),
            model: None,
            request_id: "t1".into(),
            effort: String::new(),
            images: Vec::new(),
        };
        let mut child = spawn_cli(&args, false, None).expect("spawn 模拟 CLI");
        write_stdin(&mut child, &args.prompt);
        let out = child.stdout.take().expect("stdout");
        let mut parser = LineParser::new("claude");
        let mut text = String::new();
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            if let Some(t) = parser.push(&line) {
                text.push_str(&t);
            }
        }
        let _ = child.wait();
        // 增量被拼接、整段与 result 未重复计入
        assert!(text.contains("第二段增量。"), "实际输出: {text}");
        assert_eq!(text.matches("第二段增量。").count(), 1, "文本重复了: {text}");
        assert!(!text.contains("final"), "result 不该在有增量时重复计入: {text}");
    }

    /// 真实探测：本机装了 claude/codex 时应能找到（含不在 PATH 上的 npm 全局 bin）。
    /// 未安装时跳过，不让 CI/他机失败。
    #[test]
    fn detects_installed_clis() {
        let found = detect_cli_agents();
        for a in &found {
            assert!(!a.version.is_empty(), "{} 没拿到版本", a.kind);
            assert!(std::path::Path::new(&a.path).is_file(), "{} 路径无效", a.kind);
        }
        // 至少验证不会 panic；有安装时打印便于人工核对
        if !found.is_empty() {
            println!("探测到: {:?}", found.iter().map(|a| (&a.kind, &a.version)).collect::<Vec<_>>());
        }
    }

    #[test]
    fn reports_not_logged_in_as_error() {
        // 实测样本：未登录时 subtype=success 但 is_error=true
        let v: serde_json::Value = serde_json::from_str(
            r#"{"is_error":true,"subtype":"success","result":"Not logged in · Please run /login"}"#,
        )
        .unwrap();
        let msg = result_error(&v).expect("应判定为失败");
        assert!(msg.contains("登录"), "提示应引导登录: {msg}");

        // 正常成功不报错
        let ok: serde_json::Value =
            serde_json::from_str(r#"{"is_error":false,"subtype":"success","result":"hi"}"#).unwrap();
        assert!(result_error(&ok).is_none());
    }

    #[test]
    fn normalizes_claude_usage_and_reported_cost() {
        let v = serde_json::json!({
            "type": "result",
            "usage": {
                "input_tokens": 100,
                "cache_read_input_tokens": 40,
                "cache_creation_input_tokens": 10,
                "output_tokens": 25
            },
            "total_cost_usd": 0.0123
        });
        let usage = claude_result_usage(&v).expect("应提取 usage");
        assert_eq!(usage.input_tokens, Some(150));
        assert_eq!(usage.output_tokens, Some(25));
        assert_eq!(usage.cache_read_tokens, Some(40));
        assert_eq!(usage.cache_write_tokens, Some(10));
        assert_eq!(usage.total_tokens, Some(175));
        assert_eq!(usage.cost_usd, Some(0.0123));
        assert_eq!(usage.cost_kind.as_deref(), Some("reported"));
    }

    #[test]
    fn accepts_claude_usage_numbers_encoded_as_strings() {
        let v = serde_json::json!({
            "usage": { "input_tokens": "7", "output_tokens": "3" }
        });
        let usage = claude_result_usage(&v).expect("应提取字符串 token");
        assert_eq!(usage.input_tokens, Some(7));
        assert_eq!(usage.output_tokens, Some(3));
        assert_eq!(usage.total_tokens, Some(10));
    }

    /// 回归测试：stderr 写满管道缓冲区（>64KiB）时不能死锁。
    /// 串行「先读 stdout 到 EOF 再读 stderr」会互锁，必须并发排空。
    #[test]
    fn survives_noisy_stderr() {
        let fake = std::path::PathBuf::from(
            "/private/tmp/claude-501/-Users-wuko-ScreenMemo/4697586c-bfd0-4969-98cb-ecaf72f21cbc/scratchpad/fakecli/noisy-claude",
        );
        if !fake.is_file() {
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut cmd = Command::new(&fake);
            cmd.arg("-p").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
            let mut child = cmd.spawn().expect("spawn");
            write_stdin(&mut child, "x");
            let stderr_rx = drain_stderr_async(child.stderr.take());
            let out = child.stdout.take().unwrap();
            let mut lines = 0;
            for _ in BufReader::new(out).lines().map_while(Result::ok) {
                lines += 1;
            }
            let _ = child.wait();
            let err = stderr_rx.recv().unwrap_or_default();
            let _ = tx.send((lines, err.len()));
        });
        // 死锁的话这里会超时
        let (lines, err_len) = rx
            .recv_timeout(std::time::Duration::from_secs(15))
            .expect("并发排空后不应死锁");
        assert_eq!(lines, 1, "应读到最终 result 行");
        assert!(err_len > 0, "stderr 应被排空");
    }

    #[test]
    fn extracts_json_from_prose() {
        // 老版本 CLI 不支持 --json-schema 时，从带围栏的正文里抠 JSON
        let text = "好的，结果如下：\n```json\n{\"a\":1,\"b\":{\"c\":\"}\"}}\n```\n完毕";
        let got = extract_json_block(text).expect("应能提取 JSON");
        assert_eq!(got, r#"{"a":1,"b":{"c":"}"}}"#); // 字符串里的 } 不能误判为结束
        assert!(extract_json_block("没有 JSON").is_none());
    }

    #[test]
    fn builds_text_only_args() {
        let claude = build_args("claude", &Some("sonnet".into()), "high", false, 0);
        assert!(claude.contains(&"-p".to_string()));
        assert!(claude.contains(&"stream-json".to_string()));
        assert!(claude.contains(&"--verbose".to_string()));
        assert!(claude.contains(&"--tools".to_string())); // 禁用全部内建工具
        assert!(claude.contains(&String::new())); // --tools 的值是空串
        assert!(claude.contains(&"sonnet".to_string()));
        assert!(claude.contains(&"--effort".to_string()) && claude.contains(&"high".to_string()));
        // 回退集不带隔离旗标，但保留基本输出格式
        let minimal = build_args("claude", &None, "", true, 0);
        assert!(minimal.contains(&"stream-json".to_string()));
        assert!(!minimal.contains(&"--tools".to_string()));

        let codex = build_args("codex", &None, "", false, 0);
        assert_eq!(codex[0], "exec");
        assert!(codex.contains(&"read-only".to_string()));
        assert!(codex.contains(&"--ephemeral".to_string()));
        assert_eq!(codex.last().unwrap(), "-"); // 整个 stdin 当 prompt
    }

    #[test]
    fn chat_attachments_unlock_read_tool() {
        let with_images = build_args("claude", &None, "", false, 3);
        assert!(with_images.contains(&"Read".to_string())); // 附图时只放开 Read
        assert!(!with_images.contains(&String::new()));
        assert!(with_images.contains(&"5".to_string())); // max-turns = 图数 + 2
    }

    #[test]
    fn structured_cancel_tombstone_closes_spawn_race() {
        let calls = CliJsonChildren::default();
        calls.begin("early");
        assert_eq!(calls.cancel("early"), None);
        // 用户先点停止、进程后 spawn 时，attach 必须拒绝，不能留下失控子进程。
        assert!(!calls.attach("early", 123));
        calls.finish("early");
    }

    #[test]
    fn structured_cancel_returns_running_process_group() {
        let calls = CliJsonChildren::default();
        calls.begin("running");
        assert!(calls.attach("running", 456));
        assert_eq!(calls.cancel("running"), Some(456));
        // 取消后同一请求不能偷偷登记第二个进程（例如重试竞态）。
        assert!(!calls.attach("running", 789));
        calls.finish("running");
    }
}

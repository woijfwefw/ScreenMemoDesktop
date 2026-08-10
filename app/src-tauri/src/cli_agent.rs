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
use tauri::ipc::Channel;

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
    Done { ok: bool },
    Error { message: String },
}

/// 运行中的 CLI 子进程（按请求 id 索引，供取消）。
#[derive(Default)]
pub struct CliChildren(pub Mutex<std::collections::HashMap<String, Child>>);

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
    dirs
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
}

/// 构造只做文本生成的参数：禁用 CLI 自身的工具/文件访问，输出走行式 JSON。
fn build_args(kind: &str, model: &Option<String>) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    if kind == "claude" {
        // -p 从 stdin 读 prompt；stream-json 需要 --verbose；禁掉全部内置工具
        args.push("-p".into());
        args.extend(["--output-format".into(), "stream-json".into(), "--verbose".into()]);
        args.extend(["--permission-mode".into(), "default".into()]);
        args.extend([
            "--disallowedTools".into(),
            "Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,NotebookEdit,Task".into(),
        ]);
        if let Some(m) = model.as_deref().filter(|m| !m.trim().is_empty()) {
            args.extend(["--model".into(), m.trim().into()]);
        }
    } else {
        // codex exec：非交互执行；只读沙箱 + 不请求审批
        args.push("exec".into());
        args.extend(["--json".into()]);
        args.extend(["--sandbox".into(), "read-only".into()]);
        args.extend(["--ask-for-approval".into(), "never".into()]);
        if let Some(m) = model.as_deref().filter(|m| !m.trim().is_empty()) {
            args.extend(["-m".into(), m.trim().into()]);
        }
        args.push("-".into()); // 从 stdin 读 prompt
    }
    args
}

/// 从一行 JSON 里提取可显示的增量文本；解析不了就当纯文本返回。
fn extract_text(kind: &str, line: &str) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        // 非 JSON 行：CLI 直接吐的文本
        return Some(format!("{trimmed}\n"));
    };
    if kind == "claude" {
        // stream-json：assistant 消息里 content[].text；最终 result 事件里 result
        match v["type"].as_str() {
            Some("assistant") => {
                let parts = v["message"]["content"].as_array()?;
                let text: String = parts
                    .iter()
                    .filter(|p| p["type"] == "text")
                    .filter_map(|p| p["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("");
                (!text.is_empty()).then_some(text)
            }
            // stream_event 形式的细粒度增量
            Some("stream_event") => v["event"]["delta"]["text"].as_str().map(String::from),
            _ => None,
        }
    } else {
        // codex --json：事件流，取 agent 消息类事件的文本字段
        let t = v["type"].as_str().or_else(|| v["msg"]["type"].as_str()).unwrap_or("");
        if t.contains("agent_message_delta") || t.contains("agent_reasoning_delta") {
            return v["delta"]
                .as_str()
                .or_else(|| v["msg"]["delta"].as_str())
                .map(String::from);
        }
        if t.contains("agent_message") {
            return v["message"]
                .as_str()
                .or_else(|| v["msg"]["message"].as_str())
                .map(String::from);
        }
        None
    }
}

/// 调用 CLI 并把输出流式推给前端。
#[tauri::command]
pub fn cli_run(
    args: CliRunArgs,
    on_event: Channel<CliEvent>,
    state: tauri::State<'_, CliChildren>,
) -> Result<(), String> {
    let mut cmd = Command::new(&args.path);
    cmd.args(build_args(&args.kind, &args.model))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // 补全 PATH：CLI 自身常要调用 node/git 等
    if let Some(p) = login_shell_path() {
        cmd.env("PATH", p);
    }
    // 工作目录放数据目录：CLI 不该在用户项目里乱翻
    if let Ok(dir) = crate::data_dir() {
        let _ = std::fs::create_dir_all(&dir);
        cmd.current_dir(dir);
    }

    let mut child = cmd.spawn().map_err(|e| format!("启动 CLI 失败: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(args.prompt.as_bytes());
        // 必须关闭 stdin，CLI 才知道输入结束
        drop(stdin);
    }
    let stdout = child.stdout.take().ok_or("无法读取 CLI 输出")?;
    let stderr = child.stderr.take();

    // 存句柄供取消
    if let Ok(mut map) = state.0.lock() {
        map.insert(args.request_id.clone(), child);
    }

    let kind = args.kind.clone();
    let request_id = args.request_id.clone();
    let children = std::sync::Arc::new(());
    let _ = children;

    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            if let Some(text) = extract_text(&kind, &line) {
                let _ = on_event.send(CliEvent::Delta { text });
            }
        }
        // 进程结束：收集 stderr 供报错
        let mut err_text = String::new();
        if let Some(e) = stderr {
            let mut r = BufReader::new(e);
            let mut buf = String::new();
            while r.read_line(&mut buf).unwrap_or(0) > 0 {
                err_text.push_str(&buf);
                buf.clear();
                if err_text.len() > 4000 {
                    break;
                }
            }
        }
        let _ = on_event.send(if err_text.trim().is_empty() {
            CliEvent::Done { ok: true }
        } else {
            CliEvent::Error { message: err_text.trim().to_string() }
        });
        let _ = request_id;
    });
    Ok(())
}

/// 取消一次进行中的调用。
#[tauri::command]
pub fn cli_cancel(request_id: String, state: tauri::State<'_, CliChildren>) {
    if let Ok(mut map) = state.0.lock() {
        if let Some(mut child) = map.remove(&request_id) {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_claude_stream_json() {
        // 系统事件忽略，assistant 文本提取，未知类型忽略
        assert_eq!(extract_text("claude", r#"{"type":"system","subtype":"init"}"#), None);
        assert_eq!(
            extract_text(
                "claude",
                r#"{"type":"assistant","message":{"content":[{"type":"text","text":"你好"}]}}"#
            ),
            Some("你好".to_string())
        );
        assert_eq!(
            extract_text("claude", r#"{"type":"stream_event","event":{"delta":{"text":"增量"}}}"#),
            Some("增量".to_string())
        );
        // 非 JSON 行按纯文本透传（CLI 直接吐文字时不丢内容）
        assert_eq!(extract_text("claude", "plain line"), Some("plain line\n".to_string()));
        assert_eq!(extract_text("claude", "  "), None);
    }

    #[test]
    fn parses_codex_json_events() {
        assert_eq!(
            extract_text("codex", r#"{"type":"agent_message_delta","delta":"片段"}"#),
            Some("片段".to_string())
        );
        assert_eq!(
            extract_text("codex", r#"{"msg":{"type":"agent_message","message":"完整回答"}}"#),
            Some("完整回答".to_string())
        );
        assert_eq!(extract_text("codex", r#"{"type":"token_count","tokens":10}"#), None);
    }

    #[test]
    fn builds_text_only_args() {
        let claude = build_args("claude", &Some("sonnet".into()));
        assert!(claude.contains(&"-p".to_string()));
        assert!(claude.contains(&"stream-json".to_string()));
        assert!(claude.iter().any(|a| a.contains("Bash"))); // 禁用了内置工具
        assert!(claude.contains(&"sonnet".to_string()));

        let codex = build_args("codex", &None);
        assert_eq!(codex[0], "exec");
        assert!(codex.contains(&"read-only".to_string()));
        assert_eq!(codex.last().unwrap(), "-"); // stdin
    }
}

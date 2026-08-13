use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

const MAX_SKILL_FILE_BYTES: u64 = 512 * 1024;
const MAX_SKILL_BODY_CHARS: usize = 20_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SkillMetadata {
    name: String,
    description: String,
    enabled: bool,
    files: Vec<String>,
    updated_at: i64,
}

#[derive(Default, Serialize, Deserialize)]
struct SkillState {
    #[serde(default)]
    disabled: BTreeSet<String>,
}

fn root() -> Result<PathBuf, String> {
    let path = super::data_dir()?.join("skills");
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    Ok(path)
}

fn state_path() -> Result<PathBuf, String> {
    Ok(root()?.join(".screenmemo_skills_state.json"))
}

fn read_state() -> SkillState {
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

fn write_state(state: &SkillState) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?;
    write_private(&state_path()?, &bytes)
}

fn safe_name(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty()
        || value.len() > 80
        || !value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        || value == "."
        || value == ".."
    {
        return Err("Skill 名称只能包含字母、数字、点、短横线和下划线".into());
    }
    Ok(value.to_string())
}

fn safe_relative(value: &str) -> Result<PathBuf, String> {
    let path = Path::new(value.trim());
    if path.as_os_str().is_empty() || path.is_absolute() {
        return Err("Skill 文件路径无效".into());
    }
    for part in path.components() {
        if !matches!(part, Component::Normal(_)) {
            return Err("Skill 文件路径越界".into());
        }
    }
    Ok(path.to_path_buf())
}

fn frontmatter(content: &str) -> Result<(String, String, String), String> {
    let normalized = content.replace("\r\n", "\n");
    let mut lines = normalized.lines();
    if lines.next().map(str::trim) != Some("---") {
        return Err("SKILL.md 必须以 YAML frontmatter 开头".into());
    }
    let mut name = String::new();
    let mut description = String::new();
    let mut body_start = None;
    let mut offset = 4usize;
    for line in lines {
        if line.trim() == "---" {
            body_start = Some(offset + line.len());
            break;
        }
        if let Some((key, value)) = line.split_once(':') {
            let value = value
                .trim()
                .trim_matches(|c| c == '\'' || c == '"')
                .trim();
            match key.trim() {
                "name" => name = value.to_string(),
                "description" => description = value.to_string(),
                _ => {}
            }
        }
        offset += line.len() + 1;
    }
    let body_start = body_start.ok_or_else(|| "SKILL.md frontmatter 未结束".to_string())?;
    let name = safe_name(&name)?;
    if description.trim().is_empty() {
        return Err("SKILL.md 缺少 description".into());
    }
    let body = normalized
        .get(body_start..)
        .unwrap_or_default()
        .trim_start_matches('\n')
        .trim()
        .to_string();
    Ok((name, description.trim().to_string(), body))
}

fn list_files(dir: &Path) -> Vec<String> {
    fn visit(base: &Path, dir: &Path, out: &mut Vec<String>, depth: usize) {
        if depth > 8 || out.len() >= 100 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                visit(base, &path, out, depth + 1);
            } else if kind.is_file() {
                if let Ok(rel) = path.strip_prefix(base) {
                    out.push(rel.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }
    let mut files = Vec::new();
    visit(dir, dir, &mut files, 0);
    files.sort_by(|a, b| {
        if a == "SKILL.md" {
            std::cmp::Ordering::Less
        } else if b == "SKILL.md" {
            std::cmp::Ordering::Greater
        } else {
            a.to_lowercase().cmp(&b.to_lowercase())
        }
    });
    files
}

fn metadata_for(dir: &Path, disabled: &BTreeSet<String>) -> Option<SkillMetadata> {
    let skill_path = dir.join("SKILL.md");
    let raw = std::fs::read_to_string(&skill_path).ok()?;
    let (name, description, _) = frontmatter(&raw).ok()?;
    let updated_at = std::fs::metadata(skill_path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or_default();
    Some(SkillMetadata {
        enabled: !disabled.contains(&name),
        files: list_files(dir),
        name,
        description,
        updated_at,
    })
}

#[tauri::command]
pub(crate) fn list_ai_skills() -> Result<Vec<SkillMetadata>, String> {
    let root = root()?;
    let state = read_state();
    let mut out = Vec::new();
    for entry in std::fs::read_dir(root).map_err(|e| e.to_string())?.flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() && !kind.is_symlink() {
            if let Some(meta) = metadata_for(&entry.path(), &state.disabled) {
                out.push(meta);
            }
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

#[tauri::command]
pub(crate) fn save_ai_skill(content: String) -> Result<SkillMetadata, String> {
    if content.len() as u64 > MAX_SKILL_FILE_BYTES {
        return Err("SKILL.md 超过 512 KB".into());
    }
    let (name, _, _) = frontmatter(&content)?;
    let dir = root()?.join(&name);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    write_private(&dir.join("SKILL.md"), content.as_bytes())?;
    metadata_for(&dir, &read_state().disabled).ok_or_else(|| "Skill 保存后解析失败".into())
}

#[tauri::command]
pub(crate) fn set_ai_skill_enabled(name: String, enabled: bool) -> Result<(), String> {
    let name = safe_name(&name)?;
    if !root()?.join(&name).join("SKILL.md").is_file() {
        return Err("Skill 不存在".into());
    }
    let mut state = read_state();
    if enabled {
        state.disabled.remove(&name);
    } else {
        state.disabled.insert(name);
    }
    write_state(&state)
}

#[tauri::command]
pub(crate) fn delete_ai_skill(name: String) -> Result<(), String> {
    let name = safe_name(&name)?;
    let dir = root()?.join(&name);
    if dir.is_dir() {
        std::fs::remove_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let mut state = read_state();
    state.disabled.remove(&name);
    write_state(&state)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SkillContent {
    name: String,
    description: String,
    path: String,
    content: String,
    files: Vec<String>,
}

#[tauri::command]
pub(crate) fn read_ai_skill(name: String, path: Option<String>) -> Result<SkillContent, String> {
    let name = safe_name(&name)?;
    let dir = root()?.join(&name);
    let skill_raw = std::fs::read_to_string(dir.join("SKILL.md")).map_err(|_| "Skill 不存在".to_string())?;
    let (_, description, body) = frontmatter(&skill_raw)?;
    let requested = path.unwrap_or_default();
    let (shown_path, mut content) = if requested.trim().is_empty() || requested.trim() == "SKILL.md" {
        ("SKILL.md".to_string(), body)
    } else {
        let rel = safe_relative(&requested)?;
        let target = dir.join(&rel);
        let meta = std::fs::metadata(&target).map_err(|_| "Skill 文件不存在".to_string())?;
        if !meta.is_file() || meta.len() > MAX_SKILL_FILE_BYTES {
            return Err("Skill 文件不可读取或过大".into());
        }
        (
            rel.to_string_lossy().replace('\\', "/"),
            std::fs::read_to_string(target).map_err(|e| e.to_string())?,
        )
    };
    if content.chars().count() > MAX_SKILL_BODY_CHARS {
        content = content.chars().take(MAX_SKILL_BODY_CHARS).collect::<String>() + "\n…";
    }
    Ok(SkillContent {
        name,
        description,
        path: shown_path,
        content,
        files: list_files(&dir),
    })
}

#[tauri::command]
pub(crate) fn open_ai_skills_dir() -> Result<(), String> {
    let path = root()?;
    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .arg(path)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_skill_frontmatter_and_body() {
        let (name, description, body) = frontmatter(
            "---\nname: daily-review\ndescription: Review a day\n---\n# Steps\nDo it.",
        )
        .unwrap();
        assert_eq!(name, "daily-review");
        assert_eq!(description, "Review a day");
        assert_eq!(body, "# Steps\nDo it.");
    }

    #[test]
    fn rejects_parent_paths() {
        assert!(safe_relative("../secret").is_err());
        assert!(safe_relative("ok/file.md").is_ok());
    }
}

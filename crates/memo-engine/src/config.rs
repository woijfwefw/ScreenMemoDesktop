//! 采集规则：与壳进程共享 data_dir/config.json。
//! 被排除的应用在前台时，引擎直接跳过、不截屏（隐私优先：根本不产生数据）。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde::Deserialize;
use tracing::info;

#[derive(Deserialize, Default)]
struct CaptureConfig {
    #[serde(default)]
    excluded_apps: Vec<String>,
}

pub struct CaptureRules {
    path: PathBuf,
    mtime: Option<SystemTime>,
    excluded: HashSet<String>,
}

impl CaptureRules {
    pub fn new(data_dir: &Path) -> Self {
        let mut rules = Self {
            path: data_dir.join("config.json"),
            mtime: None,
            excluded: HashSet::new(),
        };
        rules.refresh();
        rules
    }

    /// 每个采集周期调用：配置文件变化时热重载（壳进程随时可改）。
    pub fn refresh(&mut self) {
        let mtime = std::fs::metadata(&self.path).and_then(|m| m.modified()).ok();
        if mtime == self.mtime {
            return;
        }
        self.mtime = mtime;
        let cfg: CaptureConfig = std::fs::read(&self.path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        self.excluded = cfg.excluded_apps.into_iter().collect();
        info!(excluded = self.excluded.len(), "采集规则已加载");
    }

    pub fn is_excluded(&self, app_id: Option<&str>) -> bool {
        app_id.map(|id| self.excluded.contains(id)).unwrap_or(false)
    }
}

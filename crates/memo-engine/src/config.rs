//! 采集规则：与壳进程共享 data_dir/config.json。
//! 被排除的应用在前台时，引擎直接跳过、不截屏（隐私优先：根本不产生数据）。
//! 除排除清单外，截屏间隔与去重阈值也走同一文件热重载——壳进程改完即生效。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde::Deserialize;
use tracing::{info, warn};

#[derive(Deserialize, Default)]
struct CaptureConfig {
    #[serde(default)]
    excluded_apps: Vec<String>,
    #[serde(default)]
    capture_interval_ms: Option<u64>,
    #[serde(default)]
    phash_threshold: Option<u32>,
    /// OCR 模型档位："server"（默认，最高精度）| "mobile"（轻量）。仅启动时读取。
    #[serde(default)]
    ocr_model: Option<String>,
}

pub struct CaptureRules {
    path: PathBuf,
    mtime: Option<SystemTime>,
    excluded: HashSet<String>,
    /// None = 未配置，调用方回退到环境变量/默认值
    pub capture_interval_ms: Option<u64>,
    pub phash_threshold: Option<u32>,
    pub ocr_model: Option<String>,
}

impl CaptureRules {
    pub fn new(data_dir: &Path) -> Self {
        let mut rules = Self {
            path: data_dir.join("config.json"),
            mtime: None,
            excluded: HashSet::new(),
            capture_interval_ms: None,
            phash_threshold: None,
            ocr_model: None,
        };
        rules.refresh();
        rules
    }

    /// 每个采集周期调用：配置文件变化时热重载（壳进程随时可改）。
    ///
    /// 失败即保守（fail-closed）：文件存在但读不到/解析不了时，沿用上一份规则
    /// 并在下个周期重试——绝不允许一次坏读把排除清单清空，导致隐私应用被误采集。
    pub fn refresh(&mut self) {
        let mtime = std::fs::metadata(&self.path).and_then(|m| m.modified()).ok();
        if mtime == self.mtime {
            return;
        }
        if mtime.is_none() {
            // 文件被删除：视为主动清空配置
            self.mtime = None;
            self.excluded = HashSet::new();
            self.capture_interval_ms = None;
            self.phash_threshold = None;
            self.ocr_model = None;
            info!("配置文件不存在，采集规则重置为默认");
            return;
        }
        let Some(cfg) = std::fs::read(&self.path)
            .ok()
            .and_then(|b| serde_json::from_slice::<CaptureConfig>(&b).ok())
        else {
            // mtime 不提交 → 下个周期重试（壳进程原子写入后这里应当极少发生）
            warn!("配置文件暂不可读或不可解析，沿用上一份采集规则");
            return;
        };
        self.mtime = mtime;
        self.excluded = cfg.excluded_apps.into_iter().collect();
        self.capture_interval_ms = cfg.capture_interval_ms;
        self.phash_threshold = cfg.phash_threshold;
        self.ocr_model = cfg.ocr_model;
        info!(
            excluded = self.excluded.len(),
            interval_ms = ?self.capture_interval_ms,
            phash = ?self.phash_threshold,
            "采集规则已加载"
        );
    }

    pub fn is_excluded(&self, app_id: Option<&str>) -> bool {
        app_id.map(|id| self.excluded.contains(id)).unwrap_or(false)
    }
}

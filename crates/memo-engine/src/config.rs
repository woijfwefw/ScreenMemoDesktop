//! 采集规则：与壳进程共享 data_dir/config.json。
//! 被排除的应用在前台时，引擎直接跳过、不截屏（隐私优先：根本不产生数据）。
//! 除排除清单外，截屏间隔与去重阈值也走同一文件热重载——壳进程改完即生效。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde::Deserialize;
use tracing::{info, warn};

/// 无论用户配置如何都不采集的系统/自身进程。登录窗口可能由系统返回进程名，
/// 也可能返回 bundle id，因此两种标识都要覆盖。
const BUILTIN_EXCLUDED_APP_IDS: &[&str] = &[
    "screenmemo-app",
    "com.fqyw.screenmemo.desktop",
    "ScreenMemoDesktop",
    "loginwindow",
    "com.apple.loginwindow",
];

fn is_builtin_excluded(id: &str) -> bool {
    BUILTIN_EXCLUDED_APP_IDS
        .iter()
        .any(|blocked| id.eq_ignore_ascii_case(blocked))
}

/// 截图编码设置（全局或按应用；对齐安卓端 image_format/use_target_size/target_size_kb）。
#[derive(serde::Deserialize, Clone, Copy, Debug, Default, PartialEq)]
pub struct EncodeSettings {
    /// "jpeg"（默认）| "png"（无损）
    #[serde(default)]
    pub image_format: Option<ImageFormat>,
    /// 1..=100，仅 jpeg 生效（未开目标大小时用）
    #[serde(default)]
    pub image_quality: Option<u8>,
    #[serde(default)]
    pub use_target_size: Option<bool>,
    /// 目标大小 KB（≥50，安卓端同款硬下限）
    #[serde(default)]
    pub target_size_kb: Option<u32>,
}

#[derive(serde::Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ImageFormat {
    /// 默认：未开目标大小时无损原图（体积约 PNG 一半），开目标大小时有损二分
    Webp,
    Jpeg,
    Png,
}

/// 单个应用的自定义（use_custom 是总闸：关闭时整体走全局；
/// 开启后逐字段回退——某字段没写仍用全局值。语义对齐安卓端 PerAppSettingsBridge）。
#[derive(serde::Deserialize, Clone, Copy, Debug, Default)]
pub struct AppOverride {
    #[serde(default)]
    pub use_custom: bool,
    #[serde(default)]
    pub capture_interval_ms: Option<u64>,
    #[serde(default, flatten)]
    pub encode: EncodeSettings,
}

#[derive(Deserialize, Default)]
struct CaptureConfig {
    #[serde(default)]
    excluded_apps: Vec<String>,
    #[serde(default)]
    capture_interval_ms: Option<u64>,
    #[serde(default)]
    phash_threshold: Option<u32>,
    /// OCR 模型档位：默认最高精度 | "mobile"（轻量）。仅启动时读取。
    #[serde(default)]
    ocr_model: Option<String>,
    /// 全局截图编码设置
    #[serde(default, flatten)]
    encode: EncodeSettings,
    /// 按应用自定义（key = bundle id）
    #[serde(default)]
    apps: std::collections::HashMap<String, AppOverride>,
}

pub struct CaptureRules {
    path: PathBuf,
    mtime: Option<SystemTime>,
    excluded: HashSet<String>,
    /// None = 未配置，调用方回退到环境变量/默认值
    pub capture_interval_ms: Option<u64>,
    pub phash_threshold: Option<u32>,
    pub ocr_model: Option<String>,
    encode: EncodeSettings,
    apps: std::collections::HashMap<String, AppOverride>,
}

/// 某个应用生效的编码参数（已完成全局回退，调用方直接用）。
#[derive(Clone, Copy, Debug)]
pub struct EffectiveEncode {
    pub format: ImageFormat,
    pub quality: u8,
    pub use_target_size: bool,
    pub target_size_kb: u32,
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
            encode: EncodeSettings::default(),
            apps: std::collections::HashMap::new(),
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
            self.encode = EncodeSettings::default();
            self.apps = std::collections::HashMap::new();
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
        self.encode = cfg.encode;
        self.apps = cfg.apps;
        info!(
            excluded = self.excluded.len(),
            interval_ms = ?self.capture_interval_ms,
            phash = ?self.phash_threshold,
            "采集规则已加载"
        );
    }

    pub fn is_excluded(&self, app_id: Option<&str>) -> bool {
        let Some(id) = app_id else { return false };
        // 内置排除自己和系统登录窗口：前者没有记录价值，后者涉及登录隐私。
        // dev 裸二进制、打包应用和系统进程都可能以进程名或 bundle id 出现。
        if is_builtin_excluded(id) {
            return true;
        }
        self.excluded.contains(id)
    }

    /// 应用生效的采集间隔：use_custom 且配置了间隔才覆盖，否则 None（走全局）。
    pub fn app_interval_ms(&self, app_id: Option<&str>) -> Option<u64> {
        let ov = app_id.and_then(|id| self.apps.get(id))?;
        if !ov.use_custom {
            return None;
        }
        ov.capture_interval_ms.map(|ms| ms.clamp(1000, 60_000))
    }

    /// 应用生效的编码参数：先全局回退默认值，再按 use_custom 逐字段覆盖。
    pub fn encode_for(&self, app_id: Option<&str>) -> EffectiveEncode {
        let g = &self.encode;
        let mut eff = EffectiveEncode {
            format: g.image_format.unwrap_or(ImageFormat::Webp),
            quality: g.image_quality.unwrap_or(82).clamp(1, 100),
            use_target_size: g.use_target_size.unwrap_or(false),
            target_size_kb: g.target_size_kb.unwrap_or(200).max(50),
        };
        if let Some(ov) = app_id.and_then(|id| self.apps.get(id)) {
            if ov.use_custom {
                let e = &ov.encode;
                if let Some(f) = e.image_format {
                    eff.format = f;
                }
                if let Some(q) = e.image_quality {
                    eff.quality = q.clamp(1, 100);
                }
                if let Some(t) = e.use_target_size {
                    eff.use_target_size = t;
                }
                if let Some(kb) = e.target_size_kb {
                    eff.target_size_kb = kb.max(50);
                }
            }
        }
        eff
    }
}

#[cfg(test)]
mod tests {
    use super::is_builtin_excluded;

    #[test]
    fn login_window_is_always_excluded_by_name_or_bundle_id() {
        assert!(is_builtin_excluded("loginwindow"));
        assert!(is_builtin_excluded("LoginWindow"));
        assert!(is_builtin_excluded("com.apple.loginwindow"));
        assert!(!is_builtin_excluded("com.example.login"));
    }
}

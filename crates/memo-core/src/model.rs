use serde::{Deserialize, Serialize};

/// 数据来源设备。互通模型：每台设备只写自己 `device_id` 下的记录，
/// 合并 = 按设备取并集，从设计上规避双向同步冲突。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Device {
    /// 稳定唯一 ID（首次启动生成，导入手机数据时沿用手机侧 ID）
    pub id: String,
    /// 展示名，如 “Wuko 的 MacBook” / “Xiaomi 15”
    pub name: String,
    /// android | windows | macos
    pub platform: String,
}

/// 一条截屏记录。与 ScreenMemo Android 端 schema 对齐（字段命名保持一致），
/// 桌面自采与手机导入共用此模型。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Screenshot {
    pub id: i64,
    pub device_id: String,
    /// Unix 毫秒时间戳
    pub captured_at: i64,
    /// 截图文件相对数据目录的路径（库中不存图片本体）
    pub file_path: String,
    /// 文件内容 SHA-256，同步/去重寻址用
    pub content_hash: String,
    /// 来源应用（桌面为前台进程名，手机为包名）
    pub app_id: Option<String>,
    /// 窗口标题（桌面独有，手机侧为空）
    pub window_title: Option<String>,
    /// OCR 全文（入 FTS5 索引）
    pub ocr_text: Option<String>,
}

//! memo-core：ScreenMemoDesktop 的共享核心库。
//!
//! 引擎（memo-engine）与 Tauri 壳（app/src-tauri）共同依赖这里的
//! 数据模型、存储层与采集/OCR 抽象，两个进程不直接共享内存，
//! 运行时通过 localhost HTTP/IPC 通信。

pub mod capture;
pub mod db;
pub mod model;
pub mod ocr;

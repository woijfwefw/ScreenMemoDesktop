//! 写 stdout：响应行（主线程）和事件行（托盘线程、提到可见区的线程）都只能走这里。
//!
//! - 整行加锁写完再 flush（C# 的 OutputLock），响应行和事件行不会交错。
//! - 父进程没了（管道断了，Windows 上是 ERROR_NO_DATA / ERROR_BROKEN_PIPE → BrokenPipe）时静默丢弃，和 C# 一样；
//!   不能用 println!，它在写失败时 panic。
//! - 编码：UTF-8、不带 BOM，行尾只有 `\n`。
use crate::protocol;
use std::io::Write;
use std::sync::Mutex;

/// 所有写 stdout 的地方共用的锁（std 的 StdoutLock 是可重入的，这里另加一把普通互斥锁，语义更直接）。
static OUTPUT: Mutex<()> = Mutex::new(());

/// 写一整行（`line` 不含换行）。任何写错误都忽略。
pub fn write_line(line: &str) {
    let _guard = OUTPUT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let stdout = std::io::stdout();
    let mut handle = stdout.lock();
    write_line_to(&mut handle, line);
}

/// 发一个事件 `{"event":"indicator","action":<action>}`（C# 的 Emit / TryEmit；写失败一样静默）。
/// action 现有的取值：open、stop（菜单 / 通知点击）、notice-shown、notice-unavailable（开机通知）、
/// promoted、promote-unavailable（提到可见区）。
pub fn emit_event(action: &str) {
    write_line(&protocol::event_line(action));
}

/// 把一行写进 writer 并 flush；错误（包括 BrokenPipe）一律忽略。单独拿出来是为了能用假的 writer 测。
pub fn write_line_to<W: Write>(writer: &mut W, line: &str) {
    // 一次写完整行（含换行），不让 LineWriter 把行拆成两次系统调用
    let mut buffer = Vec::with_capacity(line.len() + 1);
    buffer.extend_from_slice(line.as_bytes());
    buffer.push(b'\n');
    let _ = writer.write_all(&buffer);
    let _ = writer.flush();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{self, ErrorKind};

    struct Broken {
        attempts: usize,
    }

    impl Write for Broken {
        fn write(&mut self, _buffer: &[u8]) -> io::Result<usize> {
            self.attempts += 1;
            Err(io::Error::new(ErrorKind::BrokenPipe, "pipe closed"))
        }
        fn flush(&mut self) -> io::Result<()> {
            Err(io::Error::new(ErrorKind::BrokenPipe, "pipe closed"))
        }
    }

    #[test]
    fn broken_pipe_is_ignored() {
        let mut writer = Broken { attempts: 0 };
        write_line_to(&mut writer, "{\"id\":1,\"result\":true}");
        write_line_to(&mut writer, "{\"id\":2,\"result\":true}");
        assert_eq!(writer.attempts, 2);
    }

    #[test]
    fn writes_whole_line_with_newline() {
        let mut buffer = Vec::new();
        write_line_to(&mut buffer, "{\"id\":\"中\",\"result\":true}");
        assert_eq!(buffer, "{\"id\":\"中\",\"result\":true}\n".as_bytes());
    }
}

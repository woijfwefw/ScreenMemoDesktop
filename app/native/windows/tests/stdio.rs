//! 黑盒：拉起编好的 screenmemo-native.exe，走真实的管道（和 native.ts 一样），只发不碰系统的请求。
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const EXE: &str = env!("CARGO_BIN_EXE_screenmemo-native");

/// 发一段原始字节、关 stdin，收齐 stdout / stderr / 退出码。
fn run(input: &[u8]) -> (String, String, Option<i32>) {
    let mut child = Command::new(EXE).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().expect("spawn helper");
    let mut stdin = child.stdin.take().expect("stdin");
    stdin.write_all(input).expect("write requests");
    drop(stdin);
    let output = wait_with_timeout(child, Duration::from_secs(20));
    (String::from_utf8(output.stdout).expect("stdout is UTF-8"), String::from_utf8_lossy(&output.stderr).into_owned(), output.status.code())
}

fn wait_with_timeout(mut child: std::process::Child, timeout: Duration) -> std::process::Output {
    let started = Instant::now();
    loop {
        if child.try_wait().expect("try_wait").is_some() {
            return child.wait_with_output().expect("output");
        }
        if started.elapsed() > timeout {
            let _ = child.kill();
            panic!("helper did not exit within {timeout:?}");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn utf8_requests_responses_and_clean_exit() {
    let input = "{\"id\":\"请求-1\",\"operation\":\"nope\"}\nnot json\n{\"id\":3,\"operation\":\"showIndicator\",\"args\":{}}\n\
                 {\"id\":4,\"operation\":\"visionRecognize\"}\n{\"id\":5,\"operation\":\"hideIndicator\"}\n";
    let (stdout, stderr, code) = run(input.as_bytes());
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(
        lines,
        [
            r#"{"id":"请求-1","error":"Unknown native operation: nope"}"#,
            r#"{"id":null,"error":"Invalid JSON primitive: not."}"#,
            r#"{"id":3,"error":"A stop label is required."}"#,
            r#"{"id":4,"error":"Vision OCR is only available on macOS."}"#,
            r#"{"id":5,"result":true}"#,
        ]
    );
    assert!(stdout.ends_with('\n') && !stdout.contains('\r'), "lines end with \\n only");
    assert_eq!(stderr, "");
    assert_eq!(code, Some(0));
}

#[test]
fn line_endings_and_invalid_utf8_follow_stream_reader() {
    let mut input = Vec::new();
    input.extend_from_slice(b"{\"id\":1,\"operation\":\"nope\"}\r{\"id\":2,\"operation\":\"nope\"}\r\n\n");
    input.extend_from_slice(b"{\"id\":\"\xff\xfeA\",\"operation\":\"nope\"}\n");
    input.extend_from_slice(b"{\"id\":9,\"operation\":\"nope\"}");
    let (stdout, _, code) = run(&input);
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(
        lines,
        [
            r#"{"id":1,"error":"Unknown native operation: nope"}"#,
            r#"{"id":2,"error":"Unknown native operation: nope"}"#,
            r#"{"id":null,"error":"Object reference not set to an instance of an object."}"#,
            "{\"id\":\"\u{FFFD}\u{FFFD}A\",\"error\":\"Unknown native operation: nope\"}",
            r#"{"id":9,"error":"Unknown native operation: nope"}"#,
        ]
    );
    assert_eq!(code, Some(0));
}

#[test]
fn closed_stdout_is_ignored() {
    let mut child = Command::new(EXE).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().expect("spawn helper");
    // 父进程不读了：关掉读端，助手之后的写入都是 BrokenPipe
    drop(child.stdout.take());
    let mut stdin = child.stdin.take().expect("stdin");
    for index in 0..200 {
        let _ = writeln!(stdin, "{{\"id\":{index},\"operation\":\"nope\"}}");
    }
    drop(stdin);
    let mut stderr = child.stderr.take().expect("stderr");
    let output = wait_with_timeout(child, Duration::from_secs(20));
    let mut text = String::new();
    let _ = stderr.read_to_string(&mut text);
    assert_eq!(output.status.code(), Some(0), "exits normally, stderr: {text}");
    assert_eq!(text, "", "no panic on a closed stdout");
}

#[test]
fn empty_input_exits_immediately() {
    let (stdout, stderr, code) = run(b"");
    assert_eq!((stdout.as_str(), stderr.as_str(), code), ("", "", Some(0)));
}

#[test]
fn capture_rejects_bad_raw_targets_before_touching_the_screen() {
    // 坏的 raw 参数一律回错（不截屏、不写文件）；文案带 "raw capture"，引擎据此回退 PNG
    let input = concat!(
        r#"{"id":1,"operation":"capture","args":{"raw":true}}"#,
        "\n",
        r#"{"id":2,"operation":"capture","args":{"raw":{}}}"#,
        "\n",
        r#"{"id":3,"operation":"capture","args":{"raw":{"path":"relative\\frame.raw"}}}"#,
        "\n",
        r#"{"id":4,"operation":"capture","args":{"raw":{"path":"C:\\Windows\\notepad.exe"}}}"#,
        "\n",
        r#"{"id":5,"operation":"capture","args":{"raw":{"path":"C:\\tmp\\..\\frame.raw"}}}"#,
        "\n",
        r#"{"id":6,"operation":"capture","args":{"raw":{"path":"\\\\server\\share\\frame.raw"}}}"#,
        "\n",
    );
    let (stdout, stderr, code) = run(input.as_bytes());
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(
        lines,
        [
            r#"{"id":1,"error":"The raw capture target must be an object with an absolute path."}"#,
            r#"{"id":2,"error":"The raw capture target must be an object with an absolute path."}"#,
            r#"{"id":3,"error":"Invalid raw capture path (not an absolute local path)."}"#,
            r#"{"id":4,"error":"Invalid raw capture path (file name must end with .raw)."}"#,
            r#"{"id":5,"error":"Invalid raw capture path (empty, \u0027.\u0027 or \u0027..\u0027 segment)."}"#,
            r#"{"id":6,"error":"Invalid raw capture path (not an absolute local path)."}"#,
        ]
    );
    assert_eq!((stderr.as_str(), code), ("", Some(0)));
}

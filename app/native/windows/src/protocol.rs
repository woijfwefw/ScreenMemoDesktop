//! 请求 / 响应协议，逐项复刻 C# 版（ScreenMemoNative.cs 第 110-208 行）。
//!
//! C# 版用 `StreamReader.ReadLine` 读行、`JavaScriptSerializer` 解析请求和序列化响应，这里照它们的规则来：
//! - 读行（[`LineReader`]）：`\n`、`\r`、`\r\n` 都是行尾（单独的 `\r` 也会切出一行）；空行照样是一个请求（回错误）；
//!   非法 UTF-8 替换成 U+FFFD（`from_utf8_lossy`；个别非法序列替换出的 U+FFFD 个数和 .NET Framework 不同，Node 不会发非法 UTF-8）；
//!   不去 BOM（C# 用的 `UTF8Encoding(false)` 也不去，BOM 开头的行是坏 JSON）。
//! - 解析（[`deserialize`]）：`JavaScriptObjectDeserializer` 的移植。和标准 JSON 的差别都照搬：单引号字符串、不带引号的键、
//!   `01`、`NaN`、`"\/Date(…)\/"`；数字按 Int32 → Int64 → Decimal → Double 归类（`1e3` 回显成 `1000`、`-0` 回显成 `0`）；
//!   孤立代理项替换成 U+FFFD；嵌套最多 100 层（RecursionLimit）；带 "__type" 键的对象报错（C# 要按类型转换）。
//!   这些都对照 C# 基线实测过（scratchpad 的 helper-parity/protocol.jsonl）。
//! - 错误文案：C# 里这些是 .NET 的异常消息，随系统的 .NET 语言包本地化（中文系统上是中文）。这里固定用 .NET 的英文原文，
//!   格式（含 `(位置): 原文` 的后缀）一致。ScreenMemo 自己的文案（Unknown native operation 等）逐字相同。
//! - 响应（[`respond`]）：`{"id":…,"result":…}` / `{"id":…,"error":…}`，id 按 C# 的格式原样回（坏 JSON、缺 id 时是 null；
//!   缺 operation 时已经取到 id）；字符串按 `HttpUtility.JavaScriptStringEncode` 转义（`<>&'` 等写成 `\u003c`）。
use serde_json::{Map, Number, Value};
use std::collections::VecDeque;
use std::fmt::Write as _;
use std::io::BufRead;

/// 请求的 args：C# 里是 `args as Dictionary<string, object> ?? new Dictionary<string, object>()`，所以总是一个对象
/// （不是对象时为空）。键的顺序保持请求里的顺序。
pub type Args = Map<String, Value>;

/// 一个操作的结果。
pub enum Reply {
    /// 普通结果，按 C# 的规则序列化
    Value(Value),
    /// 已经拼好的 JSON 片段（例如截图：几 MB 的 base64 不再经过一遍序列化）。调用方保证它是合法 JSON，
    /// 并且字符串里需要转义的字符已经按 C# 的规则转义过（base64、数字不需要）
    RawJson(String),
}

/// 操作分发：operation 为 None 对应 C# 的 `(string)null`（请求里 "operation": null）。
pub type Handler<'a> = dyn FnMut(Option<&str>, &Args) -> Result<Reply, String> + 'a;

// ───────────────────────────── 读行 ─────────────────────────────

/// 按 `StreamReader.ReadLine` 的规则从字节流里读行。
pub struct LineReader<R> {
    input: R,
    pending: VecDeque<String>,
    done: bool,
}

impl<R: BufRead> LineReader<R> {
    pub fn new(input: R) -> Self {
        LineReader { input, pending: VecDeque::new(), done: false }
    }
}

impl<R: BufRead> Iterator for LineReader<R> {
    type Item = String;

    fn next(&mut self) -> Option<String> {
        loop {
            if let Some(line) = self.pending.pop_front() {
                return Some(line);
            }
            if self.done {
                return None;
            }
            let mut chunk = Vec::new();
            // read_until 自己处理 Interrupted；其他读错误（管道异常）当成输入结束
            match self.input.read_until(b'\n', &mut chunk) {
                Ok(0) => self.done = true,
                Ok(_) => split_chunk(&chunk, &mut self.pending),
                Err(_) => {
                    self.done = true;
                    if !chunk.is_empty() {
                        split_chunk(&chunk, &mut self.pending);
                    }
                }
            }
        }
    }
}

/// 一段以 `\n` 结尾（或输入结束前最后一段不带 `\n`）的字节切成行：`\r\n` 是一个行尾，其余单独的 `\r` 各是一个行尾。
fn split_chunk(chunk: &[u8], lines: &mut VecDeque<String>) {
    let mut body = chunk;
    let terminated = body.last() == Some(&b'\n');
    if terminated {
        body = &body[..body.len() - 1];
        if body.last() == Some(&b'\r') {
            body = &body[..body.len() - 1];
        }
    }
    let mut parts: Vec<&[u8]> = body.split(|&byte| byte == b'\r').collect();
    // 输入在 \r 之后结束：那一行已经结束了，后面没有新的一行
    if !terminated && parts.len() > 1 && parts.last().is_some_and(|part| part.is_empty()) {
        parts.pop();
    }
    for part in parts {
        lines.push_back(String::from_utf8_lossy(part).into_owned());
    }
}

// ───────────────────────────── 值 ─────────────────────────────

/// `JavaScriptSerializer` 反序列化出的值。保留 C# 的数值类别，id 回显时按 C# 的格式写回。
#[derive(Clone, Debug, PartialEq)]
pub enum CsValue {
    Null,
    Bool(bool),
    Int32(i32),
    Int64(i64),
    /// System.Decimal，存的是它 `ToString()` 的文本（保留小数位数，例如 1.50）
    Decimal(String),
    Double(f64),
    /// `"\/Date(毫秒)\/"` 解析出的 DateTime（UTC），存 .NET 的 Ticks
    Date(i64),
    Str(String),
    Array(Vec<CsValue>),
    /// Dictionary<string, object>：键唯一，重复的键后者覆盖值、位置不变
    Object(Vec<(String, CsValue)>),
}

impl CsValue {
    /// 异常消息里用的 .NET 类型名。
    fn type_name(&self) -> &'static str {
        match self {
            CsValue::Null => "null",
            CsValue::Bool(_) => "System.Boolean",
            CsValue::Int32(_) => "System.Int32",
            CsValue::Int64(_) => "System.Int64",
            CsValue::Decimal(_) => "System.Decimal",
            CsValue::Double(_) => "System.Double",
            CsValue::Date(_) => "System.DateTime",
            CsValue::Str(_) => "System.String",
            CsValue::Array(_) => "System.Collections.ArrayList",
            CsValue::Object(_) => "System.Collections.Generic.Dictionary`2[System.String,System.Object]",
        }
    }

    fn get(&self, key: &str) -> Option<&CsValue> {
        match self {
            CsValue::Object(entries) => entries.iter().find(|(name, _)| name == key).map(|(_, value)| value),
            _ => None,
        }
    }

    /// 转成操作函数拿到的 serde_json 值。C# 里操作只用 `as string` / `is bool` / `as Dictionary`，
    /// DateTime 对它们都不成立，等同于 null。
    fn to_json(&self) -> Value {
        match self {
            CsValue::Null | CsValue::Date(_) => Value::Null,
            CsValue::Bool(value) => Value::Bool(*value),
            CsValue::Int32(value) => Value::from(*value),
            CsValue::Int64(value) => Value::from(*value),
            CsValue::Decimal(text) => text.parse::<f64>().ok().and_then(Number::from_f64).map_or(Value::Null, Value::Number),
            CsValue::Double(value) => Number::from_f64(*value).map_or(Value::Null, Value::Number),
            CsValue::Str(text) => Value::String(text.clone()),
            CsValue::Array(items) => Value::Array(items.iter().map(CsValue::to_json).collect()),
            CsValue::Object(entries) => Value::Object(entries.iter().map(|(key, value)| (key.clone(), value.to_json())).collect()),
        }
    }
}

// ───────────────────────────── .NET 的异常消息（英文原文） ─────────────────────────────

pub const KEY_NOT_FOUND: &str = "The given key was not present in the dictionary.";
pub const NULL_REFERENCE: &str = "Object reference not set to an instance of an object.";
const DICTIONARY_TYPE: &str = "System.Collections.Generic.Dictionary`2[System.String,System.Object]";
const DICTIONARY_FULL_NAME: &str = "System.Collections.Generic.Dictionary`2[[System.String, mscorlib, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089],[System.Object, mscorlib, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089]]";
const JSON_ILLEGAL_PRIMITIVE: &str = "Invalid JSON primitive: ";
const JSON_DEPTH_LIMIT_EXCEEDED: &str = "RecursionLimit exceeded.";
const JSON_EXPECTED_OPEN_BRACE: &str = "Invalid object passed in, '{' expected.";
const JSON_INVALID_MEMBER_NAME: &str = "Invalid object passed in, member name expected.";
const JSON_INVALID_OBJECT: &str = "Invalid object passed in, ':' or '}' expected.";
const JSON_INVALID_ARRAY_START: &str = "Invalid array passed in, '[' expected.";
const JSON_INVALID_ARRAY_EXPECT_COMMA: &str = "Invalid array passed in, ',' expected.";
const JSON_INVALID_ARRAY_EXTRA_COMMA: &str = "Invalid array passed in, extra trailing ','.";
const JSON_INVALID_ARRAY_END: &str = "Invalid array passed in, ']' expected.";
const JSON_STRING_NOT_QUOTED: &str = "Invalid string passed in, '\"' expected.";
const JSON_UNTERMINATED_STRING: &str = "Unterminated string passed in.";
const JSON_BAD_ESCAPE: &str = "Unrecognized escape sequence.";
/// `int.Parse(null, …)`：`\u` 后面不足 4 个字符
const ARGUMENT_NULL_STRING: &str = "Value cannot be null.\r\nParameter name: String";
/// `int.Parse("zz", HexNumber)`
const FORMAT_EXCEPTION: &str = "Input string was not in a correct format.";
/// 对象里有 "__type" 键：ObjectConverter.ConvertObjectToType(dict, null, …)
const ARGUMENT_NULL_TYPE: &str = "Value cannot be null.\r\nParameter name: type";
const SERVER_TYPE_FIELD: &str = "__type";
/// JavaScriptSerializer.RecursionLimit 的默认值（id 里嵌套 99 层数组就超了：外层对象算一层）
const DEPTH_LIMIT: usize = 100;
const DATE_TICKS_RANGE: &str = "Ticks must be between DateTime.MinValue.Ticks and DateTime.MaxValue.Ticks.\r\nParameter name: ticks";
/// 1970-01-01 的 .NET Ticks
const EPOCH_TICKS: i64 = 621_355_968_000_000_000;
const MAX_TICKS: i64 = 3_155_378_975_999_999_999;

// ───────────────────────────── 解析 ─────────────────────────────

/// `JavaScriptObjectDeserializer.BasicDeserialize`：整行解析成一个值，后面还有非空白字符就是坏 JSON。
pub fn deserialize(input: &str) -> Result<CsValue, String> {
    let units: Vec<u16> = input.encode_utf16().collect();
    let mut parser = Parser { s: &units, index: 0 };
    let value = parser.deserialize_internal(0)?;
    if parser.next_non_empty().is_some() {
        return Err(format!("{JSON_ILLEGAL_PRIMITIVE}{}.", parser.rest()));
    }
    Ok(value)
}

struct Parser<'a> {
    s: &'a [u16],
    index: usize,
}

const fn unit(c: char) -> u16 {
    c as u16
}

/// Char.IsWhiteSpace（代理项不是空白）
fn is_white_space(c: u16) -> bool {
    char::from_u32(c as u32).is_some_and(char::is_whitespace)
}

/// Char.IsLetterOrDigit 的近似（ASCII 完全一致；代理项不算）
fn is_letter_or_digit(c: u16) -> bool {
    char::from_u32(c as u32).is_some_and(char::is_alphanumeric)
}

impl Parser<'_> {
    fn next_non_empty(&mut self) -> Option<u16> {
        while self.index < self.s.len() {
            let c = self.s[self.index];
            self.index += 1;
            if !is_white_space(c) {
                return Some(c);
            }
        }
        None
    }

    fn move_next(&mut self) -> Option<u16> {
        let c = self.s.get(self.index).copied()?;
        self.index += 1;
        Some(c)
    }

    fn move_prev(&mut self) {
        if self.index > 0 {
            self.index -= 1;
        }
    }

    /// JavaScriptString.ToString()：当前位置之后的部分
    fn rest(&self) -> String {
        String::from_utf16_lossy(&self.s[self.index.min(self.s.len())..])
    }

    /// JavaScriptString.GetDebugString：`消息 (位置): 整个输入`
    fn error(&self, message: &str) -> String {
        format!("{message} ({}): {}", self.index, String::from_utf16_lossy(self.s))
    }

    fn deserialize_internal(&mut self, depth: usize) -> Result<CsValue, String> {
        let depth = depth + 1;
        if depth > DEPTH_LIMIT {
            return Err(self.error(JSON_DEPTH_LIMIT_EXCEEDED));
        }
        let Some(c) = self.next_non_empty() else { return Ok(CsValue::Null) };
        self.move_prev();
        if self.next_is_date_time() {
            return self.deserialize_date_time();
        }
        if c == unit('{') {
            let entries = self.deserialize_dictionary(depth)?;
            // 带 __type 的对象：C# 要按类型转换，没有类型解析器，抛 ArgumentNullException("type")
            if entries.iter().any(|(key, _)| key == SERVER_TYPE_FIELD) {
                return Err(ARGUMENT_NULL_TYPE.into());
            }
            return Ok(CsValue::Object(entries));
        }
        if c == unit('[') {
            return self.deserialize_list(depth).map(CsValue::Array);
        }
        if c == unit('"') || c == unit('\'') {
            return self.deserialize_string().map(CsValue::Str);
        }
        self.deserialize_primitive()
    }

    fn deserialize_dictionary(&mut self, depth: usize) -> Result<Vec<(String, CsValue)>, String> {
        if self.move_next() != Some(unit('{')) {
            return Err(self.error(JSON_EXPECTED_OPEN_BRACE));
        }
        let mut dictionary: Option<Vec<(String, CsValue)>> = None;
        let mut c;
        loop {
            c = self.next_non_empty();
            let Some(current) = c else { break };
            self.move_prev();
            if current == unit(':') {
                return Err(self.error(JSON_INVALID_MEMBER_NAME));
            }
            let mut member: Option<String> = None;
            if current != unit('}') {
                member = self.deserialize_member_name()?;
                if self.next_non_empty() != Some(unit(':')) {
                    return Err(self.error(JSON_INVALID_OBJECT));
                }
            }
            if dictionary.is_none() {
                dictionary = Some(Vec::new());
                // {} 到这里就结束了
                if member.is_none() {
                    c = self.next_non_empty();
                    break;
                }
            }
            let entries = dictionary.as_mut().expect("created above");
            let value = self.deserialize_internal(depth)?;
            // C# 的 dictionary[null] 会抛 ArgumentNullException；能走到这里的 null 键前面的值一定解析失败了
            let Some(name) = member else { return Err("Value cannot be null.\r\nParameter name: key".into()) };
            match entries.iter_mut().find(|(key, _)| *key == name) {
                Some(entry) => entry.1 = value,
                None => entries.push((name, value)),
            }
            c = self.next_non_empty();
            if c == Some(unit('}')) {
                break;
            }
            if c != Some(unit(',')) {
                return Err(self.error(JSON_INVALID_OBJECT));
            }
        }
        if c != Some(unit('}')) {
            return Err(self.error(JSON_INVALID_OBJECT));
        }
        Ok(dictionary.unwrap_or_default())
    }

    fn deserialize_member_name(&mut self) -> Result<Option<String>, String> {
        let Some(c) = self.next_non_empty() else { return Ok(None) };
        self.move_prev();
        if c == unit('"') || c == unit('\'') {
            return self.deserialize_string().map(Some);
        }
        Ok(Some(self.deserialize_primitive_token()))
    }

    fn deserialize_list(&mut self, depth: usize) -> Result<Vec<CsValue>, String> {
        if self.move_next() != Some(unit('[')) {
            return Err(self.error(JSON_INVALID_ARRAY_START));
        }
        let mut list = Vec::new();
        let mut expect_more = false;
        let mut c;
        loop {
            c = self.next_non_empty();
            if c.is_none() || c == Some(unit(']')) {
                break;
            }
            self.move_prev();
            list.push(self.deserialize_internal(depth)?);
            expect_more = false;
            c = self.next_non_empty();
            if c == Some(unit(']')) {
                break;
            }
            expect_more = true;
            if c != Some(unit(',')) {
                return Err(self.error(JSON_INVALID_ARRAY_EXPECT_COMMA));
            }
        }
        if expect_more {
            return Err(self.error(JSON_INVALID_ARRAY_EXTRA_COMMA));
        }
        if c != Some(unit(']')) {
            return Err(self.error(JSON_INVALID_ARRAY_END));
        }
        Ok(list)
    }

    fn deserialize_string(&mut self) -> Result<String, String> {
        let quote = match self.move_next() {
            Some(c) if c == unit('\'') || c == unit('"') => c,
            _ => return Err(self.error(JSON_STRING_NOT_QUOTED)),
        };
        let mut text: Vec<u16> = Vec::new();
        let mut escaped = false;
        loop {
            let Some(c) = self.move_next() else { return Err(self.error(JSON_UNTERMINATED_STRING)) };
            if c == unit('\\') {
                if escaped {
                    text.push(c);
                    escaped = false;
                } else {
                    escaped = true;
                }
                continue;
            }
            if escaped {
                self.append_escaped(c, &mut text)?;
                escaped = false;
            } else if c == quote {
                // 孤立的代理项在这里换成 U+FFFD（C# 留在字符串里，写 stdout 时 UTF-8 编码器同样换成 U+FFFD）
                return Ok(String::from_utf16_lossy(&text));
            } else {
                text.push(c);
            }
        }
    }

    fn append_escaped(&mut self, c: u16, text: &mut Vec<u16>) -> Result<(), String> {
        let mapped = match char::from_u32(c as u32) {
            Some('"' | '\'' | '/') => c,
            Some('b') => 0x08,
            Some('f') => 0x0C,
            Some('n') => 0x0A,
            Some('r') => 0x0D,
            Some('t') => 0x09,
            Some('u') => {
                if self.index + 4 > self.s.len() {
                    return Err(ARGUMENT_NULL_STRING.into());
                }
                let digits = String::from_utf16_lossy(&self.s[self.index..self.index + 4]);
                self.index += 4;
                parse_hex_number(&digits).ok_or_else(|| FORMAT_EXCEPTION.to_string())?
            }
            _ => return Err(self.error(JSON_BAD_ESCAPE)),
        };
        text.push(mapped);
        Ok(())
    }

    fn deserialize_primitive_token(&mut self) -> String {
        let mut token = Vec::new();
        while let Some(c) = self.move_next() {
            if is_letter_or_digit(c) || c == unit('.') || c == unit('-') || c == unit('_') || c == unit('+') {
                token.push(c);
            } else {
                self.move_prev();
                break;
            }
        }
        String::from_utf16_lossy(&token)
    }

    fn deserialize_primitive(&mut self) -> Result<CsValue, String> {
        let input = self.deserialize_primitive_token();
        match input.as_str() {
            "null" => return Ok(CsValue::Null),
            "true" => return Ok(CsValue::Bool(true)),
            "false" => return Ok(CsValue::Bool(false)),
            _ => {}
        }
        let has_decimal_point = input.contains('.');
        let has_exponent = input.contains(['e', 'E']);
        if !has_exponent {
            if !has_decimal_point {
                if let Some(value) = parse_integer(&input) {
                    return Ok(match i32::try_from(value) {
                        Ok(small) => CsValue::Int32(small),
                        Err(_) => CsValue::Int64(value),
                    });
                }
            }
            if let Some(text) = parse_decimal(&input) {
                return Ok(CsValue::Decimal(text));
            }
        }
        if let Some(value) = parse_double(&input) {
            return Ok(CsValue::Double(value));
        }
        Err(format!("{JSON_ILLEGAL_PRIMITIVE}{input}."))
    }

    fn next_is_date_time(&self) -> bool {
        const PREFIX: &str = "\"\\/Date(";
        let prefix: Vec<u16> = PREFIX.encode_utf16().collect();
        self.s.get(self.index..self.index + prefix.len()) == Some(&prefix[..])
    }

    /// `"\/Date(毫秒[时区])\/"` → DateTime；毫秒解析不了（溢出）就当普通字符串。
    fn deserialize_date_time(&mut self) -> Result<CsValue, String> {
        let rest = &self.s[self.index..];
        let matched = match_date(rest);
        if let Some((length, millis)) = matched {
            self.index += length;
            let ticks = millis.wrapping_mul(10_000).wrapping_add(EPOCH_TICKS);
            if !(0..=MAX_TICKS).contains(&ticks) {
                return Err(DATE_TICKS_RANGE.into());
            }
            return Ok(CsValue::Date(ticks));
        }
        self.deserialize_string().map(CsValue::Str)
    }
}

/// 正则 `^"\\/Date\((?<ticks>-?[0-9]+)(?:[a-zA-Z]|(?:\+|-)[0-9]{4})?\)\\/"`：返回匹配长度和毫秒数（long.TryParse 失败返回 None）。
fn match_date(s: &[u16]) -> Option<(usize, i64)> {
    let text: String = s.iter().map(|&c| char::from_u32(c as u32).unwrap_or('\u{FFFD}')).collect();
    let body = text.strip_prefix("\"\\/Date(")?;
    let bytes = body.as_bytes();
    let mut position = 0;
    if bytes.first() == Some(&b'-') {
        position += 1;
    }
    let digits_start = position;
    while bytes.get(position).is_some_and(u8::is_ascii_digit) {
        position += 1;
    }
    if position == digits_start {
        return None;
    }
    let ticks = &body[..position];
    match bytes.get(position) {
        Some(c) if c.is_ascii_alphabetic() => position += 1,
        Some(b'+' | b'-') if bytes.get(position + 1..position + 5).is_some_and(|zone| zone.iter().all(u8::is_ascii_digit)) => position += 5,
        _ => {}
    }
    if !body[position..].starts_with(")\\/\"") {
        return None;
    }
    position += 4;
    let millis = ticks.parse::<i64>().ok()?;
    // 匹配内容都是 ASCII：字节数就是 UTF-16 单元数
    Some(("\"\\/Date(".len() + position, millis))
}

/// int.Parse(s, NumberStyles.HexNumber)：前后可有空白，十六进制数字，结果按 char 截断（4 位最多 0xFFFF）。
fn parse_hex_number(text: &str) -> Option<u16> {
    let trimmed = text.trim_matches(is_number_white);
    if trimmed.is_empty() || !trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    u32::from_str_radix(trimmed, 16).ok().map(|value| value as u16)
}

/// .NET 数字解析认的空白：空格和 \t \n \v \f \r
fn is_number_white(c: char) -> bool {
    c == ' ' || ('\u{9}'..='\u{d}').contains(&c)
}

/// Int64.TryParse(s, NumberStyles.Integer)（Int32 是否装得下由调用方判断）：可选前导符号 + ASCII 数字。
fn parse_integer(text: &str) -> Option<i64> {
    let (negative, digits) = match text.as_bytes().first() {
        Some(b'-') => (true, &text[1..]),
        Some(b'+') => (false, &text[1..]),
        _ => (false, text),
    };
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let magnitude: i128 = digits.bytes().try_fold(0i128, |acc, b| acc.checked_mul(10)?.checked_add((b - b'0') as i128))?;
    let value = if negative { -magnitude } else { magnitude };
    i64::try_from(value).ok()
}

/// Decimal.TryParse(s, NumberStyles.Number)：前导或尾随符号（只能有一个）、小数点；返回 decimal.ToString() 的文本。
/// 超过 28 位小数或 96 位尾数时按 .NET 的方式（看第一个舍去的数字，五入）减少小数位；整数部分装不下返回 None。
fn parse_decimal(text: &str) -> Option<String> {
    let mut body = text;
    let mut negative = false;
    if let Some(rest) = body.strip_prefix('-') {
        negative = true;
        body = rest;
    } else if let Some(rest) = body.strip_prefix('+') {
        body = rest;
    }
    let had_leading_sign = body.len() != text.len();
    if let Some(rest) = body.strip_suffix('-') {
        if had_leading_sign {
            return None;
        }
        negative = true;
        body = rest;
    } else if let Some(rest) = body.strip_suffix('+') {
        if had_leading_sign {
            return None;
        }
        body = rest;
    }
    let (integer, fraction) = match body.split_once('.') {
        Some((integer, fraction)) => (integer, fraction),
        None => (body, ""),
    };
    let all_digits = |part: &str| part.bytes().all(|b| b.is_ascii_digit());
    if (integer.is_empty() && fraction.is_empty()) || !all_digits(integer) || !all_digits(fraction) {
        return None;
    }
    let mut digits: Vec<u8> = integer.trim_start_matches('0').bytes().chain(fraction.bytes()).map(|b| b - b'0').collect();
    let mut scale = fraction.len();
    // 2^96
    const LIMIT: u128 = 79_228_162_514_264_337_593_543_950_336;
    let to_mantissa =
        |digits: &[u8]| -> Option<u128> { digits.iter().try_fold(0u128, |acc, &d| acc.checked_mul(10)?.checked_add(d as u128)) };
    let mut mantissa;
    loop {
        mantissa = to_mantissa(&digits);
        if scale <= 28 && mantissa.is_some_and(|value| value < LIMIT) {
            break;
        }
        if scale == 0 {
            return None;
        }
        // 去掉最后一位，按它五入
        let dropped = digits.pop().unwrap_or(0);
        scale -= 1;
        if dropped >= 5 {
            let mut index = digits.len();
            loop {
                if index == 0 {
                    digits.insert(0, 1);
                    break;
                }
                index -= 1;
                if digits[index] == 9 {
                    digits[index] = 0;
                } else {
                    digits[index] += 1;
                    break;
                }
            }
        }
    }
    let mantissa = mantissa.unwrap_or(0);
    let mut magnitude = mantissa.to_string();
    if scale > 0 {
        if magnitude.len() <= scale {
            magnitude = format!("{}{magnitude}", "0".repeat(scale + 1 - magnitude.len()));
        }
        magnitude.insert(magnitude.len() - scale, '.');
    }
    Some(if negative && mantissa != 0 { format!("-{magnitude}") } else { magnitude })
}

/// Double.TryParse(s, NumberStyles.Float, InvariantCulture)：[符号]数字[.数字][e[符号]数字]，或 Infinity / -Infinity / NaN；
/// 溢出（结果是无穷大）算失败。
fn parse_double(text: &str) -> Option<f64> {
    match text {
        "Infinity" => return Some(f64::INFINITY),
        "-Infinity" => return Some(f64::NEG_INFINITY),
        "NaN" => return Some(f64::NAN),
        _ => {}
    }
    let bytes = text.as_bytes();
    let mut position = 0;
    if matches!(bytes.first(), Some(b'+' | b'-')) {
        position += 1;
    }
    let integer_start = position;
    while bytes.get(position).is_some_and(u8::is_ascii_digit) {
        position += 1;
    }
    let mut digit_count = position - integer_start;
    if bytes.get(position) == Some(&b'.') {
        position += 1;
        let fraction_start = position;
        while bytes.get(position).is_some_and(u8::is_ascii_digit) {
            position += 1;
        }
        digit_count += position - fraction_start;
    }
    if digit_count == 0 {
        return None;
    }
    if matches!(bytes.get(position), Some(b'e' | b'E')) {
        position += 1;
        if matches!(bytes.get(position), Some(b'+' | b'-')) {
            position += 1;
        }
        let exponent_start = position;
        while bytes.get(position).is_some_and(u8::is_ascii_digit) {
            position += 1;
        }
        if position == exponent_start {
            return None;
        }
    }
    if position != bytes.len() {
        return None;
    }
    let value: f64 = text.parse().ok()?;
    value.is_finite().then_some(value)
}

// ───────────────────────────── 序列化 ─────────────────────────────

/// HttpUtility.JavaScriptStringEncode 加引号。
pub fn write_string(out: &mut String, text: &str) {
    out.push('"');
    for c in text.chars() {
        match c {
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 || matches!(c, '\'' | '<' | '>' | '&' | '\u{85}' | '\u{2028}' | '\u{2029}') => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// double.ToString("R", InvariantCulture)（.NET Framework）：先试 15 位有效数字，回读不等再用 17 位。
pub fn format_double(value: f64) -> String {
    if value.is_nan() {
        return "NaN".into();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if value == 0.0 {
        return "0".into();
    }
    let short = format_general(value, 15);
    if short.parse::<f64>().ok() == Some(value) {
        short
    } else {
        format_general(value, 17)
    }
}

/// .NET 的 "G{precision}"：指数 > -5 且 < 精度时定点，否则科学计数法（E+XX，至少两位指数）；去掉末尾的 0。
fn format_general(value: f64, precision: usize) -> String {
    let scientific = format!("{:.*e}", precision - 1, value);
    let (mantissa, exponent) = scientific.split_once('e').expect("{:e} always has an exponent");
    let exponent: i32 = exponent.parse().expect("exponent is an integer");
    let negative = mantissa.starts_with('-');
    let all: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let digits = all.trim_end_matches('0');
    let digits = if digits.is_empty() { "0" } else { digits };
    let mut out = String::new();
    if negative {
        out.push('-');
    }
    if exponent > -5 && exponent < precision as i32 {
        if exponent >= 0 {
            let integer_length = exponent as usize + 1;
            if digits.len() <= integer_length {
                out.push_str(digits);
                out.push_str(&"0".repeat(integer_length - digits.len()));
            } else {
                out.push_str(&digits[..integer_length]);
                out.push('.');
                out.push_str(&digits[integer_length..]);
            }
        } else {
            out.push_str("0.");
            out.push_str(&"0".repeat((-exponent - 1) as usize));
            out.push_str(digits);
        }
    } else {
        out.push_str(&digits[..1]);
        if digits.len() > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        let _ = write!(out, "E{}{:02}", if exponent < 0 { '-' } else { '+' }, exponent.abs());
    }
    out
}

/// 按 JavaScriptSerializer 的格式写一个解析出来的值（id 回显）。
pub fn write_cs_value(out: &mut String, value: &CsValue) {
    match value {
        CsValue::Null => out.push_str("null"),
        CsValue::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
        CsValue::Int32(value) => {
            let _ = write!(out, "{value}");
        }
        CsValue::Int64(value) => {
            let _ = write!(out, "{value}");
        }
        CsValue::Decimal(text) => out.push_str(text),
        CsValue::Double(value) => out.push_str(&format_double(*value)),
        CsValue::Date(ticks) => {
            let _ = write!(out, "\"\\/Date({})\\/\"", (ticks - EPOCH_TICKS) / 10_000);
        }
        CsValue::Str(text) => write_string(out, text),
        CsValue::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_cs_value(out, item);
            }
            out.push(']');
        }
        CsValue::Object(entries) => {
            out.push('{');
            for (index, (key, item)) in entries.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_string(out, key);
                out.push(':');
                write_cs_value(out, item);
            }
            out.push('}');
        }
    }
}

/// 按 JavaScriptSerializer 的格式写一个结果值（对象的键按插入顺序，和 C# 匿名类型 / 类的属性顺序对应）。
pub fn write_json(out: &mut String, value: &Value) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
        Value::Number(number) => match (number.as_i64(), number.as_u64(), number.as_f64()) {
            (Some(value), _, _) => {
                let _ = write!(out, "{value}");
            }
            (None, Some(value), _) => {
                let _ = write!(out, "{value}");
            }
            (_, _, Some(value)) => out.push_str(&format_double(value)),
            _ => out.push_str("null"),
        },
        Value::String(text) => write_string(out, text),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_json(out, item);
            }
            out.push(']');
        }
        Value::Object(entries) => {
            out.push('{');
            for (index, (key, item)) in entries.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_string(out, key);
                out.push(':');
                write_json(out, item);
            }
            out.push('}');
        }
    }
}

/// 事件行 `{"event":"indicator","action":…}`（C# 的 Emit）。
pub fn event_line(action: &str) -> String {
    let mut out = String::from("{\"event\":\"indicator\",\"action\":");
    write_string(&mut out, action);
    out.push('}');
    out
}

// ───────────────────────────── 一行请求 → 一行响应 ─────────────────────────────

/// 处理一行请求，返回响应行（不含换行）。照 C# Main 的 try 块：
/// 解析 → 取 id（缺了抛 KeyNotFound，id 仍是 null）→ 取 args → `(string)request["operation"]` → Handle。
pub fn respond(line: &str, handle: &mut Handler<'_>) -> String {
    let mut id = CsValue::Null;
    let outcome = run_request(line, &mut id, handle);
    let mut out = String::with_capacity(match &outcome {
        Ok(Reply::RawJson(raw)) => raw.len() + 64,
        _ => 128,
    });
    out.push_str("{\"id\":");
    write_cs_value(&mut out, &id);
    match outcome {
        Ok(Reply::Value(value)) => {
            out.push_str(",\"result\":");
            write_json(&mut out, &value);
        }
        Ok(Reply::RawJson(raw)) => {
            out.push_str(",\"result\":");
            out.push_str(&raw);
        }
        Err(message) => {
            out.push_str(",\"error\":");
            write_string(&mut out, &message);
        }
    }
    out.push('}');
    out
}

fn run_request(line: &str, id: &mut CsValue, handle: &mut Handler<'_>) -> Result<Reply, String> {
    let request = deserialize(line)?;
    match &request {
        CsValue::Object(_) => {}
        // Deserialize<Dictionary<…>> 得到 null，下一步 request["id"] 是空引用
        CsValue::Null => return Err(NULL_REFERENCE.into()),
        CsValue::Array(_) => return Err(format!("Type '{DICTIONARY_FULL_NAME}' is not supported for deserialization of an array.")),
        other => return Err(format!("Cannot convert object of type '{}' to type '{DICTIONARY_TYPE}'", other.type_name())),
    }
    *id = request.get("id").ok_or(KEY_NOT_FOUND)?.clone();
    let args = match request.get("args") {
        Some(CsValue::Object(entries)) => entries.iter().map(|(key, value)| (key.clone(), value.to_json())).collect(),
        _ => Args::new(),
    };
    let operation = match request.get("operation") {
        None => return Err(KEY_NOT_FOUND.into()),
        Some(CsValue::Null) => None,
        Some(CsValue::Str(text)) => Some(text.as_str()),
        Some(other) => return Err(format!("Unable to cast object of type '{}' to type 'System.String'.", other.type_name())),
    };
    handle(operation, &args)
}

// ───────────────────────────── 取参数（C# 的 StringArg / BoolArg） ─────────────────────────────

/// `args[key] as string`：不存在或不是字符串都是 None。
pub fn string_arg<'a>(args: &'a Args, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

/// `args[key] is bool && (bool)args[key]`
pub fn bool_arg(args: &Args, key: &str) -> bool {
    args.get(key).and_then(Value::as_bool).unwrap_or(false)
}

/// `args[key] as Dictionary<string, object>`
pub fn object_arg<'a>(args: &'a Args, key: &str) -> Option<&'a Args> {
    args.get(key).and_then(Value::as_object)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn lines(bytes: &[u8]) -> Vec<String> {
        LineReader::new(Cursor::new(bytes.to_vec())).collect()
    }

    fn echo(line: &str) -> String {
        respond(line, &mut |operation, _args| Err(format!("Unknown native operation: {}", operation.unwrap_or(""))))
    }

    /// 响应里 C# 把 ' 写成 '；断言里直接写 ' 更好读
    fn echo_plain(line: &str) -> String {
        echo(line).replace("\\u0027", "'")
    }

    #[test]
    fn splits_lines_like_stream_reader() {
        assert_eq!(lines(b"a\nb\n"), ["a", "b"]);
        assert_eq!(lines(b"a\r\nb"), ["a", "b"]);
        assert_eq!(lines(b"a\rb\n"), ["a", "b"]);
        assert_eq!(lines(b"a\r\r\n"), ["a", ""]);
        assert_eq!(lines(b"\n\n"), ["", ""]);
        assert_eq!(lines(b"a\r"), ["a"]);
        assert_eq!(lines(b"\r"), [""]);
        assert_eq!(lines(b""), Vec::<String>::new());
        assert_eq!(lines(b"x\n"), ["x"]);
    }

    #[test]
    fn invalid_utf8_becomes_replacement_characters() {
        assert_eq!(lines(b"\xff\xfeA\xe4\xb8\n"), ["\u{FFFD}\u{FFFD}A\u{FFFD}"]);
        // BOM 不去掉
        assert_eq!(lines(b"\xef\xbb\xbf{}\n"), ["\u{FEFF}{}"]);
    }

    #[test]
    fn echoes_ids_like_javascript_serializer() {
        let cases = [
            (r#"{"id":"请求-1","operation":"nope"}"#, r#"{"id":"请求-1","error":"Unknown native operation: nope"}"#),
            (r#"{"id":1.5,"operation":"nope"}"#, r#"{"id":1.5,"error":"Unknown native operation: nope"}"#),
            (r#"{"id":1.0,"operation":"nope"}"#, r#"{"id":1.0,"error":"Unknown native operation: nope"}"#),
            (r#"{"id":12345678901,"operation":"nope"}"#, r#"{"id":12345678901,"error":"Unknown native operation: nope"}"#),
            (r#"{"id":9223372036854775808,"operation":"nope"}"#, r#"{"id":9223372036854775808,"error":"Unknown native operation: nope"}"#),
            (r#"{"id":1e3,"operation":"nope"}"#, r#"{"id":1000,"error":"Unknown native operation: nope"}"#),
            (r#"{"id":-0,"operation":"nope"}"#, r#"{"id":0,"error":"Unknown native operation: nope"}"#),
            (r#"{"id":01,"operation":"nope"}"#, r#"{"id":1,"error":"Unknown native operation: nope"}"#),
            (r#"{"id":0.1,"operation":"nope"}"#, r#"{"id":0.1,"error":"Unknown native operation: nope"}"#),
            (r#"{"id":true,"operation":"nope"}"#, r#"{"id":true,"error":"Unknown native operation: nope"}"#),
            (r#"{"id":null,"operation":"nope"}"#, r#"{"id":null,"error":"Unknown native operation: nope"}"#),
            (
                r#"{"id":{"a":[1,2,{"b":null}],"c":"d"},"operation":"nope"}"#,
                r#"{"id":{"a":[1,2,{"b":null}],"c":"d"},"error":"Unknown native operation: nope"}"#,
            ),
            (r#"{"id":34,"operation":"nope","id":35}"#, r#"{"id":35,"error":"Unknown native operation: nope"}"#),
            (r#"{'id':36,'operation':'nope'}"#, r#"{"id":36,"error":"Unknown native operation: nope"}"#),
            (r#"{id:37,operation:"nope"}"#, r#"{"id":37,"error":"Unknown native operation: nope"}"#),
            (r#"{"id":"\ud800","operation":"nope"}"#, "{\"id\":\"\u{FFFD}\",\"error\":\"Unknown native operation: nope\"}"),
            (r#"{"id":"\udc00x\ud83d\ude00","operation":"nope"}"#, "{\"id\":\"\u{FFFD}x😀\",\"error\":\"Unknown native operation: nope\"}"),
            (r#"{"id":"\u4e2d\u6587","operation":"nope"}"#, r#"{"id":"中文","error":"Unknown native operation: nope"}"#),
            (r#"{"id":"a\u0000b","operation":"nope"}"#, r#"{"id":"a\u0000b","error":"Unknown native operation: nope"}"#),
            (r#"{"id":"\/Date(1000)\/","operation":"nope"}"#, r#"{"id":"\/Date(1000)\/","error":"Unknown native operation: nope"}"#),
            (r#"{"id":"","operation":""}"#, r#"{"id":"","error":"Unknown native operation: "}"#),
            (r#"{"id":7,"operation":null}"#, r#"{"id":7,"error":"Unknown native operation: "}"#),
            (r#"  {  "id" : 41 , "operation" : "nope" }  "#, r#"{"id":41,"error":"Unknown native operation: nope"}"#),
        ];
        for (request, expected) in cases {
            assert_eq!(echo(request), expected, "request {request}");
        }
    }

    #[test]
    fn escapes_strings_like_javascript_string_encode() {
        let request = "{\"id\":\"<>&'\\\"\\\\/\\u0001\\u001f\\u007f\\u0085\\u2028\\u2029é😀\\t\\n\",\"operation\":\"nope\"}";
        assert_eq!(
            echo(request),
            "{\"id\":\"\\u003c\\u003e\\u0026\\u0027\\\"\\\\/\\u0001\\u001f\u{7f}\\u0085\\u2028\\u2029é😀\\t\\n\",\"error\":\"Unknown native operation: nope\"}"
        );
    }

    #[test]
    fn reports_bad_requests_with_dotnet_messages() {
        let cases = [
            ("not json", r#"{"id":null,"error":"Invalid JSON primitive: not."}"#),
            ("", r#"{"id":null,"error":"Object reference not set to an instance of an object."}"#),
            ("   \t ", r#"{"id":null,"error":"Object reference not set to an instance of an object."}"#),
            ("null", r#"{"id":null,"error":"Object reference not set to an instance of an object."}"#),
            (
                "42",
                r#"{"id":null,"error":"Cannot convert object of type 'System.Int32' to type 'System.Collections.Generic.Dictionary`2[System.String,System.Object]'"}"#,
            ),
            (
                "\"str\"",
                r#"{"id":null,"error":"Cannot convert object of type 'System.String' to type 'System.Collections.Generic.Dictionary`2[System.String,System.Object]'"}"#,
            ),
            ("{}", r#"{"id":null,"error":"The given key was not present in the dictionary."}"#),
            (r#"{"operation":"frontmost"}"#, r#"{"id":null,"error":"The given key was not present in the dictionary."}"#),
            (r#"{"id":5}"#, r#"{"id":5,"error":"The given key was not present in the dictionary."}"#),
            (r#"{"ID":55,"operation":"nope"}"#, r#"{"id":null,"error":"The given key was not present in the dictionary."}"#),
            (r#"{"id":6,"operation":5}"#, r#"{"id":6,"error":"Unable to cast object of type 'System.Int32' to type 'System.String'."}"#),
            (
                r#"{"id":49,"operation":["nope"]}"#,
                r#"{"id":49,"error":"Unable to cast object of type 'System.Collections.ArrayList' to type 'System.String'."}"#,
            ),
            (
                r#"{"id":50,"operation":true}"#,
                r#"{"id":50,"error":"Unable to cast object of type 'System.Boolean' to type 'System.String'."}"#,
            ),
            (r#"{"id":33,"operation":"nope"}trailing"#, r#"{"id":null,"error":"Invalid JSON primitive: railing."}"#),
            ("\u{FEFF}{\"id\":42,\"operation\":\"nope\"}", r#"{"id":null,"error":"Invalid JSON primitive: ."}"#),
            (r#"{"id":1E400,"operation":"nope"}"#, r#"{"id":null,"error":"Invalid JSON primitive: 1E400."}"#),
            (r#"{"id":47,"operation":"nope",}"#, r#"{"id":null,"error":"Invalid JSON primitive: ."}"#),
            (
                r#"{"id":48,"operation":"nope""#,
                r#"{"id":null,"error":"Invalid object passed in, \u0027:\u0027 or \u0027}\u0027 expected. (27): {\"id\":48,\"operation\":\"nope\""}"#,
            ),
            (
                r#"{"id":61,"operation":"nope","args":{"x":"\x41"}}"#,
                r#"{"id":null,"error":"Unrecognized escape sequence. (43): {\"id\":61,\"operation\":\"nope\",\"args\":{\"x\":\"\\x41\"}}"}"#,
            ),
            (r#"{"id":63,"operation":"nope","args":{"x":undefined}}"#, r#"{"id":null,"error":"Invalid JSON primitive: undefined."}"#),
            (r#"{"id":64,"operation":"nope","args":{"x":new Date(0)}}"#, r#"{"id":null,"error":"Invalid JSON primitive: new."}"#),
            (r#"{"id":62,"operation":"nope","args":{"x":NaN}}"#, r#"{"id":62,"error":"Unknown native operation: nope"}"#),
        ];
        for (request, expected) in cases {
            // C# 的序列化把 ' 写成 '
            assert_eq!(echo(request), expected.replace('\'', "\\u0027"), "request {request:?}");
        }
        assert!(
            echo("[1,2]").starts_with(r#"{"id":null,"error":"Type \u0027System.Collections.Generic.Dictionary`2[[System.String, mscorlib"#)
        );
    }

    #[test]
    fn args_follow_csharp_casts() {
        let mut seen = Vec::new();
        let mut handler = |operation: Option<&str>, args: &Args| {
            seen.push((
                operation.map(str::to_string),
                string_arg(args, "s").map(str::to_string),
                bool_arg(args, "b"),
                object_arg(args, "o").is_some(),
            ));
            Ok(Reply::Value(Value::Bool(true)))
        };
        let requests = [
            r#"{"id":1,"operation":"x","args":{"s":"v","b":true,"o":{}}}"#,
            r#"{"id":2,"operation":"x","args":{"s":5,"b":1,"o":[]}}"#,
            r#"{"id":3,"operation":"x","args":[1]}"#,
            r#"{"id":4,"operation":"x","args":"x"}"#,
            r#"{"id":5,"operation":"x","args":null}"#,
            r#"{"id":6,"operation":"x"}"#,
        ];
        for request in requests {
            assert_eq!(respond(request, &mut handler), format!("{{\"id\":{},\"result\":true}}", &request[6..7]));
        }
        assert_eq!(seen[0], (Some("x".into()), Some("v".into()), true, true));
        for entry in &seen[1..] {
            assert_eq!(entry, &(Some("x".into()), None, false, false));
        }
    }

    #[test]
    fn decimals_keep_their_scale() {
        assert_eq!(parse_decimal("1.50").as_deref(), Some("1.50"));
        assert_eq!(parse_decimal("1.").as_deref(), Some("1"));
        assert_eq!(parse_decimal(".5").as_deref(), Some("0.5"));
        assert_eq!(parse_decimal("-0.0").as_deref(), Some("0.0"));
        assert_eq!(parse_decimal("5-").as_deref(), Some("-5"));
        assert_eq!(parse_decimal("-5-"), None);
        assert_eq!(parse_decimal("."), None);
        assert_eq!(parse_decimal("79228162514264337593543950336"), None);
        assert_eq!(parse_decimal("0.12345678901234567890123456789").as_deref(), Some("0.1234567890123456789012345679"));
    }

    #[test]
    fn doubles_use_round_trip_format() {
        assert_eq!(format_double(1000.0), "1000");
        assert_eq!(format_double(1e15), "1E+15");
        assert_eq!(format_double(1e14), "100000000000000");
        assert_eq!(format_double(0.0001), "0.0001");
        assert_eq!(format_double(0.00001), "1E-05");
        assert_eq!(format_double(0.1), "0.1");
        assert_eq!(format_double(-1.5e300), "-1.5E+300");
        assert_eq!(format_double(0.30000000000000004), "0.30000000000000004");
        assert_eq!(format_double(f64::NAN), "NaN");
        assert_eq!(format_double(-0.0), "0");
    }

    #[test]
    fn results_keep_key_order_and_escaping() {
        let value = serde_json::json!({ "appId": "a<b>.exe", "windowTitle": null, "pid": 42 });
        let mut out = String::new();
        write_json(&mut out, &value);
        assert_eq!(out, r#"{"appId":"a\u003cb\u003e.exe","windowTitle":null,"pid":42}"#);
        assert_eq!(event_line("stop"), r#"{"event":"indicator","action":"stop"}"#);
    }

    #[test]
    fn depth_limit_and_special_keys() {
        // 外层对象算第 1 层：id 里嵌套 98 层数组还行，99 层就超了，报错位置在第 99 个 [ 之后（C# 基线实测 (105)）
        let deep = format!("{{\"id\":{}1{},\"operation\":\"nope\"}}", "[".repeat(98), "]".repeat(98));
        assert!(echo(&deep).ends_with("\"error\":\"Unknown native operation: nope\"}"));
        let too_deep = format!("{{\"id\":{}1{},\"operation\":\"nope\"}}", "[".repeat(99), "]".repeat(99));
        assert!(echo(&too_deep).starts_with(r#"{"id":null,"error":"RecursionLimit exceeded. (105): "#));
        // 没有键数上限（C# 基线 1001 个键照常）
        let many: Vec<String> = (0..1001).map(|index| format!("\"k{index}\":0")).collect();
        let request = format!("{{\"id\":1,\"operation\":\"nope\",\"args\":{{{}}}}}", many.join(","));
        assert_eq!(echo(&request), r#"{"id":1,"error":"Unknown native operation: nope"}"#);
        // 空字符串键是普通的键；__type 报错
        assert_eq!(echo(r#"{"":1}"#), r#"{"id":null,"error":"The given key was not present in the dictionary."}"#);
        assert_eq!(echo(r#"{"id":1,"":2,"operation":"nope"}"#), r#"{"id":1,"error":"Unknown native operation: nope"}"#);
        assert_eq!(
            echo(r#"{"id":1,"operation":"nope","args":{"__type":"x"}}"#),
            r#"{"id":null,"error":"Value cannot be null.\r\nParameter name: type"}"#
        );
        // 尾随逗号、空成员
        assert_eq!(
            echo_plain(r#"{"id":[1,],"operation":"nope"}"#),
            r#"{"id":null,"error":"Invalid array passed in, extra trailing ','. (10): {\"id\":[1,],\"operation\":\"nope\"}"}"#
        );
        assert_eq!(
            echo_plain(r#"{"id":[1 2],"operation":"nope"}"#),
            r#"{"id":null,"error":"Invalid array passed in, ',' expected. (10): {\"id\":[1 2],\"operation\":\"nope\"}"}"#
        );
        assert_eq!(echo_plain(r#"{"id":["#), r#"{"id":null,"error":"Invalid array passed in, ']' expected. (7): {\"id\":["}"#);
        assert_eq!(echo(r#"{"id":"abc"#), r#"{"id":null,"error":"Unterminated string passed in. (10): {\"id\":\"abc"}"#);
        assert_eq!(echo("{:1}"), r#"{"id":null,"error":"Invalid object passed in, member name expected. (1): {:1}"}"#);
        assert_eq!(echo(r#"{"id":"\u1"#), r#"{"id":null,"error":"Value cannot be null.\r\nParameter name: String"}"#);
        assert_eq!(echo(r#"{"id":"\u 41a","operation":"nope"}"#), r#"{"id":"К","error":"Unknown native operation: nope"}"#);
        assert_eq!(echo(r#"{"id":"\uzzzz","operation":"nope"}"#), r#"{"id":null,"error":"Input string was not in a correct format."}"#);
    }

    #[test]
    fn dates_and_odd_numbers_round_trip_like_csharp() {
        let cases = [
            (r#""\/Date(01000)\/""#, r#""\/Date(1000)\/""#),
            (r#""\/Date(1000+0800)\/""#, r#""\/Date(1000)\/""#),
            (r#""\/Date(1000Z)\/""#, r#""\/Date(1000)\/""#),
            (r#""\/Date(99999999999999999999)\/""#, r#""/Date(99999999999999999999)/""#),
            (r#""\/Date(12)x""#, r#""/Date(12)x""#),
            ("1.50", "1.50"),
            ("5-", "-5"),
            ("+5", "5"),
            (".5", "0.5"),
            ("-.5", "-0.5"),
            ("-0.0", "0.0"),
            ("1E+15", "1E+15"),
            ("1e-7", "1E-07"),
            ("1.5e300", "1.5E+300"),
            ("NaN", "NaN"),
            ("Infinity", "Infinity"),
            ("-Infinity", "-Infinity"),
            ("0.12345678901234567890123456789", "0.1234567890123456789012345679"),
            ("79228162514264337593543950336", "7.9228162514264338E+28"),
            ("123456789012345678901234567890123", "1.2345678901234569E+32"),
            ("2147483647", "2147483647"),
            ("-9223372036854775808", "-9223372036854775808"),
            ("-9223372036854775809", "-9223372036854775809"),
        ];
        for (id, expected) in cases {
            let request = format!(r#"{{"id":{id},"operation":"nope"}}"#);
            assert_eq!(echo(&request), format!(r#"{{"id":{expected},"error":"Unknown native operation: nope"}}"#), "id {id}");
        }
        let ticks_error =
            r#"{"id":null,"error":"Ticks must be between DateTime.MinValue.Ticks and DateTime.MaxValue.Ticks.\r\nParameter name: ticks"}"#;
        assert_eq!(echo(r#"{"id":"\/Date(999999999999999)\/","operation":"nope"}"#), ticks_error);
        assert_eq!(echo(r#"{"id":"\/Date(-62135596800001)\/","operation":"nope"}"#), ticks_error);
        assert_eq!(
            echo_plain(r#""\/Date(5)\/""#),
            r#"{"id":null,"error":"Cannot convert object of type 'System.DateTime' to type 'System.Collections.Generic.Dictionary`2[System.String,System.Object]'"}"#
        );
        for bad in ["infinity", "1_000", "True", "tru"] {
            let request = format!(r#"{{"id":{bad},"operation":"nope"}}"#);
            assert_eq!(echo(&request), format!(r#"{{"id":null,"error":"Invalid JSON primitive: {bad}."}}"#));
        }
        assert_eq!(echo(r#"{"id":1,"operation":"nope"}{"x":1}"#), r#"{"id":null,"error":"Invalid JSON primitive: \"x\":1}."}"#);
    }
}

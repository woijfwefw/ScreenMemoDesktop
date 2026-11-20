//! NotifyIconSettings 用到的注册表操作：抽成 trait（单元测试注入假注册表），真实实现照 .NET Framework 4.8 的
//! Microsoft.Win32.RegistryKey 逐项复刻——什么时候返回 null、什么时候抛哪种异常，PromoteOwnEntries 的结果取决于它们。
//! 归属 M-promote，只给 promote.rs 用。
use super::netpath::Thrown;
use crate::text::to_wide;
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    GetLastError, ERROR_ACCESS_DENIED, ERROR_BAD_IMPERSONATION_LEVEL, ERROR_FILENAME_EXCED_RANGE, ERROR_FILE_NOT_FOUND, ERROR_HANDLE_EOF,
    ERROR_INVALID_DRIVE, ERROR_MORE_DATA, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS, WIN32_ERROR,
};
use windows::Win32::System::Environment::ExpandEnvironmentStringsW;
use windows::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryInfoKeyW, RegQueryValueExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    KEY_WRITE, REG_BINARY, REG_DWORD, REG_DWORD_BIG_ENDIAN, REG_EXPAND_SZ, REG_MULTI_SZ, REG_NONE, REG_QWORD, REG_SZ, REG_VALUE_TYPE,
};

/// HKCU 下的设置键（NotifyIconSettings.KeyPath）。
pub const KEY_PATH: &str = r"Control Panel\NotifyIconSettings";

/// RegistryKey.GetValue 的结果，按 C# 怎么用它分三类。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RegValue {
    /// null：没有这个值，或者类型是 .NET 不认识的（REG_LINK、REG_RESOURCE_LIST 等）
    Missing,
    /// string：REG_SZ，或展开过环境变量的 REG_EXPAND_SZ（UTF-16，去掉一个结尾 NUL，中间的 NUL 保留）
    Text(Vec<u16>),
    /// 别的非 null 对象：int、long、byte[]、string[]
    Other,
}

/// 注册表访问。错误一律用 .NET 会抛的异常种类表示（见 [`Thrown`]）。
pub trait Registry {
    type Key;
    /// `Registry.CurrentUser.OpenSubKey(KEY_PATH, false)`：没有这个键是 None（Windows 10），没权限抛 SecurityException。
    fn open_root(&self) -> Result<Option<Self::Key>, Thrown>;
    /// `GetSubKeyNames()`：先 RegQueryInfoKey 拿个数，再逐个 RegEnumKeyEx；任何一步出错都抛（含枚举中途条目被删）。
    fn subkey_names(&self, key: &Self::Key) -> Result<Vec<Vec<u16>>, Thrown>;
    /// `OpenSubKey(name, writable)`：打不开是 None，没权限抛 SecurityException。
    fn open_subkey(&self, parent: &Self::Key, name: &[u16], writable: bool) -> Result<Option<Self::Key>, Thrown>;
    /// `GetValue(name)`。
    fn get_value(&self, key: &Self::Key, name: &str) -> Result<RegValue, Thrown>;
    /// `SetValue(name, value, RegistryValueKind.DWord)`。
    fn set_dword(&self, key: &Self::Key, name: &str, value: u32) -> Result<(), Thrown>;
}

/// 打开的注册表键，离开作用域就 RegCloseKey（C# 的 using）。
pub struct Key(HKEY);

impl Drop for Key {
    fn drop(&mut self) {
        unsafe {
            let _ = RegCloseKey(self.0);
        }
    }
}

/// 真实的 HKEY_CURRENT_USER。
pub struct CurrentUser;

impl Registry for CurrentUser {
    type Key = Key;

    fn open_root(&self) -> Result<Option<Key>, Thrown> {
        open(HKEY_CURRENT_USER, &to_wide(KEY_PATH), false)
    }

    fn subkey_names(&self, key: &Key) -> Result<Vec<Vec<u16>>, Thrown> {
        let mut count = 0u32;
        let mut values = 0u32;
        let status =
            unsafe { RegQueryInfoKeyW(key.0, None, None, None, Some(&mut count), None, None, Some(&mut values), None, None, None, None) };
        if status != ERROR_SUCCESS {
            return Err(win32_error(status));
        }
        // MaxKeyLength + 1；每次都重设长度（.NET 的注释：不重设 API 就不对）
        let mut buffer = [0u16; 256];
        let mut names = Vec::with_capacity(count as usize);
        for index in 0..count {
            let mut length = buffer.len() as u32;
            let status = unsafe { RegEnumKeyExW(key.0, index, Some(PWSTR(buffer.as_mut_ptr())), &mut length, None, None, None, None) };
            if status != ERROR_SUCCESS {
                return Err(win32_error(status));
            }
            // new String(char*)：到第一个 NUL 为止
            let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
            names.push(buffer[..end].to_vec());
        }
        Ok(names)
    }

    fn open_subkey(&self, parent: &Key, name: &[u16], writable: bool) -> Result<Option<Key>, Thrown> {
        let mut terminated = name.to_vec();
        terminated.push(0);
        open(parent.0, &terminated, writable)
    }

    fn get_value(&self, key: &Key, name: &str) -> Result<RegValue, Thrown> {
        let name = to_wide(name);
        let mut kind = REG_VALUE_TYPE(0);
        let mut size = 0u32;
        let status = unsafe { RegQueryValueExW(key.0, PCWSTR(name.as_ptr()), None, Some(&mut kind), None, Some(&mut size)) };
        // ERROR_FILE_NOT_FOUND 之类返回 null；有的系统在成功时也回 ERROR_MORE_DATA，照常往下读
        if status != ERROR_SUCCESS && status != ERROR_MORE_DATA {
            return Ok(RegValue::Missing);
        }
        match classify(kind) {
            Class::Missing => Ok(RegValue::Missing),
            // int / long / byte[] / string[]：.NET 会再读一次数据，但对结果（非 null、不是字符串）没有影响
            Class::Other => Ok(RegValue::Other),
            Class::Text { expand } => {
                // .NET 的 datasize 是 int：奇数就 checked(+1)，溢出抛 IOException
                if size % 2 == 1 {
                    if size >= i32::MAX as u32 {
                        return Err(Thrown::Io);
                    }
                    size += 1;
                }
                let mut blob = vec![0u16; (size / 2) as usize];
                let mut again = REG_VALUE_TYPE(0);
                // 第二次读取的返回值 .NET 不看（值在两次之间变长时 blob 里是什么就是什么）
                let _ = unsafe {
                    RegQueryValueExW(key.0, PCWSTR(name.as_ptr()), None, Some(&mut again), Some(blob.as_mut_ptr().cast()), Some(&mut size))
                };
                let text = string_from_blob(blob);
                if expand {
                    return expand_environment_variables(&text).map(RegValue::Text);
                }
                Ok(RegValue::Text(text))
            }
        }
    }

    fn set_dword(&self, key: &Key, name: &str, value: u32) -> Result<(), Thrown> {
        let name = to_wide(name);
        let status = unsafe { RegSetValueExW(key.0, PCWSTR(name.as_ptr()), None, REG_DWORD, Some(&value.to_le_bytes())) };
        if status == ERROR_SUCCESS {
            Ok(())
        } else {
            Err(win32_error(status))
        }
    }
}

/// RegistryKey.InternalOpenSubKey：KEY_READ（可写时再加 KEY_WRITE）；ERROR_ACCESS_DENIED / ERROR_BAD_IMPERSONATION_LEVEL
/// 抛 SecurityException，其余失败返回 null。`name` 以 NUL 结尾。
fn open(parent: HKEY, name: &[u16], writable: bool) -> Result<Option<Key>, Thrown> {
    let access = if writable { KEY_READ | KEY_WRITE } else { KEY_READ };
    let mut result = HKEY::default();
    let status = unsafe { RegOpenKeyExW(parent, PCWSTR(name.as_ptr()), None, access, &mut result) };
    if status == ERROR_SUCCESS && !result.0.is_null() {
        return Ok(Some(Key(result)));
    }
    if status == ERROR_ACCESS_DENIED || status == ERROR_BAD_IMPERSONATION_LEVEL {
        return Err(Thrown::Security);
    }
    Ok(None)
}

/// RegistryKey.Win32Error：ERROR_ACCESS_DENIED 是 UnauthorizedAccessException，其余都是 IOException。
fn win32_error(status: WIN32_ERROR) -> Thrown {
    if status == ERROR_ACCESS_DENIED {
        Thrown::UnauthorizedAccess
    } else {
        Thrown::Io
    }
}

/// RegistryKey.InternalGetValue 按值类型走哪条分支。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Class {
    /// switch 的 default（REG_LINK、REG_RESOURCE_LIST 等）：data 保持 null
    Missing,
    /// REG_SZ / REG_EXPAND_SZ：字符串（后者展开环境变量）
    Text { expand: bool },
    /// REG_NONE、REG_BINARY、REG_DWORD_BIG_ENDIAN（byte[]）、REG_DWORD（int）、REG_QWORD（long）、REG_MULTI_SZ（string[]）
    Other,
}

pub fn classify(kind: REG_VALUE_TYPE) -> Class {
    match kind {
        REG_SZ => Class::Text { expand: false },
        REG_EXPAND_SZ => Class::Text { expand: true },
        REG_NONE | REG_BINARY | REG_DWORD_BIG_ENDIAN | REG_DWORD | REG_QWORD | REG_MULTI_SZ => Class::Other,
        _ => Class::Missing,
    }
}

/// REG_SZ 的 char[] → string：最后一个字符是 NUL 就去掉这一个，否则整段都要（中间的 NUL 原样保留）。
pub fn string_from_blob(mut blob: Vec<u16>) -> Vec<u16> {
    if blob.last() == Some(&0) {
        blob.pop();
    }
    blob
}

/// Environment.ExpandEnvironmentVariables：空串原样；ExpandEnvironmentStringsW 起步 100 个字符，不够按返回值扩；
/// 结果和输入都到第一个 NUL 为止（P/Invoke 的字符串封送）。失败时 Marshal.ThrowExceptionForHR 抛的异常种类照映射。
pub fn expand_environment_variables(text: &[u16]) -> Result<Vec<u16>, Thrown> {
    if text.is_empty() {
        return Ok(Vec::new());
    }
    let end = text.iter().position(|&c| c == 0).unwrap_or(text.len());
    let mut input = text[..end].to_vec();
    input.push(0);
    let mut capacity = 100usize;
    loop {
        let mut buffer = vec![0u16; capacity];
        let size = unsafe { ExpandEnvironmentStringsW(PCWSTR(input.as_ptr()), Some(&mut buffer)) } as usize;
        if size == 0 {
            return Err(exception_for_win32(unsafe { GetLastError() }));
        }
        if size > capacity {
            capacity = size;
            continue;
        }
        let length = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        buffer.truncate(length);
        return Ok(buffer);
    }
}

/// Marshal.ThrowExceptionForHR(HRESULT_FROM_WIN32(error)) 抛的异常种类（只区分会不会被 PromoteOwnEntries 的单条目 catch 接住）。
fn exception_for_win32(error: WIN32_ERROR) -> Thrown {
    if error == ERROR_ACCESS_DENIED {
        Thrown::UnauthorizedAccess
    } else if [ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_INVALID_DRIVE, ERROR_HANDLE_EOF, ERROR_FILENAME_EXCED_RANGE]
        .contains(&error)
    {
        Thrown::Io
    } else {
        Thrown::Other
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::Registry::{REG_FULL_RESOURCE_DESCRIPTOR, REG_LINK, REG_RESOURCE_LIST, REG_RESOURCE_REQUIREMENTS_LIST};

    #[test]
    fn value_kinds_follow_internal_get_value() {
        assert_eq!(classify(REG_SZ), Class::Text { expand: false });
        assert_eq!(classify(REG_EXPAND_SZ), Class::Text { expand: true });
        for kind in [REG_NONE, REG_BINARY, REG_DWORD_BIG_ENDIAN, REG_DWORD, REG_QWORD, REG_MULTI_SZ] {
            assert_eq!(classify(kind), Class::Other, "{kind:?}");
        }
        // .NET 不认识的类型读出来是 null：IsPromoted 是这种类型时 C# 会当成没有、写成 1
        for kind in [
            REG_LINK,
            REG_RESOURCE_LIST,
            REG_FULL_RESOURCE_DESCRIPTOR,
            REG_RESOURCE_REQUIREMENTS_LIST,
            REG_VALUE_TYPE(12),
            REG_VALUE_TYPE(0x1234),
        ] {
            assert_eq!(classify(kind), Class::Missing, "{kind:?}");
        }
    }

    #[test]
    fn string_blob_drops_exactly_one_terminator() {
        assert_eq!(string_from_blob(vec![]), Vec::<u16>::new());
        assert_eq!(string_from_blob(vec![0x41, 0]), vec![0x41]);
        assert_eq!(string_from_blob(vec![0x41, 0, 0]), vec![0x41, 0]);
        assert_eq!(string_from_blob(vec![0x41, 0x42]), vec![0x41, 0x42]);
        assert_eq!(string_from_blob(vec![0x41, 0, 0x42, 0]), vec![0x41, 0, 0x42]);
    }

    #[test]
    fn expands_environment_variables_like_dotnet() {
        let windir: Vec<u16> = std::env::var("SystemRoot").unwrap().encode_utf16().collect();
        let mut expected = windir.clone();
        expected.extend(r"\x.exe".encode_utf16());
        let input: Vec<u16> = r"%SystemRoot%\x.exe".encode_utf16().collect();
        assert_eq!(expand_environment_variables(&input), Ok(expected));
        // 没定义的变量原样；空串原样；中间的 NUL 之后丢掉；超过 100 个字符也行
        let undefined: Vec<u16> = "%SCREENMEMO_UNDEFINED_VARIABLE%".encode_utf16().collect();
        assert_eq!(expand_environment_variables(&undefined), Ok(undefined.clone()));
        assert_eq!(expand_environment_variables(&[]), Ok(vec![]));
        assert_eq!(expand_environment_variables(&[0x41, 0, 0x42]), Ok(vec![0x41]));
        let long: Vec<u16> = "a".repeat(500).encode_utf16().collect();
        assert_eq!(expand_environment_variables(&long), Ok(long.clone()));
    }
}

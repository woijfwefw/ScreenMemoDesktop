//! 开始菜单快捷方式那一路：`Environment.GetFolderPath(Programs / CommonPrograms)` 和
//! WScript.Shell 的 `CreateShortcut(file).TargetPath`。
//!
//! 解析快捷方式直接用和 C# 同一个 COM 对象（WScript.Shell，后期绑定 IDispatch），而不是自己调 IShellLinkW::GetPath：
//! TargetPath 的语义（GetPath 的旗标、环境变量展开、MSI 广告式快捷方式返回什么、坏文件怎么报错）由 wshom.ocx 自己决定，
//! 用同一个组件就逐字一致，不必猜旗标。WScript.Shell 没注册（被精简 / 加固的系统）时 C# 跳过整个开始菜单，这里也一样。
use std::mem::ManuallyDrop;
use windows::core::{BSTR, GUID, PCWSTR};
use windows::Win32::Globalization::LOCALE_USER_DEFAULT;
use windows::Win32::System::Com::{
    CLSIDFromProgID, CoCreateInstance, IDispatch, CLSCTX_SERVER, DISPATCH_FLAGS, DISPATCH_METHOD, DISPATCH_PROPERTYGET, DISPPARAMS,
    EXCEPINFO,
};
use windows::Win32::System::Variant::{VariantClear, VARIANT, VT_BSTR, VT_DISPATCH};
use windows::Win32::UI::Shell::{SHGetFolderPathW, CSIDL_COMMON_PROGRAMS, CSIDL_PROGRAMS, SHGFP_TYPE_CURRENT};

use crate::text;

/// `[Programs, CommonPrograms]`：SHGetFolderPath(CSIDL, SHGFP_TYPE_CURRENT)，失败时是空串（.NET 吞掉错误）。
pub fn program_folders() -> [String; 2] {
    [folder(CSIDL_PROGRAMS), folder(CSIDL_COMMON_PROGRAMS)]
}

fn folder(csidl: u32) -> String {
    let mut buffer = [0u16; 260];
    match unsafe { SHGetFolderPathW(None, csidl as i32, None, SHGFP_TYPE_CURRENT.0 as u32, &mut buffer) } {
        Ok(()) => text::from_wide(&buffer),
        Err(_) => String::new(),
    }
}

/// WScript.Shell 的实例。
pub struct WshShell {
    shell: IDispatch,
}

impl WshShell {
    /// `Type.GetTypeFromProgID("WScript.Shell")` 为 null（没注册）→ Ok(None)；
    /// `Activator.CreateInstance` 失败 → Err（C# 没接住，整个操作报错）。调用方负责主线程的 STA。
    pub fn create() -> Result<Option<WshShell>, String> {
        let Ok(clsid) = (unsafe { CLSIDFromProgID(windows::core::w!("WScript.Shell")) }) else { return Ok(None) };
        match unsafe { CoCreateInstance::<_, IDispatch>(&clsid, None, CLSCTX_SERVER) } {
            Ok(shell) => Ok(Some(WshShell { shell })),
            Err(error) => Err(activation_error(&clsid, &error)),
        }
    }

    /// `CreateShortcut(file).TargetPath as string`。None：C# 接住的 COMException / TargetInvocationException，
    /// 或者返回的不是字符串（`as string` 为 null）——两种情况 C# 都跳过这个文件。
    pub fn target_path(&self, file: &str) -> Option<String> {
        let shortcut = unsafe {
            let mut argument = bstr_variant(file);
            let result = invoke(&self.shell, "CreateShortcut", DISPATCH_METHOD, std::slice::from_mut(&mut argument));
            let _ = VariantClear(&mut argument);
            let mut result = result?;
            let shortcut = dispatch_of(&result);
            let _ = VariantClear(&mut result);
            shortcut?
        };
        unsafe {
            let mut result = invoke(&shortcut, "TargetPath", DISPATCH_PROPERTYGET, &mut [])?;
            let target = string_of(&result);
            let _ = VariantClear(&mut result);
            target
        }
    }
}

/// COMException("Retrieving the COM class factory for component with CLSID {…} failed due to the following error: …")。
fn activation_error(clsid: &GUID, error: &windows::core::Error) -> String {
    let hresult = error.code().0 as u32;
    let message = error.message();
    format!(
        "Retrieving the COM class factory for component with CLSID {{{}}} failed due to the following error: {hresult:08x} {} (Exception from HRESULT: 0x{hresult:08X}).",
        format!("{clsid:?}").to_uppercase(),
        message.trim_end()
    )
}

/// VT_BSTR 的 VARIANT（调用方 VariantClear）。
unsafe fn bstr_variant(text: &str) -> VARIANT {
    let mut variant = VARIANT::default();
    unsafe {
        let inner = &mut *variant.Anonymous.Anonymous;
        inner.vt = VT_BSTR;
        inner.Anonymous.bstrVal = ManuallyDrop::new(BSTR::from(text));
    }
    variant
}

/// VT_DISPATCH → 增加一个引用拿出来。
unsafe fn dispatch_of(variant: &VARIANT) -> Option<IDispatch> {
    unsafe {
        let inner = &*variant.Anonymous.Anonymous;
        if inner.vt == VT_DISPATCH {
            (*inner.Anonymous.pdispVal).clone()
        } else {
            None
        }
    }
}

/// VT_BSTR → String（`as string`）。
unsafe fn string_of(variant: &VARIANT) -> Option<String> {
    unsafe {
        let inner = &*variant.Anonymous.Anonymous;
        if inner.vt == VT_BSTR {
            Some(inner.Anonymous.bstrVal.to_string())
        } else {
            None
        }
    }
}

/// Invoke 失败（DISP_E_EXCEPTION，例如 WScript 的 CreateShortcut 遇到扩展名不是 .lnk / .url 的文件）时，对象填进 EXCEPINFO 的
/// 几个字符串归调用方释放。windows crate 里它们是 `ManuallyDrop<BSTR>`，EXCEPINFO 析构时不会释放；C# 的 InvokeMember
/// （CLR 的 COM 异常）会释放。这里析构时先补上延迟填写的部分（pfnDeferredFillIn 非空时，按约定先调它），再释放三个字符串。
/// Invoke 成功时这些字段都是空的，释放空 BSTR 什么也不做。
struct ExceptionInfo(EXCEPINFO);

impl Drop for ExceptionInfo {
    fn drop(&mut self) {
        unsafe {
            if let Some(fill) = self.0.pfnDeferredFillIn.take() {
                let _ = fill(&mut self.0);
            }
            ManuallyDrop::drop(&mut self.0.bstrSource);
            ManuallyDrop::drop(&mut self.0.bstrDescription);
            ManuallyDrop::drop(&mut self.0.bstrHelpFile);
        }
    }
}

/// `Type.InvokeMember` 对 COM 对象：GetIDsOfNames + Invoke。参数按 IDispatch 的约定逆序放（这里最多一个）。
unsafe fn invoke(target: &IDispatch, name: &str, flags: DISPATCH_FLAGS, arguments: &mut [VARIANT]) -> Option<VARIANT> {
    let wide = text::to_wide(name);
    let names = [PCWSTR(wide.as_ptr())];
    let mut dispid = 0i32;
    unsafe {
        target.GetIDsOfNames(&GUID::zeroed(), names.as_ptr(), 1, LOCALE_USER_DEFAULT, &mut dispid).ok()?;
        let parameters = DISPPARAMS {
            rgvarg: if arguments.is_empty() { std::ptr::null_mut() } else { arguments.as_mut_ptr() },
            rgdispidNamedArgs: std::ptr::null_mut(),
            cArgs: arguments.len() as u32,
            cNamedArgs: 0,
        };
        let mut result = VARIANT::default();
        let mut exception = ExceptionInfo(EXCEPINFO::default());
        let mut argument_error = 0u32;
        match target.Invoke(
            dispid,
            &GUID::zeroed(),
            LOCALE_USER_DEFAULT,
            flags,
            &parameters,
            Some(&mut result),
            Some(&mut exception.0),
            Some(&mut argument_error),
        ) {
            Ok(()) => Some(result),
            Err(_) => {
                let _ = VariantClear(&mut result);
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apps::ensure_sta;

    #[test]
    fn folders_exist() {
        let [programs, common] = program_folders();
        assert!(programs.ends_with("Programs"), "{programs}");
        assert!(common.ends_with("Programs"), "{common}");
    }

    #[test]
    fn resolves_a_shortcut_like_wscript() {
        ensure_sta();
        let shell = WshShell::create().unwrap().expect("WScript.Shell 已注册");
        // 新建一个快捷方式（WScript.Shell 自己写），再读回来
        let dir = std::env::temp_dir().join(format!("screenmemo-native-lnk-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let link = dir.join("记事本 test.lnk");
        let windows = std::env::var("SystemRoot").unwrap();
        unsafe {
            let mut argument = bstr_variant(link.to_str().unwrap());
            let mut created = invoke(&shell.shell, "CreateShortcut", DISPATCH_METHOD, std::slice::from_mut(&mut argument)).unwrap();
            let _ = VariantClear(&mut argument);
            let shortcut = dispatch_of(&created).unwrap();
            let _ = VariantClear(&mut created);
            let mut value = bstr_variant(r"%SystemRoot%\System32\notepad.exe");
            let name = text::to_wide("TargetPath");
            let names = [PCWSTR(name.as_ptr())];
            let mut dispid = 0;
            shortcut.GetIDsOfNames(&GUID::zeroed(), names.as_ptr(), 1, LOCALE_USER_DEFAULT, &mut dispid).unwrap();
            let mut named = windows::Win32::System::Ole::DISPID_PROPERTYPUT;
            let parameters = DISPPARAMS { rgvarg: &mut value, rgdispidNamedArgs: &mut named, cArgs: 1, cNamedArgs: 1 };
            shortcut
                .Invoke(
                    dispid,
                    &GUID::zeroed(),
                    LOCALE_USER_DEFAULT,
                    windows::Win32::System::Com::DISPATCH_PROPERTYPUT,
                    &parameters,
                    None,
                    None,
                    None,
                )
                .unwrap();
            let _ = VariantClear(&mut value);
            invoke(&shortcut, "Save", DISPATCH_METHOD, &mut []).unwrap();
        }
        let target = shell.target_path(link.to_str().unwrap()).unwrap();
        assert!(target.eq_ignore_ascii_case(&format!(r"{windows}\System32\notepad.exe")), "{target}");
        // 不存在的 .lnk：WScript 照样给一个空的快捷方式对象，TargetPath 是空串
        assert_eq!(shell.target_path(dir.join("missing.lnk").to_str().unwrap()).as_deref(), Some(""));
        // 扩展名不对：CreateShortcut 报错 → None（C# 接住 TargetInvocationException，跳过）
        assert_eq!(shell.target_path(dir.join("x.txt").to_str().unwrap()), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 子进程里跑 [`exception_strings_probe`] 时设的环境变量。
    const PROBE: &str = "SCREENMEMO_NATIVE_EXCEPINFO_PROBE";
    const PROBE_CALLS: usize = 20_000;

    /// 本进程的私有内存（PROCESS_MEMORY_COUNTERS_EX.PrivateUsage）。
    fn private_bytes() -> usize {
        use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
        use windows::Win32::System::Threading::GetCurrentProcess;
        let mut counters = PROCESS_MEMORY_COUNTERS_EX { cb: size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32, ..Default::default() };
        unsafe {
            GetProcessMemoryInfo(
                GetCurrentProcess(),
                (&mut counters as *mut PROCESS_MEMORY_COUNTERS_EX).cast::<PROCESS_MEMORY_COUNTERS>(),
                counters.cb,
            )
            .unwrap();
        }
        counters.PrivateUsage
    }

    /// 真正量内存的部分：只在 [`failed_invokes_release_the_exception_strings`] 拉起的子进程里跑（单独一个进程、单线程，
    /// 别的测试并行分配内存不会干扰读数）。CreateShortcut 遇到扩展名不是 .lnk 的文件（开始菜单里按 8.3 短名匹配上 *.lnk 的
    /// x.lnk2 就是这样）返回 DISP_E_EXCEPTION，EXCEPINFO 里带着 source / description 两个 BSTR。
    #[test]
    #[ignore = "由 failed_invokes_release_the_exception_strings 在子进程里运行"]
    fn exception_strings_probe() {
        if std::env::var_os(PROBE).is_none() {
            return;
        }
        ensure_sta();
        let shell = WshShell::create().unwrap().expect("WScript.Shell 已注册");
        let file = std::env::temp_dir().join("screenmemo-native-probe.lnk2");
        let file = file.to_str().unwrap();
        // 先热身：COM、BSTR 缓存、堆都稳定下来
        for _ in 0..500 {
            assert_eq!(shell.target_path(file), None);
        }
        let before = private_bytes();
        for _ in 0..PROBE_CALLS {
            assert_eq!(shell.target_path(file), None);
        }
        let after = private_bytes();
        println!("growth={}", after.saturating_sub(before));
    }

    #[test]
    fn failed_invokes_release_the_exception_strings() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["apps::start_menu::tests::exception_strings_probe", "--exact", "--ignored", "--nocapture", "--test-threads=1"])
            .env(PROBE, "1")
            .output()
            .expect("run the probe");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(output.status.success(), "{stdout}\n{}", String::from_utf8_lossy(&output.stderr));
        // libtest 把 --nocapture 的输出接在 "test … ... " 后面，不一定在行首
        let growth: usize = stdout
            .split("growth=")
            .nth(1)
            .unwrap_or_else(|| panic!("probe printed no result: {stdout}"))
            .chars()
            .take_while(char::is_ascii_digit)
            .collect::<String>()
            .parse()
            .unwrap();
        // 不释放时每次约 170 字节（2 万次约 3.4 MB）；释放后基本不涨
        assert!(growth < PROBE_CALLS * 16, "{PROBE_CALLS} 次失败的 Invoke 后私有内存涨了 {growth} 字节");
    }
}

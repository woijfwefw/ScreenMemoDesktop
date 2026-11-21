//! 运行中进程那一路：`Process.GetProcesses()` 的顺序与 `ProcessName`、`MainWindowHandle != 0` 的判定。
//!
//! 顺序会影响结果：同一个 id 的进程先到先得（name / path 取第一个），而且字典的插入顺序决定了名字相同的应用排序后的先后
//! （List.Sort 不稳定）。.NET Framework 的 GetProcesses 把 NtQuerySystemInformation 的快照按 pid 放进 `Hashtable(60)`，
//! 再 `Values.CopyTo`（按桶号从大到小），所以顺序看上去是乱的——这里逐步模拟同一个 Hashtable。
//! Toolhelp 快照内部就是 NtQuerySystemInformation，顺序相同。
use std::collections::HashSet;
use windows::core::BOOL;
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindow, GetWindowThreadProcessId, IsWindowVisible, GW_OWNER};

use crate::text;

/// GetProcesses 快照里的一个进程。
pub struct ProcessEntry {
    pub pid: u32,
    /// `Process.ProcessName`（快照里的映像名按 GetProcessShortName 处理）。
    pub name: String,
}

/// `Process.GetProcesses()`：快照 + .NET 的顺序。快照失败时 .NET 抛异常（极少见），这里返回空表。
pub fn get_processes() -> Vec<ProcessEntry> {
    // .NET 的 GetProcesses 用到 ProcessManager，静态构造函数打开 SeDebugPrivilege（见 appid::ensure_debug_privilege）
    crate::appid::ensure_debug_privilege();
    let snapshot = snapshot();
    let pids: Vec<u32> = snapshot.iter().map(|entry| entry.pid).collect();
    let order = dotnet_order(&pids);
    let mut slots: Vec<Option<ProcessEntry>> = snapshot.into_iter().map(Some).collect();
    order.into_iter().filter_map(|index| slots[index].take()).collect()
}

fn snapshot() -> Vec<ProcessEntry> {
    let mut entries = Vec::new();
    unsafe {
        let Ok(handle) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return entries };
        let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut more = Process32FirstW(handle, &mut entry).is_ok();
        while more {
            let image = text::from_wide(&entry.szExeFile);
            entries.push(ProcessEntry { pid: entry.th32ProcessID, name: process_short_name(entry.th32ProcessID, &image) });
            more = Process32NextW(handle, &mut entry).is_ok();
        }
        let _ = CloseHandle(handle);
    }
    entries
}

/// NtProcessInfoHelper：快照里没有名字时 pid 0 叫 Idle、pid 4 叫 System；有名字时按 GetProcessShortName
/// （最后一个点之后是 .exe（OrdinalIgnoreCase）就去掉，取最后一个反斜杠之后）。
/// Toolhelp 给 pid 0 的名字是 "[System Process]"（NtQuerySystemInformation 里是空的），所以按 .NET 换成 Idle。
fn process_short_name(pid: u32, image: &str) -> String {
    if pid == 0 {
        return "Idle".to_string();
    }
    if image.is_empty() {
        return if pid == 4 { "System".to_string() } else { pid.to_string() };
    }
    let units: Vec<u16> = image.encode_utf16().collect();
    let mut slash: Option<usize> = None;
    let mut period: Option<usize> = None;
    for (index, &unit) in units.iter().enumerate() {
        if unit == u16::from(b'\\') {
            slash = Some(index);
        } else if unit == u16::from(b'.') {
            period = Some(index);
        }
    }
    // 名字的结尾（不含）
    let end = match period {
        Some(period) if text::equals_ordinal_ignore_case(&String::from_utf16_lossy(&units[period..]), ".exe") => period,
        _ => units.len(),
    };
    let start = slash.map_or(0, |slash| slash + 1);
    if start >= end {
        return String::new();
    }
    String::from_utf16_lossy(&units[start..end])
}

/// .NET Framework 的 System.Collections.Hashtable（只插入、不删除）：返回按 `Values.CopyTo` 顺序排列的下标。
fn dotnet_order(pids: &[u32]) -> Vec<usize> {
    let mut table = Hashtable::with_capacity(60);
    for (index, &pid) in pids.iter().enumerate() {
        // processInfos[processId] = info：键是 int（ToInt32），重复的 pid 覆盖原值、位置不变
        table.set(pid as i32, index);
    }
    table.values_in_copy_order()
}

const HASH_PRIME: u32 = 101;

/// HashHelpers.primes
const PRIMES: [i32; 72] = [
    3, 7, 11, 17, 23, 29, 37, 47, 59, 71, 89, 107, 131, 163, 197, 239, 293, 353, 431, 521, 631, 761, 919, 1103, 1327, 1597, 1931, 2333,
    2801, 3371, 4049, 4861, 5839, 7013, 8419, 10103, 12143, 14591, 17519, 21023, 25229, 30293, 36353, 43627, 52361, 62851, 75431, 90523,
    108631, 130363, 156437, 187751, 225307, 270371, 324449, 389357, 467237, 560689, 672827, 807403, 968897, 1162687, 1395263, 1674319,
    2009191, 2411033, 2893249, 3471899, 4166287, 4999559, 5999471, 7199369,
];

fn is_prime(candidate: i32) -> bool {
    if candidate & 1 == 0 {
        return candidate == 2;
    }
    let limit = (candidate as f64).sqrt() as i32;
    let mut divisor = 3;
    while divisor <= limit {
        if candidate % divisor == 0 {
            return false;
        }
        divisor += 2;
    }
    true
}

/// HashHelpers.GetPrime
fn get_prime(min: i32) -> i32 {
    if let Some(&prime) = PRIMES.iter().find(|&&prime| prime >= min) {
        return prime;
    }
    let mut candidate = min | 1;
    while candidate < i32::MAX {
        if is_prime(candidate) && (candidate - 1) % HASH_PRIME as i32 != 0 {
            return candidate;
        }
        candidate += 2;
    }
    min
}

#[derive(Clone, Copy, Default)]
struct Bucket {
    key: Option<i32>,
    value: usize,
    hash_coll: i32,
}

struct Hashtable {
    buckets: Vec<Bucket>,
    count: i32,
    load_size: i32,
    load_factor: f32,
}

impl Hashtable {
    /// `new Hashtable(capacity)` = Hashtable(capacity, 1.0f)：loadFactor = 0.72f，桶数 = GetPrime(capacity / loadFactor)。
    fn with_capacity(capacity: i32) -> Self {
        let load_factor = 0.72f32;
        let raw_size = capacity as f32 / load_factor;
        let size = if raw_size > 3.0 { get_prime(raw_size as i32) } else { 3 };
        Hashtable { buckets: vec![Bucket::default(); size as usize], count: 0, load_size: (load_factor * size as f32) as i32, load_factor }
    }

    /// Insert(key, value, add: false)
    fn set(&mut self, key: i32, value: usize) {
        if self.count >= self.load_size {
            // expand()：ExpandPrime(buckets.Length) = GetPrime(2 * 旧大小)
            self.rehash(get_prime(2 * self.buckets.len() as i32));
        }
        let size = self.buckets.len() as u32;
        let hashcode = (key as u32) & 0x7FFF_FFFF;
        let seed = hashcode;
        let increment = 1 + (seed.wrapping_mul(HASH_PRIME) % (size - 1));
        let mut bucket = (seed % size) as usize;
        for _ in 0..size {
            let slot = &mut self.buckets[bucket];
            match slot.key {
                None => {
                    slot.key = Some(key);
                    slot.value = value;
                    slot.hash_coll |= hashcode as i32;
                    self.count += 1;
                    return;
                }
                Some(existing) if (slot.hash_coll & 0x7FFF_FFFF) as u32 == hashcode && existing == key => {
                    slot.value = value;
                    return;
                }
                Some(_) => {
                    if slot.hash_coll >= 0 {
                        slot.hash_coll |= i32::MIN;
                    }
                }
            }
            bucket = ((bucket as u64 + increment as u64) % size as u64) as usize;
        }
    }

    /// rehash(newsize, forceNewHashCode: false)：按旧桶号从小到大 putEntry。
    fn rehash(&mut self, new_size: i32) {
        let size = new_size as u32;
        let mut buckets = vec![Bucket::default(); new_size as usize];
        for old in &self.buckets {
            let Some(key) = old.key else { continue };
            let hashcode = (old.hash_coll & 0x7FFF_FFFF) as u32;
            let increment = 1 + (hashcode.wrapping_mul(HASH_PRIME) % (size - 1));
            let mut bucket = (hashcode % size) as usize;
            loop {
                let slot = &mut buckets[bucket];
                if slot.key.is_none() {
                    slot.key = Some(key);
                    slot.value = old.value;
                    slot.hash_coll |= hashcode as i32;
                    break;
                }
                if slot.hash_coll >= 0 {
                    slot.hash_coll |= i32::MIN;
                }
                bucket = ((bucket as u64 + increment as u64) % size as u64) as usize;
            }
        }
        self.buckets = buckets;
        self.load_size = (self.load_factor * new_size as f32) as i32;
    }

    /// Values.CopyTo：桶号从大到小。
    fn values_in_copy_order(&self) -> Vec<usize> {
        self.buckets.iter().rev().filter(|bucket| bucket.key.is_some()).map(|bucket| bucket.value).collect()
    }
}

/// 有「主窗口」的进程：.NET 的 MainWindowFinder 对每个进程 EnumWindows，找属于它、没有 owner 且可见的顶层窗口。
/// 一次 EnumWindows 收齐所有这样的 pid，结果相同（C# 逐个进程各枚举一次，只是更慢）。
pub fn main_window_pids() -> HashSet<u32> {
    let mut pids: HashSet<u32> = HashSet::new();
    unsafe extern "system" fn visit(window: HWND, state: LPARAM) -> BOOL {
        let pids = unsafe { &mut *(state.0 as *mut HashSet<u32>) };
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
        let owned = unsafe { GetWindow(window, GW_OWNER) }.is_ok_and(|owner| !owner.is_invalid());
        if !owned && unsafe { IsWindowVisible(window) }.as_bool() {
            pids.insert(pid);
        }
        BOOL(1)
    }
    unsafe {
        let _ = EnumWindows(Some(visit), LPARAM(&mut pids as *mut HashSet<u32> as isize));
    }
    pids
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(line: &str) -> Vec<u32> {
        line.split(',').map(|pid| pid.trim().parse().unwrap()).collect()
    }

    #[test]
    fn order_matches_dotnet_get_processes() {
        // 探针在同一时刻取的 Toolhelp 顺序（T）和 Process.GetProcesses() 的顺序（P），503 个进程
        let fixture = include_str!("testdata/process_order.txt");
        let lines: Vec<&str> = fixture.lines().filter(|line| !line.starts_with('#')).collect();
        let snapshot = parse(lines[0].strip_prefix("T:").unwrap());
        let expected = parse(lines[1].strip_prefix("P:").unwrap());
        let order: Vec<u32> = dotnet_order(&snapshot).into_iter().map(|index| snapshot[index]).collect();
        assert_eq!(order, expected);
    }

    #[test]
    fn small_tables_and_duplicates() {
        // 3 个进程：初始 89 个桶，pid % 89 的桶号从大到小
        let order: Vec<usize> = dotnet_order(&[4, 100, 88]);
        assert_eq!(order, vec![2, 1, 0]);
        // 重复 pid：值被覆盖，位置不变
        assert_eq!(dotnet_order(&[4, 4]), vec![1]);
        assert_eq!(dotnet_order(&[]), Vec::<usize>::new());
    }

    #[test]
    fn primes_and_growth() {
        assert_eq!(get_prime(83), 89);
        assert_eq!(get_prime(178), 197);
        assert_eq!(get_prime(7_199_370) % 2, 1);
        let mut table = Hashtable::with_capacity(60);
        assert_eq!((table.buckets.len(), table.load_size), (89, 64));
        for pid in 0..65 {
            table.set(pid * 4, pid as usize);
        }
        assert_eq!((table.buckets.len(), table.load_size), (197, 141));
    }

    #[test]
    fn short_names() {
        assert_eq!(process_short_name(0, "[System Process]"), "Idle");
        assert_eq!(process_short_name(4, "System"), "System");
        assert_eq!(process_short_name(4, ""), "System");
        assert_eq!(process_short_name(77, ""), "77");
        assert_eq!(process_short_name(10, "Code.EXE"), "Code");
        assert_eq!(process_short_name(10, "app.v2.exe"), "app.v2");
        assert_eq!(process_short_name(10, "Registry"), "Registry");
        assert_eq!(process_short_name(10, "tool.com"), "tool.com");
        assert_eq!(process_short_name(10, "微信.exe"), "微信");
    }

    #[test]
    fn this_process_is_listed_with_its_name() {
        let me = std::process::id();
        let processes = get_processes();
        let entry = processes.iter().find(|entry| entry.pid == me).expect("自己的进程在快照里");
        assert!(!entry.name.is_empty() && !entry.name.to_ascii_lowercase().ends_with(".exe"));
    }
}

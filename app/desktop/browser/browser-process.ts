/**
 * 宿主是被哪个浏览器进程拉起来的（复审 host-ext#1）：扩展只报品牌，认不出品牌的 Chromium 分支（Whale、Yandex、360 极速 X…）
 * 一律报 chromium，宿主光凭品牌不知道它是不是「记录范围」里被排除的那个 exe。浏览器拉起宿主的链是固定的：
 *   - Windows：浏览器主进程 → `cmd /d /c <启动器>.cmd` → node.exe（宿主）。从 process.ppid（cmd.exe）往上走，
 *     跳过 cmd / node / PowerShell 这类启动器，第一个别的进程就是浏览器；返回它的 exe 名（小写，和截图时的 app_id 同一种写法）。
 *   - macOS：浏览器主进程 → 启动器 sh，它 exec node，所以父进程就是浏览器；返回它所在 .app 的 bundle id（同样是 app_id 的写法），
 *     不在 .app 里就返回可执行文件名。
 *   - 别的平台、查不到（没有 PowerShell、超时、权限）返回 null：宿主退回按品牌推断（browserAppExclusion）。
 * 只读进程名和父进程 id，不读命令行、不读别的进程的任何内容。
 */
import { execFile } from "node:child_process";
import { basename } from "node:path";

export type ProcessRow = { pid: number; ppid: number; name: string };

/** 浏览器和宿主之间的启动器：往上找时跳过 */
const WINDOWS_LAUNCHERS = new Set(["cmd.exe", "node.exe", "powershell.exe", "pwsh.exe", "conhost.exe"]);
const POSIX_LAUNCHERS = new Set(["sh", "bash", "zsh", "dash", "env", "node"]);
const MAX_DEPTH = 6;
const TIMEOUT_MS = 10_000;

/** 一个进程名是不是启动器（Windows 按 exe 名，别的平台按可执行文件名，登录 shell 的「-zsh」也算） */
export function isLauncher(name: string, platform: string): boolean {
  const base = basename(name.replace(/\\/g, "/")).toLowerCase();
  return platform === "win32" ? WINDOWS_LAUNCHERS.has(base) : POSIX_LAUNCHERS.has(base.replace(/^-/, ""));
}

/** 从 start 往上走，跳过启动器，返回第一个别的进程；链断了、成环、太深返回 null */
export function browserProcessOf(rows: Iterable<ProcessRow>, start: number, platform: string): ProcessRow | null {
  const table = new Map<number, ProcessRow>();
  for (const row of rows) table.set(row.pid, row);
  const seen = new Set<number>();
  let pid = start;
  for (let depth = 0; depth < MAX_DEPTH && pid > 0 && !seen.has(pid); depth += 1) {
    seen.add(pid);
    const row = table.get(pid);
    if (!row) return null;
    if (!isLauncher(row.name, platform)) return row;
    pid = row.ppid;
  }
  return null;
}

/** PowerShell 输出的「pid<TAB>ppid<TAB>name」行（读不懂的行跳过） */
export function parseProcessTable(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [pid, ppid, ...name] = line.split("\t");
    const row = { pid: Number(pid), ppid: Number(ppid), name: name.join("\t").trim() };
    if (Number.isSafeInteger(row.pid) && row.pid > 0 && Number.isSafeInteger(row.ppid) && row.ppid >= 0 && row.name) rows.push(row);
  }
  return rows;
}

/** macOS：可执行文件路径 → 它所在的最外层 .app（Chrome 的辅助进程在 Framework 里套着的 .app 里，取外面那个）；不在 .app 里为 null */
export function appBundleOf(executable: string): string | null {
  const match = /^(.*?\.app)(?:\/|$)/i.exec(executable);
  return match ? match[1] : null;
}

function run(file: string, args: string[], timeout = TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: "utf8", windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function windowsBrowser(start: number): Promise<string | null> {
  // 一次取全部进程的 id、父进程 id 和名字（只取这三列，几百个进程也就几十 KB）；输出按 UTF-8，名字里有中文也不乱码
  const script = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; "
    + "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name | "
    + "ForEach-Object { '' + $_.ProcessId + [char]9 + $_.ParentProcessId + [char]9 + $_.Name }";
  const text = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
  return browserProcessOf(parseProcessTable(text), start, "win32")?.name.toLowerCase() ?? null;
}

async function macBrowser(start: number): Promise<string | null> {
  let pid = start;
  for (let depth = 0; depth < MAX_DEPTH && pid > 1; depth += 1) {
    const line = (await run("ps", ["-o", "ppid=,comm=", "-p", String(pid)])).trim();
    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (!match) return null;
    const command = match[2].trim();
    if (isLauncher(command, "darwin")) {
      pid = Number(match[1]);
      continue;
    }
    const bundle = appBundleOf(command);
    if (!bundle) return basename(command) || null;
    const id = (await run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", `${bundle}/Contents/Info.plist`])).trim();
    return id || null;
  }
  return null;
}

/** 拉起宿主的浏览器进程（见文件头）；查不到返回 null，从不抛错 */
export async function browserProcessApp(platform: string = process.platform, start: number = process.ppid): Promise<string | null> {
  try {
    if (platform === "win32") return await windowsBrowser(start);
    if (platform === "darwin") return await macBrowser(start);
    return null;
  } catch {
    return null;
  }
}

/** 查不到时隔多久再查（第 1、2、3 次重查），之后不再查 */
export const LOOKUP_RETRY_MS = [30_000, 2 * 60_000, 10 * 60_000] as const;

type Timers = {
  set: (callback: () => void, ms: number) => unknown;
  clear: (timer: unknown) => void;
};

const realTimers: Timers = {
  set: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    // 不让重查拖住宿主退出（stdin 结束后就该退了）
    timer.unref?.();
    return timer;
  },
  clear: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

/**
 * 宿主认浏览器进程（复审 host-ext#1 跟进）：只在需要时查（排除了应用），第一次的结果由 first() 给出、只查一次。
 * 查到 null（PowerShell 超时——开机时浏览器自启、恢复会话、系统很忙；被 AppLocker 之类禁了；进程链一时没对上）不当最终结果：
 * 按 LOOKUP_RETRY_MS 退避重查，查到了就交给 onFound（宿主据此 setBrowserApp，和改了设置一样换会话）。
 * 不然一次失败就在宿主存活期间（扩展端口开着时可以是整个浏览器会话）一直按品牌推断，品牌认不出时可能一直只写守卫要用的行。
 */
export class BrowserAppLookup {
  private firstLookup: Promise<string | null> | null = null;
  private retries = 0;
  private timer: unknown = null;
  private stopped = false;
  private found: string | null = null;
  private listener: ((app: string) => void) | null = null;

  constructor(
    private readonly query: () => Promise<string | null> = () => browserProcessApp(),
    private readonly delays: readonly number[] = LOOKUP_RETRY_MS,
    private readonly timers: Timers = realTimers,
  ) {}

  /** 第一次查的结果（只查一次；查不到时后台开始重查） */
  first(): Promise<string | null> {
    return this.firstLookup ??= this.attempt();
  }

  /** 重查查到了就回调（已经查到过的立刻回调）；只回调一次 */
  onFound(listener: (app: string) => void): void {
    this.listener = listener;
    if (this.found !== null) listener(this.found);
  }

  /** 宿主退出：不再重查 */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }

  private async run(): Promise<string | null> {
    try {
      return await this.query();
    } catch {
      return null;
    }
  }

  private async attempt(): Promise<string | null> {
    const app = await this.run();
    if (app === null) this.schedule();
    return app;
  }

  private schedule(): void {
    if (this.stopped || this.timer !== null || this.retries >= this.delays.length) return;
    const delay = this.delays[this.retries];
    this.retries += 1;
    this.timer = this.timers.set(() => {
      this.timer = null;
      void this.retry();
    }, delay);
  }

  private async retry(): Promise<void> {
    if (this.stopped) return;
    const app = await this.run();
    if (this.stopped) return;
    if (app === null) {
      this.schedule();
      return;
    }
    this.found = app;
    this.listener?.(app);
  }
}

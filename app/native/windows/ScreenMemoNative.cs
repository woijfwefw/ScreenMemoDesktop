using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

// csc 据此生成 exe 的 Win32 版本资源（FileDescription / ProductName）。通知区域设置、系统通知的来源都显示这个名字，
// 没有它就显示成 screenmemo-native.exe，用户认不出是 ScreenMemo
[assembly: AssemblyTitle("ScreenMemo")]
[assembly: AssemblyDescription("ScreenMemo")]
[assembly: AssemblyProduct("ScreenMemo")]

internal static class ScreenMemoNative
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr window, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLength(IntPtr window);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")]
    private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll")]
    private static extern bool DestroyIcon(IntPtr icon);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool AllowSetForegroundWindow(int processId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindow(string className, string windowName);

    /// <summary>AllowSetForegroundWindow 的 ASFW_ANY：任何进程都可以把自己的窗口设成前台。</summary>
    private const int ASFW_ANY = -1;

    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer
    {
        MaxJsonLength = Int32.MaxValue
    };

    // 响应行（主线程）和录制图标的事件行（图标线程）都写 stdout，必须整行互斥，不能交错
    private static readonly object OutputLock = new object();

    [STAThread]
    private static void Main()
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        SetProcessDPIAware();
        // 正常退出（stdin 关闭、Ctrl+C）时把托盘图标收掉，避免通知区域留下残影
        AppDomain.CurrentDomain.ProcessExit += (sender, e) => RecordingIndicator.Shutdown();
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            object id = null;
            try
            {
                var request = Json.Deserialize<Dictionary<string, object>>(line);
                id = request["id"];
                object argsValue;
                var args = request.TryGetValue("args", out argsValue)
                    ? argsValue as Dictionary<string, object>
                    : new Dictionary<string, object>();
                var result = Handle((string)request["operation"], args ?? new Dictionary<string, object>());
                WriteLine(new { id = id, result = result });
            }
            catch (Exception error)
            {
                WriteLine(new { id = id, error = error.GetBaseException().Message });
            }
        }
        RecordingIndicator.Shutdown();
    }

    private static void WriteLine(object value)
    {
        var text = Json.Serialize(value);
        lock (OutputLock)
        {
            Console.Out.Write(text);
            Console.Out.Write('\n');
            Console.Out.Flush();
        }
    }

    private static object Handle(string operation, Dictionary<string, object> args)
    {
        switch (operation)
        {
            case "frontmost": return Frontmost();
            case "capture": return Capture();
            case "screenPermissionGranted": return ScreenPermissionGranted();
            case "requestPermission": return ScreenPermissionGranted();
            case "listInstalledApps": return ListInstalledApps();
            case "appIcon": return AppIcon(StringArg(args, "id"), StringArg(args, "path"));
            case "visionRecognize": throw new NotSupportedException("Vision OCR is only available on macOS.");
            case "showIndicator":
            {
                var stopLabel = StringArg(args, "stopLabel");
                if (String.IsNullOrEmpty(stopLabel)) throw new ArgumentException("A stop label is required.");
                object notice;
                var noticeArgs = args.TryGetValue("notice", out notice) ? notice as Dictionary<string, object> : null;
                RecordingIndicator.Show(
                    StringArg(args, "tooltip") ?? "ScreenMemo",
                    StringArg(args, "openLabel"),
                    stopLabel,
                    BoolArg(args, "promote"),
                    noticeArgs == null ? null : StringArg(noticeArgs, "title"),
                    noticeArgs == null ? null : StringArg(noticeArgs, "text"));
                return true;
            }
            case "hideIndicator":
                RecordingIndicator.Hide();
                return true;
            default: throw new ArgumentException("Unknown native operation: " + operation);
        }
    }

    /// <summary>
    /// 录制图标：通知区域里一个带红点的 ScreenMemo 图标，菜单里「打开」「停止」两项，点了就往 stdout 写一行事件。
    /// 图标跑在自己的 STA 线程上（Application.Run 消息循环），主线程照常阻塞读 stdin 处理请求。
    /// 另有两件一次性的事（每个助手进程最多各做一次，文案更新时再 show 不会重复）：
    /// - notice：图标可见后弹一次系统通知（Windows 10/11 把气泡提示显示成通知），点通知等同「打开 ScreenMemo」；
    /// - promote：Windows 11 默认把新图标收进「^」溢出区，在通知区域设置里把自己的条目标成显示（见 NotifyIconSettings），
    ///   结果用事件 promoted / promote-unavailable 告诉引擎。
    /// </summary>
    private static class RecordingIndicator
    {
        private static readonly object Gate = new object();
        private static readonly MethodInfo ShowContextMenuMethod =
            typeof(NotifyIcon).GetMethod("ShowContextMenu", BindingFlags.Instance | BindingFlags.NonPublic);
        /// <summary>Explorer 在后台给新图标建设置条目，最多等这么久（从任务栏就绪算起）。</summary>
        private static readonly TimeSpan PromoteTimeout = TimeSpan.FromSeconds(15);
        /// <summary>开机时任务栏可能还没建好，通知最多等它这么多秒；图标本身由 NotifyIcon 在任务栏建好时自动补上。</summary>
        private const int NoticeTrayWaitSeconds = 120;
        /// <summary>任务栏的窗口类名：它在，通知区域才能接收图标和通知。</summary>
        private const string TrayWindowClass = "Shell_TrayWnd";
        private static Control dispatcher;
        private static Thread thread;
        // 以下字段只在图标线程上读写
        private static NotifyIcon icon;
        private static Icon iconImage;
        private static IntPtr iconHandle = IntPtr.Zero;
        private static bool openAvailable;
        private static bool noticeShown;
        private static bool promotionStarted;
        private static System.Windows.Forms.Timer noticeTimer;

        public static void Show(string tooltip, string openLabel, string stopLabel, bool promote, string noticeTitle, string noticeText)
        {
            EnsureThread().Invoke((MethodInvoker)(() =>
            {
                Apply(tooltip, openLabel, stopLabel);
                // 每个助手进程只弹一次：语言切换后再 show 只是换文案
                if (!String.IsNullOrEmpty(noticeText) && !noticeShown)
                {
                    noticeShown = true;
                    ShowNoticeWhenTrayReady(noticeTitle ?? "", noticeText);
                }
                if (promote && !promotionStarted)
                {
                    promotionStarted = true;
                    StartPromotion();
                }
            }));
        }

        public static void Hide()
        {
            Control current;
            lock (Gate) current = dispatcher;
            if (current == null) return;
            current.Invoke((MethodInvoker)DisposeIcon);
        }

        public static void Shutdown()
        {
            Control current;
            Thread worker;
            lock (Gate)
            {
                current = dispatcher;
                worker = thread;
                dispatcher = null;
                thread = null;
            }
            if (current == null) return;
            try
            {
                current.Invoke((MethodInvoker)(() =>
                {
                    DisposeIcon();
                    current.Dispose();
                    Application.ExitThread();
                }));
            }
            catch (InvalidOperationException) { } // 也包括 ObjectDisposedException：图标线程已经结束
            worker.Join(2000);
        }

        private static Control EnsureThread()
        {
            lock (Gate)
            {
                if (dispatcher != null) return dispatcher;
                Control created = null;
                Exception failure = null;
                var ready = new ManualResetEvent(false);
                var worker = new Thread(() =>
                {
                    try
                    {
                        created = new Control();
                        // 取一次 Handle 才会真正建窗口，之后才能往这个线程 Invoke
                        var handle = created.Handle;
                    }
                    catch (Exception error)
                    {
                        failure = error;
                    }
                    ready.Set();
                    if (failure == null) Application.Run();
                });
                worker.SetApartmentState(ApartmentState.STA);
                worker.IsBackground = true;
                worker.Name = "ScreenMemo recording indicator";
                worker.Start();
                ready.WaitOne();
                ready.Close();
                if (failure != null) throw new InvalidOperationException("The recording indicator could not start.", failure);
                dispatcher = created;
                thread = worker;
                return created;
            }
        }

        private static void Apply(string tooltip, string openLabel, string stopLabel)
        {
            if (icon == null)
            {
                iconImage = CreateRecordingIcon();
                icon = new NotifyIcon { Icon = iconImage };
                // 右键由 NotifyIcon 自己弹菜单；左键单击也弹同一个菜单
                icon.MouseUp += (sender, e) =>
                {
                    if (e.Button != MouseButtons.Left || ShowContextMenuMethod == null) return;
                    try { ShowContextMenuMethod.Invoke(icon, null); }
                    catch (TargetInvocationException) { }
                };
                // 点开机通知等同菜单里的「打开 ScreenMemo」（菜单里没有「打开」时什么也不做）
                icon.BalloonTipClicked += (sender, e) =>
                {
                    if (openAvailable) OpenApp();
                };
            }
            // NotifyIcon.Text 超过 63 个字符会抛异常
            icon.Text = tooltip.Length > 63 ? tooltip.Substring(0, 63) : tooltip;
            var menu = new ContextMenu();
            openAvailable = !String.IsNullOrEmpty(openLabel);
            if (openAvailable)
                menu.MenuItems.Add(new MenuItem(MenuText(openLabel), (sender, e) => OpenApp()));
            menu.MenuItems.Add(new MenuItem(MenuText(stopLabel), (sender, e) => Emit("stop")));
            var previous = icon.ContextMenu;
            icon.ContextMenu = menu;
            if (previous != null) previous.Dispose();
            icon.Visible = true;
        }

        private static void OpenApp()
        {
            // 应用由引擎（后台的 node，不是前台进程）拉起，按 Windows 的前台锁规则它的窗口拿不到前台，
            // 只会在任务栏闪烁。点菜单 / 通知这一刻前台权限在助手这边，趁现在把它放给接下来拉起 / 唤醒的应用
            AllowSetForegroundWindow(ASFW_ANY);
            Emit("open");
        }

        private static bool TrayReady()
        {
            return FindWindow(TrayWindowClass, null) != IntPtr.Zero;
        }

        /// <summary>
        /// 图标可见后弹一次系统通知。开机时任务栏可能还没建好：那时候弹的通知会丢（图标会由 NotifyIcon 在任务栏建好时补上），
        /// 所以等任务栏在了再弹，最多等 NoticeTrayWaitSeconds 秒。
        /// </summary>
        private static void ShowNoticeWhenTrayReady(string title, string text)
        {
            StopNoticeTimer();
            if (TrayReady())
            {
                ShowNotice(title, text);
                return;
            }
            var waited = 0;
            var timer = new System.Windows.Forms.Timer { Interval = 1000 };
            timer.Tick += (sender, e) =>
            {
                waited += 1;
                var ready = TrayReady();
                if (!ready && waited < NoticeTrayWaitSeconds) return;
                StopNoticeTimer();
                if (ready) ShowNotice(title, text);
            };
            noticeTimer = timer;
            timer.Start();
        }

        private static void ShowNotice(string title, string text)
        {
            if (icon == null) return;
            // NOTIFYICONDATA 的标题最多 63 个字符、正文最多 255 个；超出的部分系统也显示不了
            if (title.Length > 63) title = title.Substring(0, 63);
            if (text.Length > 255) text = text.Substring(0, 255);
            try { icon.ShowBalloonTip(10000, title, text, ToolTipIcon.None); }
            catch (ArgumentException) { } // 正文为空等：不弹，图标照常
        }

        private static void StopNoticeTimer()
        {
            if (noticeTimer == null) return;
            noticeTimer.Stop();
            noticeTimer.Dispose();
            noticeTimer = null;
        }

        /// <summary>
        /// 在后台线程里把自己的条目提到通知区域的可见部分，不阻塞请求处理。Explorer 是异步建条目的，所以等任务栏就绪后
        /// 最多再轮询 PromoteTimeout；找到就写 IsPromoted=1，输出 promoted；找不到（Windows 10 没有这个设置、超时）输出 promote-unavailable。
        /// </summary>
        private static void StartPromotion()
        {
            var own = NotifyIconSettings.OwnExecutablePaths();
            var worker = new Thread(() =>
            {
                var promoted = false;
                try
                {
                    var trayWait = Stopwatch.StartNew();
                    while (!TrayReady() && trayWait.Elapsed < TimeSpan.FromSeconds(NoticeTrayWaitSeconds)) Thread.Sleep(500);
                    promoted = NotifyIconSettings.PromoteWithin(own, PromoteTimeout);
                }
                catch (Exception) { } // 后台线程的未处理异常会让整个助手退出，录制图标也就没了：宁可报 promote-unavailable
                try { Emit(promoted ? "promoted" : "promote-unavailable"); }
                catch (Exception) { } // stdout 已经关了（引擎没了），助手自己也马上要退出
            });
            worker.IsBackground = true;
            worker.Name = "ScreenMemo tray promotion";
            worker.Start();
        }

        private static string MenuText(string label)
        {
            return label.Replace("&", "&&");
        }

        private static void Emit(string action)
        {
            WriteLine(new Dictionary<string, object> { { "event", "indicator" }, { "action", action } });
        }

        private static void DisposeIcon()
        {
            StopNoticeTimer();
            if (icon != null)
            {
                var menu = icon.ContextMenu;
                icon.Visible = false;
                icon.Dispose();
                if (menu != null) menu.Dispose();
                icon = null;
            }
            if (iconImage != null)
            {
                iconImage.Dispose();
                iconImage = null;
            }
            if (iconHandle != IntPtr.Zero)
            {
                DestroyIcon(iconHandle);
                iconHandle = IntPtr.Zero;
            }
        }

        /// <summary>应用图标右下角叠一个红色圆点；没有内嵌图标时就是一个红色圆点。运行时用 GDI+ 画，不依赖安装包里的其他文件。</summary>
        private static Icon CreateRecordingIcon()
        {
            var size = SystemInformation.SmallIconSize;
            using (var bitmap = new Bitmap(size.Width, size.Height, PixelFormat.Format32bppArgb))
            {
                using (var graphics = Graphics.FromImage(bitmap))
                {
                    graphics.Clear(Color.Transparent);
                    graphics.SmoothingMode = SmoothingMode.AntiAlias;
                    graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    var drewApp = DrawAppIcon(graphics, size);
                    float diameter = drewApp ? size.Width * 0.58f : size.Width * 0.8f;
                    float x = drewApp ? size.Width - diameter : (size.Width - diameter) / 2f;
                    float y = drewApp ? size.Height - diameter : (size.Height - diameter) / 2f;
                    float ring = Math.Max(1f, size.Width / 16f);
                    using (var border = new SolidBrush(Color.White))
                        graphics.FillEllipse(border, x, y, diameter - 0.5f, diameter - 0.5f);
                    using (var dot = new SolidBrush(Color.FromArgb(232, 17, 35)))
                        graphics.FillEllipse(dot, x + ring, y + ring, diameter - 2 * ring - 0.5f, diameter - 2 * ring - 0.5f);
                }
                iconHandle = bitmap.GetHicon();
                return Icon.FromHandle(iconHandle);
            }
        }

        private static bool DrawAppIcon(Graphics graphics, Size size)
        {
            try
            {
                using (var image = LoadAppIcon(size))
                {
                    if (image == null) return false;
                    graphics.DrawImage(image, new Rectangle(0, 0, size.Width, size.Height));
                    return true;
                }
            }
            catch (ArgumentException) { return false; }
            catch (IOException) { return false; }
            catch (ExternalException) { return false; }
        }

        /// <summary>
        /// 从内嵌的 icon.ico 里挑最合适的一帧：不小于目标尺寸里最小的，没有就取最大的。
        /// 应用图标的帧都是 PNG 压缩的，.NET Framework 的 Icon.ToBitmap 解不了，所以自己解目录、交给 GDI+ 解 PNG。
        /// </summary>
        private static Bitmap LoadAppIcon(Size size)
        {
            byte[] bytes;
            using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("ScreenMemo.AppIcon.ico"))
            {
                if (stream == null) return null;
                using (var copy = new MemoryStream())
                {
                    stream.CopyTo(copy);
                    bytes = copy.ToArray();
                }
            }
            if (bytes.Length < 6) return null;
            int count = BitConverter.ToUInt16(bytes, 4);
            int best = -1;
            int bestWidth = 0;
            for (var index = 0; index < count && 6 + index * 16 + 16 <= bytes.Length; index++)
            {
                int width = bytes[6 + index * 16] == 0 ? 256 : bytes[6 + index * 16];
                bool better = best < 0
                    || (width >= size.Width && (bestWidth < size.Width || width < bestWidth))
                    || (bestWidth < size.Width && width > bestWidth);
                if (!better) continue;
                best = index;
                bestWidth = width;
            }
            if (best < 0) return null;
            int length = BitConverter.ToInt32(bytes, 6 + best * 16 + 8);
            int offset = BitConverter.ToInt32(bytes, 6 + best * 16 + 12);
            if (offset < 0 || length <= 0 || offset + length > bytes.Length) return null;
            bool png = length > 8 && bytes[offset] == 0x89 && bytes[offset + 1] == 0x50
                && bytes[offset + 2] == 0x4E && bytes[offset + 3] == 0x47;
            if (png)
            {
                using (var frame = new MemoryStream(bytes, offset, length))
                using (var image = Image.FromStream(frame))
                    return new Bitmap(image);
            }
            using (var whole = new MemoryStream(bytes))
            using (var icon = new Icon(whole, size))
                return icon.ToBitmap();
        }
    }

    private static string StringArg(Dictionary<string, object> args, string key)
    {
        object value;
        return args.TryGetValue(key, out value) ? value as string : null;
    }

    private static bool BoolArg(Dictionary<string, object> args, string key)
    {
        object value;
        return args.TryGetValue(key, out value) && value is bool && (bool)value;
    }

    private static object Frontmost()
    {
        var window = GetForegroundWindow();
        uint pid;
        GetWindowThreadProcessId(window, out pid);
        string appId = null;
        if (pid != 0)
        {
            try
            {
                using (var process = Process.GetProcessById((int)pid))
                    appId = ProcessAppId(process);
            }
            catch (ArgumentException) { }
            catch (System.ComponentModel.Win32Exception) { }
        }
        var title = new StringBuilder(GetWindowTextLength(window) + 1);
        GetWindowText(window, title, title.Capacity);
        return new { appId = appId, windowTitle = title.Length == 0 ? null : title.ToString(), pid = pid };
    }

    private static bool ScreenPermissionGranted()
    {
        var desktop = OpenInputDesktop(0, false, 0x0001);
        if (desktop == IntPtr.Zero) return false;
        CloseDesktop(desktop);
        return true;
    }

    private static object Capture()
    {
        if (!ScreenPermissionGranted())
            throw new InvalidOperationException("The input desktop is not accessible for screen capture.");
        var screen = Screen.PrimaryScreen;
        if (screen == null) throw new InvalidOperationException("No primary display is available.");
        var bounds = screen.Bounds;
        using (var bitmap = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb))
        using (var graphics = Graphics.FromImage(bitmap))
        using (var bytes = new MemoryStream())
        {
            graphics.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size, CopyPixelOperation.SourceCopy);
            bitmap.Save(bytes, ImageFormat.Png);
            return new { bytes = Convert.ToBase64String(bytes.ToArray()), width = bitmap.Width, height = bitmap.Height };
        }
    }

    private static string ProcessPath(Process process)
    {
        try { return process.MainModule.FileName; }
        catch (System.ComponentModel.Win32Exception) { return null; }
        catch (InvalidOperationException) { return null; }
    }

    private static string ProcessAppId(Process process)
    {
        var path = ProcessPath(process);
        return (path == null ? process.ProcessName + ".exe" : Path.GetFileName(path)).ToLowerInvariant();
    }

    private sealed class AppInfo
    {
        public string id { get; set; }
        public string name { get; set; }
        public string path { get; set; }
    }

    private static AppInfo[] ListInstalledApps()
    {
        var apps = new Dictionary<string, AppInfo>(StringComparer.OrdinalIgnoreCase);
        var shellType = Type.GetTypeFromProgID("WScript.Shell");
        object shell = shellType == null ? null : Activator.CreateInstance(shellType);
        try
        {
            if (shell != null)
            {
                var roots = new[]
                {
                    Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                    Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms)
                };
                foreach (var root in roots)
                {
                    if (!Directory.Exists(root)) continue;
                    foreach (var file in Directory.GetFiles(root, "*.lnk", SearchOption.AllDirectories))
                    {
                        object shortcut = null;
                        try
                        {
                            shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { file });
                            var target = shortcut.GetType().InvokeMember("TargetPath", BindingFlags.GetProperty, null, shortcut, null) as string;
                            if (String.IsNullOrEmpty(target) || !File.Exists(target) || !String.Equals(Path.GetExtension(target), ".exe", StringComparison.OrdinalIgnoreCase)) continue;
                            var id = Path.GetFileName(target).ToLowerInvariant();
                            if (!apps.ContainsKey(id)) apps[id] = new AppInfo { id = id, name = Path.GetFileNameWithoutExtension(file), path = target };
                        }
                        catch (COMException) { }
                        catch (TargetInvocationException) { }
                        finally { if (shortcut != null) Marshal.FinalReleaseComObject(shortcut); }
                    }
                }
            }
        }
        finally { if (shell != null) Marshal.FinalReleaseComObject(shell); }

        foreach (var process in Process.GetProcesses())
        {
            using (process)
            {
                try
                {
                    if (process.MainWindowHandle == IntPtr.Zero) continue;
                    var id = ProcessAppId(process);
                    if (apps.ContainsKey(id)) continue;
                    var path = ProcessPath(process);
                    var name = path == null ? process.ProcessName : FileVersionInfo.GetVersionInfo(path).FileDescription;
                    apps[id] = new AppInfo { id = id, name = String.IsNullOrEmpty(name) ? process.ProcessName : name, path = path };
                }
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
                catch (System.ComponentModel.Win32Exception) { }
            }
        }
        var result = new List<AppInfo>(apps.Values);
        result.Sort((a, b) => StringComparer.CurrentCultureIgnoreCase.Compare(a.name, b.name));
        return result.ToArray();
    }

    private static string AppIcon(string id, string path)
    {
        if (String.IsNullOrEmpty(path) || !File.Exists(path))
        {
            foreach (var app in ListInstalledApps())
            {
                if (String.Equals(app.id, id, StringComparison.OrdinalIgnoreCase))
                {
                    path = app.path;
                    break;
                }
            }
        }
        if (String.IsNullOrEmpty(path) || !File.Exists(path)) return null;
        using (var icon = Icon.ExtractAssociatedIcon(path))
        {
            if (icon == null) return null;
            using (var source = icon.ToBitmap())
            using (var bitmap = new Bitmap(64, 64, PixelFormat.Format32bppArgb))
            using (var graphics = Graphics.FromImage(bitmap))
            using (var bytes = new MemoryStream())
            {
                graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
                graphics.DrawImage(source, new Rectangle(0, 0, 64, 64));
                bitmap.Save(bytes, ImageFormat.Png);
                return Convert.ToBase64String(bytes.ToArray());
            }
        }
    }
}

/// <summary>
/// Windows 11 的通知区域设置：HKCU\Control Panel\NotifyIconSettings 下每个托盘图标一个子键（Explorer 第一次见到图标时异步建好），
/// ExecutablePath 是图标所属的 exe，IsPromoted=1 表示显示在任务栏上、不收进「^」。Windows 10 没有这个键。
/// ExecutablePath 可能以 {KNOWNFOLDERID} 开头（例如 {6D809377-6AF0-444B-8957-A3773F02200E}\ScreenMemo\x.exe 是 Program Files、
/// {5CD7AEE2-2219-4A67-B85D-6C9CE15660CB} 是 %LOCALAPPDATA%\Programs），要展开成完整路径再和自己的 exe 比。
/// 展开和比较是纯函数（已知文件夹的解析由调用方传入），public 是为了让测试程序引用这个 exe 直接调用。
/// </summary>
public static class NotifyIconSettings
{
    public const string KeyPath = @"Control Panel\NotifyIconSettings";

    [DllImport("shell32.dll")]
    private static extern int SHGetKnownFolderPath([MarshalAs(UnmanagedType.LPStruct)] Guid folderId, uint flags, IntPtr token, out IntPtr path);

    /// <summary>KF_FLAG_DONT_VERIFY：只要路径，不检查文件夹在不在。</summary>
    private const uint KF_FLAG_DONT_VERIFY = 0x00004000;

    /// <summary>
    /// 把条目里的 ExecutablePath 展开成完整路径：开头是 {KNOWNFOLDERID} 就换成 knownFolder 解析出的文件夹，后面的部分接上；
    /// 不以 { 开头的原样返回；GUID 写坏了、解析不出来、值为空都返回 null。
    /// </summary>
    public static string ExpandExecutablePath(string value, Func<Guid, string> knownFolder)
    {
        if (String.IsNullOrEmpty(value)) return null;
        if (value[0] != '{') return value;
        var close = value.IndexOf('}');
        if (close < 0) return null;
        Guid id;
        if (!Guid.TryParse(value.Substring(0, close + 1), out id)) return null;
        var folder = knownFolder(id);
        if (String.IsNullOrEmpty(folder)) return null;
        var rest = value.Substring(close + 1).TrimStart('\\', '/');
        folder = folder.TrimEnd('\\', '/');
        return rest.Length == 0 ? folder : folder + "\\" + rest;
    }

    /// <summary>两个 Windows 路径是否指同一个文件：规范化（. / ..、/ 和 \、末尾分隔符）后不区分大小写比较；任一边不是合法路径就算不同。</summary>
    public static bool SamePath(string left, string right)
    {
        var a = NormalizePath(left);
        var b = NormalizePath(right);
        return a != null && b != null && String.Equals(a, b, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>条目的 ExecutablePath 展开后是不是 ownPaths 里的某一个（本进程 exe 的几种取法）。</summary>
    public static bool IsOwnEntry(string executablePath, IEnumerable<string> ownPaths, Func<Guid, string> knownFolder)
    {
        var expanded = ExpandExecutablePath(executablePath, knownFolder);
        if (expanded == null) return false;
        foreach (var own in ownPaths)
            if (SamePath(expanded, own)) return true;
        return false;
    }

    private static string NormalizePath(string path)
    {
        if (String.IsNullOrEmpty(path) || !Path.IsPathRooted(path)) return null;
        try { return Path.GetFullPath(path).TrimEnd('\\', '/'); }
        catch (ArgumentException) { return null; }
        catch (NotSupportedException) { return null; }
        catch (PathTooLongException) { return null; }
        catch (System.Security.SecurityException) { return null; }
    }

    /// <summary>SHGetKnownFolderPath；不认识的 GUID（或这个系统上没有的文件夹）返回 null。</summary>
    public static string KnownFolderPath(Guid id)
    {
        IntPtr buffer;
        var result = SHGetKnownFolderPath(id, KF_FLAG_DONT_VERIFY, IntPtr.Zero, out buffer);
        try { return result == 0 && buffer != IntPtr.Zero ? Marshal.PtrToStringUni(buffer) : null; }
        finally { if (buffer != IntPtr.Zero) Marshal.FreeCoTaskMem(buffer); }
    }

    /// <summary>本进程 exe 的路径（两种取法，去重）。</summary>
    public static string[] OwnExecutablePaths()
    {
        var paths = new List<string>();
        try { paths.Add(Application.ExecutablePath); }
        catch (Exception) { } // 取不到就靠下一种
        try
        {
            using (var process = Process.GetCurrentProcess())
            {
                var main = process.MainModule.FileName;
                if (!paths.Exists(path => SamePath(path, main))) paths.Add(main);
            }
        }
        catch (System.ComponentModel.Win32Exception) { }
        catch (InvalidOperationException) { }
        return paths.ToArray();
    }

    /// <summary>
    /// 扫一遍设置条目，ExecutablePath 是自己 exe 的都写 IsPromoted=1（同一个 exe 可能有几个条目，例如图标 UID 不同），返回写了几个。
    /// 别的子键只读 ExecutablePath，一概不改。
    /// </summary>
    public static int PromoteOwnEntries(IList<string> ownPaths)
    {
        var promoted = 0;
        using (var root = Registry.CurrentUser.OpenSubKey(KeyPath, false))
        {
            if (root == null) return 0;
            foreach (var name in root.GetSubKeyNames())
            {
                try
                {
                    string executable;
                    using (var entry = root.OpenSubKey(name, false))
                    {
                        if (entry == null) continue;
                        executable = entry.GetValue("ExecutablePath") as string;
                    }
                    if (!IsOwnEntry(executable, ownPaths, KnownFolderPath)) continue;
                    using (var entry = root.OpenSubKey(name, true))
                    {
                        if (entry == null) continue;
                        entry.SetValue("IsPromoted", 1, RegistryValueKind.DWord);
                        promoted += 1;
                    }
                }
                // 条目正被 Explorer 删掉、没有权限：跳过这一个
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
                catch (System.Security.SecurityException) { }
            }
        }
        return promoted;
    }

    /// <summary>每 500 ms 扫一次，直到写成（true）或超时（false）。</summary>
    public static bool PromoteWithin(IList<string> ownPaths, TimeSpan timeout)
    {
        var clock = Stopwatch.StartNew();
        for (;;)
        {
            if (PromoteOwnEntries(ownPaths) > 0) return true;
            if (clock.Elapsed >= timeout) return false;
            Thread.Sleep(500);
        }
    }
}

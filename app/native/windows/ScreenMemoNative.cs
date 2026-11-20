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
                RecordingIndicator.Show(StringArg(args, "tooltip") ?? "ScreenMemo", StringArg(args, "openLabel"), stopLabel);
                return true;
            }
            case "hideIndicator":
                RecordingIndicator.Hide();
                return true;
            case "indicatorNotice":
            {
                var text = StringArg(args, "text");
                if (String.IsNullOrEmpty(text)) throw new ArgumentException("A notice text is required.");
                return RecordingIndicator.Notify(StringArg(args, "title") ?? "", text);
            }
            default: throw new ArgumentException("Unknown native operation: " + operation);
        }
    }

    /// <summary>
    /// 录制图标：通知区域里一个带红点的 ScreenMemo 图标，菜单里「打开」「停止」两项，点了就往 stdout 写一行事件。
    /// 图标跑在自己的 STA 线程上（Application.Run 消息循环），主线程照常阻塞读 stdin 处理请求。
    /// </summary>
    private static class RecordingIndicator
    {
        private static readonly object Gate = new object();
        private static readonly MethodInfo ShowContextMenuMethod =
            typeof(NotifyIcon).GetMethod("ShowContextMenu", BindingFlags.Instance | BindingFlags.NonPublic);
        private static Control dispatcher;
        private static Thread thread;
        // 以下字段只在图标线程上读写
        private static NotifyIcon icon;
        private static Icon iconImage;
        private static IntPtr iconHandle = IntPtr.Zero;

        public static void Show(string tooltip, string openLabel, string stopLabel)
        {
            EnsureThread().Invoke((MethodInvoker)(() => Apply(tooltip, openLabel, stopLabel)));
        }

        public static void Hide()
        {
            Control current;
            lock (Gate) current = dispatcher;
            if (current == null) return;
            current.Invoke((MethodInvoker)DisposeIcon);
        }

        /// <summary>
        /// 在正在显示的图标上弹一条系统通知（Windows 10/11 上显示成通知中心的通知）。通知区域的新图标默认收在「^」隐藏的
        /// 图标里，任务栏上看不到，程序也没法把它钉出来，只能这样告诉用户。图标没在显示时什么都不做，返回 false。
        /// </summary>
        public static bool Notify(string title, string text)
        {
            Control current;
            lock (Gate) current = dispatcher;
            if (current == null) return false;
            var shown = false;
            current.Invoke((MethodInvoker)(() =>
            {
                if (icon == null || !icon.Visible) return;
                // 标题最多 63 个字符、正文最多 255 个（Shell_NotifyIcon 的上限），超过的截掉
                icon.BalloonTipTitle = Clip(title, 63);
                icon.BalloonTipText = Clip(text, 255);
                icon.BalloonTipIcon = ToolTipIcon.None;
                icon.ShowBalloonTip(10000);
                shown = true;
            }));
            return shown;
        }

        private static string Clip(string value, int length)
        {
            return value.Length > length ? value.Substring(0, length) : value;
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
            }
            // NotifyIcon.Text 超过 63 个字符会抛异常
            icon.Text = Clip(tooltip, 63);
            var menu = new ContextMenu();
            if (!String.IsNullOrEmpty(openLabel))
                menu.MenuItems.Add(new MenuItem(MenuText(openLabel), (sender, e) =>
                {
                    // 应用由引擎（后台的 node，不是前台进程）拉起，按 Windows 的前台锁规则它的窗口拿不到前台，
                    // 只会在任务栏闪烁。点菜单这一刻前台是助手自己（弹菜单时设过），趁现在把前台权限放给接下来拉起 / 唤醒的应用
                    AllowSetForegroundWindow(ASFW_ANY);
                    Emit("open");
                }));
            menu.MenuItems.Add(new MenuItem(MenuText(stopLabel), (sender, e) => Emit("stop")));
            var previous = icon.ContextMenu;
            icon.ContextMenu = menu;
            if (previous != null) previous.Dispose();
            icon.Visible = true;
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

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

    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer
    {
        MaxJsonLength = Int32.MaxValue
    };

    [STAThread]
    private static void Main()
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        SetProcessDPIAware();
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
                Console.WriteLine(Json.Serialize(new { id = id, result = result }));
            }
            catch (Exception error)
            {
                Console.WriteLine(Json.Serialize(new { id = id, error = error.GetBaseException().Message }));
            }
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
            default: throw new ArgumentException("Unknown native operation: " + operation);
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

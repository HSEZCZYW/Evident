using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Windows;
using System.Windows.Automation;
using Condition = System.Windows.Automation.Condition;

internal static class Program
{
    private static readonly Condition ControlFilter = new OrCondition(
        OfType(ControlType.Document), OfType(ControlType.Edit), OfType(ControlType.Button),
        OfType(ControlType.ComboBox), OfType(ControlType.Hyperlink), OfType(ControlType.MenuItem),
        OfType(ControlType.ScrollBar), OfType(ControlType.TabItem), OfType(ControlType.CheckBox),
        OfType(ControlType.RadioButton), OfType(ControlType.Slider));

    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    [MTAThread]
    private static void Main(string[] args)
    {
        Console.OutputEncoding = Encoding.UTF8;
        Native.SetProcessDpiAwarenessContext(new IntPtr(-4));
        var inspect = args.Contains("--inspect-window");
        var probe = args.Contains("--probe") || inspect;
        do
        {
            try
            {
                Console.WriteLine(JsonSerializer.Serialize(ReadTarget(probe, inspect), JsonOptions));
            }
            catch (Exception error) when (error is ElementNotAvailableException or COMException or InvalidOperationException)
            {
                if (probe) Console.Error.WriteLine(error.GetType().Name);
                Console.WriteLine("null");
            }
            if (!probe) Thread.Sleep(250);
        } while (!probe);
    }

    private static Target? ReadTarget(bool probe, bool inspect)
    {
        var window = inspect ? FindCodexWindow() : Native.GetForegroundWindow();
        if (window == IntPtr.Zero || Native.IsIconic(window) || !IsCodexWindow(window))
        {
            if (probe) Console.Error.WriteLine("No matching Codex window.");
            return null;
        }

        var root = AutomationElement.FromHandle(window);
        var frame = WindowFrame(window, root);
        var scale = Math.Max(1.0, Native.GetDpiForWindow(window) / 96.0);
        if (frame.IsEmpty || frame.Width < 360 * scale || frame.Height < 240 * scale) return null;

        var request = new CacheRequest { AutomationElementMode = AutomationElementMode.None };
        request.Add(AutomationElement.ControlTypeProperty);
        request.Add(AutomationElement.NameProperty);
        request.Add(AutomationElement.ClassNameProperty);
        request.Add(AutomationElement.BoundingRectangleProperty);
        request.Add(AutomationElement.IsOffscreenProperty);
        AutomationElementCollection accessible;
        using (request.Activate()) accessible = root.FindAll(TreeScope.Descendants, ControlFilter);

        var editors = new List<Rect>();
        var titles = new HashSet<string>(StringComparer.Ordinal);
        var documentTitles = new HashSet<string>(StringComparer.Ordinal);
        var controls = new HashSet<Position>();
        foreach (AutomationElement element in accessible)
        {
            var node = element.Cached;
            var rect = node.BoundingRectangle;
            if (node.IsOffscreen || rect.IsEmpty || !frame.IntersectsWith(rect)) continue;

            if (node.ControlType == ControlType.Document)
            {
                if (!string.IsNullOrWhiteSpace(node.Name)) documentTitles.Add(node.Name.Trim());
                continue;
            }
            if (node.ControlType == ControlType.Edit && node.ClassName.Split(' ').Contains("ProseMirror") &&
                rect.Bottom > frame.Top + frame.Height * 0.60 && rect.Width >= 220 * scale)
            {
                editors.Add(rect);
            }
            if (node.ClassName.Contains("px-conversation-title-inline", StringComparison.Ordinal) &&
                rect.Top < frame.Top + 115 * scale && !string.IsNullOrWhiteSpace(node.Name))
            {
                titles.Add(node.Name.Trim());
            }
            rect.Intersect(frame);
            if (rect.Width > 0 && rect.Height > 0) controls.Add(Position.From(rect));
        }

        if (titles.Count != 1 || editors.Count != 1 || !documentTitles.Contains(titles.Single()))
        {
            if (probe) Console.Error.WriteLine($"Visible conversation titles: {titles.Count}. Composers: {editors.Count}. Document titles: {documentTitles.Count}.");
            return null;
        }
        if (!inspect && Native.GetForegroundWindow() != window) return null;
        return new Target(window.ToString(), titles.Single(), Position.From(frame), controls.ToArray());
    }

    private static IntPtr FindCodexWindow()
    {
        var windows = new List<IntPtr>();
        foreach (var name in new[] { "ChatGPT", "Codex" })
        {
            foreach (var process in Process.GetProcessesByName(name))
            {
                using (process)
                {
                    var window = process.MainWindowHandle;
                    if (window != IntPtr.Zero && IsCodexWindow(window)) windows.Add(window);
                }
            }
        }
        return windows.Count == 1 ? windows[0] : IntPtr.Zero;
    }

    private static Rect WindowFrame(IntPtr window, AutomationElement root)
    {
        const int extendedFrameBounds = 9;
        if (Native.DwmGetWindowAttribute(window, extendedFrameBounds, out var bounds, Marshal.SizeOf<Native.ScreenRect>()) == 0 &&
            bounds.Right > bounds.Left && bounds.Bottom > bounds.Top)
            return new Rect(bounds.Left, bounds.Top, bounds.Right - bounds.Left, bounds.Bottom - bounds.Top);
        return root.Current.BoundingRectangle;
    }

    private static bool IsCodexWindow(IntPtr window)
    {
        Native.GetWindowThreadProcessId(window, out var pid);
        try
        {
            using var process = Process.GetProcessById((int)pid);
            if (process.ProcessName is not ("ChatGPT" or "Codex")) return false;
            var executable = process.MainModule?.FileName;
            return executable != null &&
                (executable.Contains(@"\WindowsApps\OpenAI.Codex_", StringComparison.OrdinalIgnoreCase) ||
                 executable.Contains(@"\WindowsApps\OpenAI.ChatGPT_", StringComparison.OrdinalIgnoreCase));
        }
        catch (Exception error) when (error is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            return false;
        }
    }

    private static Condition OfType(ControlType type) => new PropertyCondition(AutomationElement.ControlTypeProperty, type);

    private record Target(string WindowId, string Title, Position Frame, Position[] Controls);

    private record Position(int X, int Y, int Width, int Height)
    {
        internal static Position From(Rect rect)
        {
            var x = (int)Math.Floor(rect.Left);
            var y = (int)Math.Floor(rect.Top);
            return new(x, y, (int)Math.Ceiling(rect.Right) - x, (int)Math.Ceiling(rect.Bottom) - y);
        }
    }

    private static class Native
    {
        [StructLayout(LayoutKind.Sequential)]
        internal struct ScreenRect
        {
            internal int Left, Top, Right, Bottom;
        }

        [DllImport("dwmapi.dll")]
        internal static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out ScreenRect bounds, int size);

        [DllImport("user32.dll")]
        internal static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool IsIconic(IntPtr window);

        [DllImport("user32.dll")]
        internal static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

        [DllImport("user32.dll")]
        internal static extern uint GetDpiForWindow(IntPtr window);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    }
}

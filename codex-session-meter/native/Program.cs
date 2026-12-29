using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Win32;

internal static class Program
{
    internal const string Title = "Codex 浮动状态条";
    internal const string StartupName = "CodexSessionMeterOverlay";
    internal const string RunPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    [STAThread]
    private static void Main(string[] args)
    {
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        try
        {
            var configPath = Path.Combine(AppContext.BaseDirectory, "launch-settings.json");
            var config = args is ["--configure", var node, var worker, var tracker, ..]
                ? new Configuration(node, worker, tracker)
                : JsonSerializer.Deserialize<Configuration>(File.ReadAllText(configPath), Json)
                    ?? throw new InvalidOperationException("缺少启动配置");
            foreach (var file in new[] { config.Node, config.Worker, config.Tracker })
            {
                if (!File.Exists(file)) throw new FileNotFoundException("启动文件不存在", file);
            }
            if (args.FirstOrDefault() == "--configure") File.WriteAllText(configPath, JsonSerializer.Serialize(config, Json));
            if (args.Contains("--enable-startup")) SetStartup(true);

            using var mutex = new Mutex(true, @"Local\CodexSessionMeterOverlay", out var owner);
            if (!owner) return;
            using var overlay = new Meter(config);
            Application.Run(overlay);
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    internal static bool StartsAtLogin()
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunPath);
        return string.Equals(key?.GetValue(StartupName) as string, StartupCommand(), StringComparison.OrdinalIgnoreCase);
    }

    internal static void SetStartup(bool enabled)
    {
        using var key = Registry.CurrentUser.CreateSubKey(RunPath);
        if (enabled) key.SetValue(StartupName, StartupCommand());
        else key.DeleteValue(StartupName, throwOnMissingValue: false);
    }

    private static string StartupCommand() => $"\"{Environment.ProcessPath}\"";
}

internal sealed class Meter : ApplicationContext
{
    private readonly Configuration configuration;
    private readonly MeterWindow strip = new(false);
    private readonly MeterWindow popup = new(true);
    private readonly System.Windows.Forms.Timer refresh = new() { Interval = 120 };
    private readonly NotifyIcon tray;
    private readonly ToolStripMenuItem startup = new("随 Windows 登录启动") { CheckOnClick = true };
    private Process? worker;
    private Frame? frame;
    private int hovered = -1;
    private bool stopping;
    private DateTime retryAt;

    internal Meter(Configuration configuration)
    {
        this.configuration = configuration;
        _ = strip.Handle;
        var menu = new ContextMenuStrip();
        menu.Items.Add(startup);
        menu.Items.Add("退出浮动状态条", null, (_, _) => ExitThread());
        menu.Opening += (_, _) => startup.Checked = Program.StartsAtLogin();
        startup.Click += (_, _) => Program.SetStartup(startup.Checked);
        tray = new NotifyIcon { Text = Program.Title, Icon = SystemIcons.Information, ContextMenuStrip = menu, Visible = true };
        SystemEvents.DisplaySettingsChanged += DisplayChanged;
        SystemEvents.UserPreferenceChanged += DisplayChanged;
        refresh.Tick += (_, _) => Tick();
        refresh.Start();
        Tick();
    }

    private void Tick()
    {
        if (worker is null || worker.HasExited)
        {
            if (worker is not null)
            {
                worker.Dispose();
                worker = null;
                Apply(null);
            }
            if (DateTime.UtcNow >= retryAt)
            {
                retryAt = DateTime.UtcNow.AddSeconds(2);
                StartWorker();
            }
        }
        UpdateHover();
    }

    private void StartWorker()
    {
        var info = new ProcessStartInfo(configuration.Node) {
            CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true,
            RedirectStandardOutput = true, StandardOutputEncoding = Encoding.UTF8,
        };
        info.ArgumentList.Add(configuration.Worker);
        info.ArgumentList.Add(configuration.Tracker);
        var process = new Process { StartInfo = info };
        process.OutputDataReceived += (_, args) =>
        {
            if (args.Data is null || stopping) return;
            Frame? next;
            try { next = JsonSerializer.Deserialize<Frame>(args.Data, Program.Json); }
            catch (JsonException) { return; }
            Post(() => { if (ReferenceEquals(worker, process)) Apply(next); });
        };
        if (!process.Start()) { process.Dispose(); return; }
        worker = process;
        process.BeginOutputReadLine();
        SendDisplays();
    }

    private void DisplayChanged(object? sender, EventArgs args) => Post(SendDisplays);

    private void Post(Action action)
    {
        if (stopping) return;
        try { strip.BeginInvoke(action); }
        catch (InvalidOperationException) { }
    }

    private void SendDisplays()
    {
        if (worker is null || worker.HasExited) return;
        var displays = Screen.AllScreens.Select(screen => new {
            bounds = Box.From(screen.Bounds), workArea = Box.From(screen.WorkingArea), scale = Native.Scale(screen.Bounds.Location),
        });
        try
        {
            worker.StandardInput.WriteLine(JsonSerializer.Serialize(displays, Program.Json));
            worker.StandardInput.Flush();
        }
        catch (IOException) { }
        catch (InvalidOperationException) { }
    }

    private void Apply(Frame? next)
    {
        frame = next;
        if (next is null)
        {
            hovered = -1;
            popup.Hide();
            strip.Hide();
            return;
        }
        strip.Draw(next.Strip, next.Scale, next.Values);
        UpdateHover(true);
    }

    private void UpdateHover(bool updated = false)
    {
        var point = Cursor.Position;
        var index = frame is not null && strip.Visible && strip.Bounds.Contains(point)
            ? Math.Min(3, (point.Y - strip.Top) * 4 / strip.Height) : -1;
        if (!updated && index == hovered) return;
        hovered = index;
        if (index < 0 || frame?.Popups[index] is not Box bounds)
        {
            popup.Hide();
            return;
        }
        popup.Draw(bounds, frame.Scale, frame.Details[index]);
    }

    protected override void ExitThreadCore()
    {
        stopping = true;
        refresh.Stop();
        SystemEvents.DisplaySettingsChanged -= DisplayChanged;
        SystemEvents.UserPreferenceChanged -= DisplayChanged;
        if (worker is not null)
        {
            try
            {
                worker.StandardInput.Close();
                if (!worker.WaitForExit(600)) worker.Kill(entireProcessTree: true);
            }
            catch (InvalidOperationException) { }
            catch (IOException) { }
            worker.Dispose();
        }
        tray.Visible = false;
        tray.ContextMenuStrip?.Dispose();
        tray.Dispose();
        strip.Dispose();
        popup.Dispose();
        refresh.Dispose();
        base.ExitThreadCore();
    }
}

internal sealed class MeterWindow : Form
{
    private static readonly string[] Labels = ["Token", "缓存", "耗时", "上下文"];
    private static readonly Color Background = Color.FromArgb(28, 39, 41);
    private static readonly Color Border = Color.FromArgb(57, 71, 70);
    private static readonly Color Muted = Color.FromArgb(173, 191, 186);
    private static readonly Color Ink = Color.FromArgb(228, 236, 233);
    private readonly bool isPopup;
    private object? contents;
    private float scale = 1;

    internal MeterWindow(bool isPopup)
    {
        this.isPopup = isPopup;
        Text = isPopup ? "Codex 状态详情" : Program.Title;
        AutoScaleMode = AutoScaleMode.None;
        StartPosition = FormStartPosition.Manual;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        DoubleBuffered = true;
    }

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            var options = base.CreateParams;
            options.ExStyle |= 0x08000000 | 0x00000080; // No activation, tool window.
            if (isPopup) options.ExStyle |= 0x20;
            return options;
        }
    }

    internal void Draw(Box bounds, float scale, object contents)
    {
        this.scale = scale;
        this.contents = contents;
        if (Bounds != bounds.Rect) Bounds = bounds.Rect;
        if (!Visible) Show();
        Invalidate();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var graphics = e.Graphics;
        graphics.Clear(Background);
        using var border = new Pen(Border);
        graphics.DrawRectangle(border, 0, 0, Width - 1, Height - 1);
        using var label = new Font("Segoe UI", 11 * scale, GraphicsUnit.Pixel);
        using var value = new Font("Segoe UI", 13 * scale, FontStyle.Bold, GraphicsUnit.Pixel);

        if (contents is string[] values)
        {
            for (var index = 0; index < Labels.Length; index++)
            {
                var row = Height / Labels.Length;
                var y = row * index;
                if (index > 0) graphics.DrawLine(border, 0, y, Width, y);
                DrawText(graphics, Labels[index], label, Muted, new(1, y, Width - 2, row / 2), TextFormatFlags.HorizontalCenter);
                DrawText(graphics, values[index], value, Ink, new(1, y + row / 2 - 1, Width - 2, row / 2), TextFormatFlags.HorizontalCenter);
            }
        }
        else if (contents is JsonElement detail)
        {
            var pad = (int)(12 * scale);
            var row = (int)(23 * scale);
            var line = new Rectangle(pad, pad, Width - pad * 2, row);
            DrawText(graphics, detail[0].GetString(), value, Ink, line);
            DrawText(graphics, detail[1].GetString(), label, Muted, line, TextFormatFlags.Right);
            graphics.DrawLine(border, pad, line.Bottom + 1, Width - pad, line.Bottom + 1);
            line.Y += row + (int)(4 * scale);
            foreach (var pair in detail[2].EnumerateArray())
            {
                DrawText(graphics, pair[0].GetString(), label, Muted, line);
                DrawText(graphics, pair[1].GetString(), label, Ink, line, TextFormatFlags.Right);
                line.Y += row;
            }
        }
    }

    private static void DrawText(Graphics graphics, string? text, Font font, Color color, Rectangle bounds, TextFormatFlags alignment = 0) =>
        TextRenderer.DrawText(graphics, text, font, bounds, color,
            alignment | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
}

internal record Configuration(string Node, string Worker, string Tracker);
internal record Frame(Box Strip, Box?[] Popups, float Scale, string[] Values, JsonElement[] Details);
internal record Box(int X, int Y, int Width, int Height)
{
    internal static Box From(Rectangle rect) => new(rect.X, rect.Y, rect.Width, rect.Height);
    internal Rectangle Rect => new(X, Y, Width, Height);
}

internal static class Native
{
    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromPoint(Point point, uint flags);

    [DllImport("shcore.dll")]
    private static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint horizontal, out uint vertical);

    internal static float Scale(Point point) => GetDpiForMonitor(MonitorFromPoint(point, 2), 0, out var dpi, out _) == 0
        ? Math.Max(1, dpi / 96f) : 1;
}

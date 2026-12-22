// Trio.exe: Trio in its own window. Starts the server (server.js) hidden, shows its page, and lives in the tray.
// Build with app\build.ps1 (uses the C# compiler that ships with Windows, so C# 5 only).
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: System.Reflection.AssemblyTitle("Trio")]
[assembly: System.Reflection.AssemblyProduct("Trio")]
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]

class Trio : Form {
  static readonly string Port = Environment.GetEnvironmentVariable("PORT") ?? "4317";
  static readonly string Url = "http://127.0.0.1:" + Port + "/";
  static readonly string Root = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
  static readonly string Data = Path.Combine(Root, "data");
  static readonly string Place = Path.Combine(Data, "window.txt"); // where the window was last time

  [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr h, int id, uint mods, uint key);
  [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr h, int id);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int how);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool on);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
  [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int what, ref int value, int size);

  readonly WebView2 web = new WebView2 { Dock = DockStyle.Fill };
  readonly Label note = new Label { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter, Text = "Starting Trio…", Font = new Font("Segoe UI", 14) };
  readonly NotifyIcon tray = new NotifyIcon();
  static readonly string[] Keep = { "emoji", "undo", "redo", "cut", "copy", "paste", "pasteAndMatchStyle", "selectAll", "copyLinkLocation", "copyImage", "saveImageAs" };
  bool quitting, told;
  DateTime started;

  [STAThread]
  static void Main() {
    bool first;
    using (var one = new Mutex(true, "Trio-app-" + Port, out first))
    using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, "Trio-show-" + Port)) {
      if (!first) { show.Set(); return; } // already running: bring that window forward instead
      Application.EnableVisualStyles();
      Directory.CreateDirectory(Data);
      var app = new Trio();
      ThreadPool.RegisterWaitForSingleObject(show, delegate { try { app.BeginInvoke((Action)app.Reveal); } catch (InvalidOperationException) { } }, null, -1, false);
      Application.Run(app);
    }
  }

  Trio() {
    Text = "Trio";
    Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
    BackColor = Color.FromArgb(246, 247, 248);
    StartPosition = FormStartPosition.CenterScreen;
    var area = Screen.PrimaryScreen.WorkingArea;
    int dpi; // on a 150% screen the same window needs 1.5x the pixels (Form.DeviceDpi says 96 this early)
    using (var g = Graphics.FromHwnd(IntPtr.Zero)) dpi = (int)g.DpiX;
    MinimumSize = new Size(440 * dpi / 96, 520 * dpi / 96);
    Size = new Size(Math.Min(1360 * dpi / 96, area.Width * 9 / 10), Math.Min(900 * dpi / 96, area.Height * 9 / 10));
    RestorePlace();
    Controls.Add(web);
    Controls.Add(note);
    web.Visible = false;

    var menu = new ContextMenuStrip();
    menu.Items.Add("Open Trio", null, delegate { Reveal(); });
    menu.Items.Add("Quit", null, delegate { quitting = true; Close(); });
    tray.Icon = Icon;
    tray.Text = "Trio";
    tray.ContextMenuStrip = menu;
    tray.MouseClick += (s, e) => { if (e.Button == MouseButtons.Left) Reveal(); };
    tray.BalloonTipClicked += delegate { Reveal(); };
    tray.Visible = true;
    Load += async delegate {
      try { await Begin(); }
      catch (WebView2RuntimeNotFoundException) { note.Text = "Trio needs the Microsoft Edge WebView2 Runtime.\nInstall it from Microsoft's website, then open Trio again."; }
      catch (Exception e) { note.Text = e.Message; }
    };
  }

  async Task Begin() {
    if (!await Task.Run(() => Up())) {
      StartServer();
      for (int i = 0; i < 75 && !await Task.Run(() => Up()); i++) await Task.Delay(200);
      if (!await Task.Run(() => Up())) throw new Exception("Trio couldn't start. The reason is in " + Path.Combine(Data, "app.log"));
    }
    var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Data, "webview"));
    await web.EnsureCoreWebView2Async(env);
    var core = web.CoreWebView2;
    core.Settings.IsStatusBarEnabled = false;
    core.Settings.AreDevToolsEnabled = false;
    core.Settings.IsGeneralAutofillEnabled = false;
    core.ContextMenuRequested += (s, e) => { // an app's right-click menu, not a browser's: no Back, Refresh or Save page as
      for (int i = e.MenuItems.Count - 1; i >= 0; i--) if (Array.IndexOf(Keep, e.MenuItems[i].Name) < 0 && !e.MenuItems[i].Name.StartsWith("spell")) e.MenuItems.RemoveAt(i);
      e.Handled = e.MenuItems.Count == 0;
    };
    core.ProcessFailed += (s, e) => { if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) core.Reload(); };
    core.DocumentTitleChanged += delegate { Text = core.DocumentTitle; };
    // Only Trio's own page lives in this window; every other link opens in your browser
    core.NewWindowRequested += (s, e) => { e.Handled = true; Outside(e.Uri); };
    core.NavigationStarting += (s, e) => { if (!Ours(e.Uri)) { e.Cancel = true; Outside(e.Uri); } };
    core.PermissionRequested += (s, e) => {
      if (Ours(e.Uri) && (e.PermissionKind == CoreWebView2PermissionKind.Microphone || e.PermissionKind == CoreWebView2PermissionKind.ClipboardRead)) e.State = CoreWebView2PermissionState.Allow;
    };
    core.WebMessageReceived += (s, e) => {
      if (!Ours(e.Source)) return;
      var what = e.TryGetWebMessageAsString();
      if (what.StartsWith("bar ")) TitleBar(what.Split(' '));
      if (what == "dictate") VoiceTyping();
      if (what == "done" && !(Visible && ContainsFocus)) tray.ShowBalloonTip(5000, core.DocumentTitle.Replace(" · Trio", ""), "Your answer is ready.", ToolTipIcon.None);
    };
    core.NavigationCompleted += delegate { web.Visible = true; note.Visible = false; web.Focus(); };
    core.Navigate(Url);
  }

  static bool Ours(string uri) { return uri.StartsWith(Url, StringComparison.OrdinalIgnoreCase) || uri.StartsWith("blob:" + Url, StringComparison.OrdinalIgnoreCase); } // blob: files the page itself made, like an exported chat
  static void Outside(string uri) {
    if (uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase) || uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase)) Process.Start(uri);
  }

  static bool Up() {
    try {
      var r = (HttpWebRequest)WebRequest.Create(Url);
      r.Timeout = 1000;
      r.Proxy = null;
      using (var a = r.GetResponse()) using (var t = new StreamReader(a.GetResponseStream())) return t.ReadToEnd().Contains("<title>Trio");
    } catch (WebException) { return false; }
  }

  // The server quits by itself 30 s after this window is gone, once no agent is working (watch() in server.js).
  void StartServer() {
    var own = Path.Combine(Root, "node.exe"); // a copy shipped with Trio wins over an installed Node.js
    var cmd = "/d /s /c \"\"" + (File.Exists(own) ? own : "node") + "\" server.js > \"" + Path.Combine(Data, "app.log") + "\" 2>&1\"";
    var info = new ProcessStartInfo("cmd.exe", cmd) { WorkingDirectory = Root, UseShellExecute = false, CreateNoWindow = true };
    info.EnvironmentVariables["TRIO_APP"] = "1";
    started = DateTime.Now;
    var p = new Process { StartInfo = info, EnableRaisingEvents = true };
    p.Exited += delegate { // crashed under an open window: start it again, and the page reconnects. Not if it can't even start.
      if (!quitting && DateTime.Now - started > TimeSpan.FromSeconds(10)) try { BeginInvoke((Action)StartServer); } catch (InvalidOperationException) { }
    };
    p.Start();
  }

  void TitleBar(string[] p) { // the theme's colour and light or dark buttons ("bar #f6f7f8 light"); Windows 10 ignores the colour
    try {
      var c = ColorTranslator.FromHtml(p[1]);
      int dark = p[2] == "dark" ? 1 : 0, colour = ColorTranslator.ToWin32(c);
      BackColor = c;
      DwmSetWindowAttribute(Handle, 20, ref dark, 4);
      DwmSetWindowAttribute(Handle, 35, ref colour, 4);
    } catch (Exception) { } // only looks: never worth a crash
  }

  void VoiceTyping() { // Win+H, Windows 11's own voice typing, into the message box
    web.Focus();
    keybd_event(0x5B, 0, 0, UIntPtr.Zero); keybd_event(0x48, 0, 0, UIntPtr.Zero);
    keybd_event(0x48, 0, 2, UIntPtr.Zero); keybd_event(0x5B, 0, 2, UIntPtr.Zero);
  }

  void Reveal() {
    Show();
    if (WindowState == FormWindowState.Minimized) ShowWindow(Handle, 9); // back to its size before, maximized too
    TopMost = true; // above the other windows, even if Windows keeps the keyboard with another program
    TopMost = false;
    // Windows lets only the program in front give that place away: sharing its input for a moment makes this window count as part of it
    uint front = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero), me = GetCurrentThreadId();
    bool shared = front != 0 && front != me && AttachThreadInput(me, front, true);
    SetForegroundWindow(Handle);
    Activate();
    if (shared) AttachThreadInput(me, front, false);
    web.Focus();
  }

  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    if (RegisterHotKey(Handle, 1, 0x4000 | 2 | 4, (uint)Keys.Space)) tray.Text = "Trio (Ctrl+Shift+Space)"; // another app may own the keys
  }
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0312) { if (Visible && ContainsFocus) Hide(); else Reveal(); }
    base.WndProc(ref m);
  }

  // The X hides Trio in the tray, so long jobs go on. Quit is in the tray menu; Windows shutting down closes it for real.
  protected override void OnFormClosing(FormClosingEventArgs e) {
    SavePlace();
    if (!quitting && e.CloseReason == CloseReason.UserClosing && web.Visible) {
      e.Cancel = true;
      Hide();
      if (!told) { told = true; tray.ShowBalloonTip(4000, "Trio is still running", "Click its icon here to open it, or right-click to quit.", ToolTipIcon.None); }
      return;
    }
    quitting = true;
    tray.Visible = false;
    UnregisterHotKey(Handle, 1);
    base.OnFormClosing(e);
  }

  void SavePlace() {
    var b = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
    try { File.WriteAllText(Place, string.Join(" ", b.X, b.Y, b.Width, b.Height, WindowState == FormWindowState.Maximized ? 1 : 0)); } catch (IOException) { }
  }
  void RestorePlace() {
    try {
      var n = Array.ConvertAll(File.ReadAllText(Place).Split(' '), int.Parse);
      var b = new Rectangle(n[0], n[1], n[2], n[3]);
      if (!Array.Exists(Screen.AllScreens, s => s.WorkingArea.Contains(b.X + b.Width / 2, b.Y + 20))) return; // that screen is gone
      StartPosition = FormStartPosition.Manual;
      Bounds = b;
      if (n[4] == 1) WindowState = FormWindowState.Maximized;
    } catch (Exception) { } // first start, or an unreadable file: the default place is fine
  }
}

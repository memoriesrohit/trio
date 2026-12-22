// TrioSetup.exe: puts Trio on a PC for the current user (no admin rights) or updates it. Chats (the data folder) are never touched.
// Built without its payload, the same program is Uninstall.exe. See build-setup.ps1. C# 5 only, like Trio.cs.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Trio Setup")]
[assembly: AssemblyProduct("Trio")]
[assembly: AssemblyVersion("1.0.0.0")]

class Setup : Form {
  const string Key = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Trio"; // the list in Windows Settings > Apps
  static readonly string Home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "Trio");
  static readonly string[] Links = { Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Trio.lnk"), Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Trio.lnk") };
  static readonly string[] Own = { "server.js", "lib.js", "package.json", "trio.ico", "node.exe" }; // and the folders app and public

  static Stream Payload() { return Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"); }
  static string Exe(string dir) { return Path.Combine(dir, "app", "Trio.exe"); }

  [STAThread]
  static int Main(string[] args) {
    Application.EnableVisualStyles();
    if (Payload() == null) return Uninstall();
    var to = args.FirstOrDefault(a => a.StartsWith("/dir="));
    if (to != null) { Unpack(Path.GetFullPath(to.Substring(5))); return 0; } // files only: a portable copy, for a USB stick or a test
    Application.Run(new Setup());
    return 0;
  }

  static readonly float K = Scale(); // Windows' display size: 1.5 on a 150% screen
  static float Scale() { using (var g = Graphics.FromHwnd(IntPtr.Zero)) return g.DpiX / 96; }
  static Rectangle At(int x, int y, int w, int h) { return new Rectangle((int)(x * K), (int)(y * K), (int)(w * K), (int)(h * K)); }
  static readonly Color Ink = Color.FromArgb(27, 30, 36), Soft = Color.FromArgb(90, 94, 102);

  readonly Button go = new Button { Bounds = At(320, 176, 116, 36), Font = new Font("Segoe UI", 10), FlatStyle = FlatStyle.Flat, BackColor = Ink, ForeColor = Color.White };
  readonly ProgressBar bar = new ProgressBar { Bounds = At(24, 191, 272, 6), Style = ProgressBarStyle.Marquee, Visible = false };

  Setup() {
    var update = File.Exists(Exe(Home));
    Text = "Trio Setup";
    Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
    AutoScaleMode = AutoScaleMode.None; // sized by At()
    ClientSize = At(0, 0, 460, 236).Size;
    BackColor = Color.White;
    FormBorderStyle = FormBorderStyle.FixedDialog;
    MaximizeBox = MinimizeBox = false;
    StartPosition = FormStartPosition.CenterScreen;
    Controls.Add(new Label { Bounds = At(20, 22, 420, 36), Font = new Font("Segoe UI Semibold", 15), ForeColor = Ink, Text = (update ? "Update Trio to " : "Install Trio ") + Version() });
    Controls.Add(new Label { Bounds = At(22, 64, 416, 104), Font = new Font("Segoe UI", 10), ForeColor = Soft, Text = update
      ? "Your chats and settings stay as they are.\n\nIf Trio is open, it closes for a moment, and an answer that is still being written stops."
      : "Claude, GPT and Gemini in one chat.\n\nTrio is installed for you only and needs no admin rights. Your chats stay on this PC." });
    go.FlatAppearance.BorderSize = 0;
    go.Text = update ? "Update" : "Install";
    go.Click += async delegate {
      go.Enabled = false;
      go.Text = "One moment…";
      bar.Visible = true;
      try {
        await Task.Run(() => Unpack(Home));
        Register(update);
        Process.Start(Exe(Home));
        Close();
      } catch (Exception e) {
        MessageBox.Show(this, "Trio couldn't be installed.\n\n" + e.Message, "Trio Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
        go.Enabled = true;
        go.Text = "Try again";
        bar.Visible = false;
      }
    };
    Controls.Add(go);
    Controls.Add(bar);
    AcceptButton = go;
  }

  static string Version() {
    using (var zip = new ZipArchive(Payload())) using (var r = new StreamReader(zip.GetEntry("package.json").Open())) return Regex.Match(r.ReadToEnd(), "\"version\": \"([^\"]+)\"").Groups[1].Value;
  }

  static void Unpack(string dir) {
    StopRunning(dir);
    foreach (var d in new[] { "app", "public" }) Retry(() => { if (Directory.Exists(Path.Combine(dir, d))) Directory.Delete(Path.Combine(dir, d), true); }); // nothing of an older version stays behind
    using (var zip = new ZipArchive(Payload())) foreach (var e in zip.Entries) {
      var to = Path.Combine(dir, e.FullName.Replace('/', '\\'));
      Directory.CreateDirectory(Path.GetDirectoryName(to));
      Retry(() => e.ExtractToFile(to, true));
    }
  }

  static void Register(bool update) {
    dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
    foreach (var file in Links.Where(l => !update || File.Exists(l))) { // a shortcut you deleted stays deleted
      var link = shell.CreateShortcut(file);
      link.TargetPath = Exe(Home);
      link.Arguments = "";
      link.WorkingDirectory = Home;
      link.IconLocation = Exe(Home) + ",0";
      link.Description = "Claude, GPT and Gemini in one chat";
      link.Save();
    }
    using (var k = Registry.CurrentUser.CreateSubKey(Key)) {
      k.SetValue("DisplayName", "Trio");
      k.SetValue("DisplayVersion", Version());
      k.SetValue("DisplayIcon", Exe(Home));
      k.SetValue("Publisher", "Rohit Biradar");
      k.SetValue("InstallLocation", Home);
      k.SetValue("UninstallString", "\"" + Path.Combine(Home, "app", "Uninstall.exe") + "\"");
      k.SetValue("EstimatedSize", (int)(Own.Sum(f => new FileInfo(Path.Combine(Home, f)).Length) / 1024), RegistryValueKind.DWord);
      k.SetValue("NoModify", 1, RegistryValueKind.DWord);
      k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
    }
  }

  static int Uninstall() {
    var dir = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
    using (var k = Registry.CurrentUser.OpenSubKey(Key)) if (k == null || !string.Equals((string)k.GetValue("InstallLocation"), dir, StringComparison.OrdinalIgnoreCase)) {
      MessageBox.Show("This copy of Trio wasn't installed with TrioSetup.exe. To remove it, delete its folder:\n" + dir, "Trio");
      return 1;
    }
    if (MessageBox.Show("Remove Trio from this PC?\n\nYour chats are kept in:\n" + Path.Combine(dir, "data"), "Trio", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return 1;
    StopRunning(dir);
    dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
    foreach (var file in Links.Where(File.Exists)) if (string.Equals((string)shell.CreateShortcut(file).TargetPath, Exe(dir), StringComparison.OrdinalIgnoreCase)) File.Delete(file);
    foreach (var f in Own) Retry(() => File.Delete(Path.Combine(dir, f)));
    Retry(() => { if (Directory.Exists(Path.Combine(dir, "public"))) Directory.Delete(Path.Combine(dir, "public"), true); });
    Registry.CurrentUser.DeleteSubKey(Key, false);
    MessageBox.Show("Trio is removed.", "Trio");
    // a program can't delete itself: a hidden command does it once this one has ended, and the folder too if no chats are left in it
    Process.Start(new ProcessStartInfo("cmd.exe", "/d /c ping -n 3 127.0.0.1 >nul & rd /s /q \"" + Path.Combine(dir, "app") + "\" & rd \"" + dir + "\"") { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Path.GetTempPath() });
    return 0;
  }

  // Trio.exe, its server and the agents it started, but only those of the copy in this folder
  static void StopRunning(string dir) {
    foreach (var p in Process.GetProcessesByName("Trio").Concat(Process.GetProcessesByName("node"))) {
      try {
        if (!p.MainModule.FileName.StartsWith(dir + "\\", StringComparison.OrdinalIgnoreCase)) continue;
        Process.Start(new ProcessStartInfo("taskkill", "/pid " + p.Id + " /t /f") { UseShellExecute = false, CreateNoWindow = true }).WaitForExit();
        p.WaitForExit(5000);
      } catch (Exception) { } // it ended by itself, or belongs to someone else
    }
  }

  static void Retry(Action job) { // Windows can hold a file for a moment after its program ended
    for (int i = 0; ; i++) {
      try { job(); return; }
      catch (Exception e) { if (i == 20 || !(e is IOException || e is UnauthorizedAccessException)) throw; Thread.Sleep(250); }
    }
  }
}

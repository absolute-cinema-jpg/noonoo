// NooNoo.exe - the Windows window around NooNoo's engine (the Windows twin of app/NooNoo.swift).
//
// Starts `python\python.exe -m noonoo --serve` (Python and the engine ship next to this .exe) as a
// hidden child process, shows its page in WebView2 (Edge, part of Windows 11), and handles what a web
// page can't do well: dragging the XP title bar, the size grip, folder pickers, the clipboard and
// notifications. When the window closes it closes the engine's stdin, which makes the engine pause
// downloads and exit.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace NooNoo
{
    static class Program
    {
        [STAThread]
        static void Main()
        {
            // One NooNoo at a time: a second launch brings the first one forward.
            using (var mutex = new Mutex(true, @"Local\NooNoo.SingleInstance", out bool first))
            {
                if (!first)
                {
                    Native.BringForward("NooNoo");
                    return;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MainForm());
            }
        }
    }

    sealed class MainForm : Form
    {
        static readonly Color XpFace = Color.FromArgb(236, 233, 216);   // XP "face" colour, shown while loading
        static readonly string DataDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NooNoo");
        static readonly string LogPath = Path.Combine(DataDir, "NooNoo.log");
        static readonly string PlacementPath = Path.Combine(DataDir, "window.txt");

        readonly JavaScriptSerializer json = new JavaScriptSerializer();
        readonly object logLock = new object();
        Process engine;
        StreamWriter log;
        WebView2 web;
        NotifyIcon tray;
        int enginePort;
        bool xpFrame = true;
        bool quitting;
        bool ready;            // the window stays hidden until the engine says where its page is

        public MainForm()
        {
            Text = "NooNoo";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            BackColor = XpFace;
            StartPosition = FormStartPosition.Manual;
            Size = Scaled(1180, 740);
            MinimumSize = Scaled(940, 560);
            CenterOnScreen();
            _ = Handle;            // so the engine's first message always has a window to reach
            StartEngine();
        }

        Size Scaled(int w, int h) => new Size(w * DeviceDpi / 96, h * DeviceDpi / 96);

        void CenterOnScreen()
        {
            var area = Screen.PrimaryScreen.WorkingArea;
            Location = new Point(area.Left + Math.Max(0, (area.Width - Width) / 2), area.Top + Math.Max(0, (area.Height - Height) / 2));
        }

        protected override void SetVisibleCore(bool value)
        {
            if (!ready)
            {
                value = false;
                if (!IsHandleCreated) CreateHandle();
            }
            base.SetVisibleCore(value);
        }

        // A window without a Windows frame still minimises from the taskbar and snaps with Win+arrows.
        // WS_THICKFRAME is what lets the page's size grip resize it: Windows ignores a resize request for a
        // window without one. The frame itself is never drawn (WndProc gives it no width).
        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                if (xpFrame) cp.Style |= Native.WS_MINIMIZEBOX | Native.WS_MAXIMIZEBOX | Native.WS_SYSMENU | Native.WS_THICKFRAME;
                return cp;
            }
        }

        protected override void WndProc(ref Message m)
        {
            // The XP frame: the page draws all of it, so the whole window is page, with no Windows border around it.
            if (xpFrame && m.Msg == Native.WM_NCCALCSIZE && m.WParam != IntPtr.Zero)
            {
                m.Result = IntPtr.Zero;
                return;
            }
            base.WndProc(ref m);
        }

        // ---- engine ------------------------------------------------------------------

        void StartEngine()
        {
            string home = AppDomain.CurrentDomain.BaseDirectory;
            string python = Path.Combine(home, "python", "python.exe");
            string engineDir = Path.Combine(home, "engine");
            if (!File.Exists(python) || !Directory.Exists(Path.Combine(engineDir, "noonoo")))
            {
                Fatal("NooNoo's files are incomplete: there should be python and engine folders next to NooNoo.exe.\n\n" +
                      "Unzip the whole NooNoo download again.");
                return;
            }
            try
            {
                Directory.CreateDirectory(DataDir);
                log = new StreamWriter(LogPath, false, new UTF8Encoding(false)) { AutoFlush = true };
            }
            catch (Exception)
            {
                log = null;
            }

            var psi = new ProcessStartInfo(python, "-m noonoo --serve")
            {
                WorkingDirectory = engineDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            };
            psi.EnvironmentVariables["PYTHONDONTWRITEBYTECODE"] = "1";
            psi.EnvironmentVariables["PYTHONUNBUFFERED"] = "1";
            psi.EnvironmentVariables["PYTHONUTF8"] = "1";
            psi.EnvironmentVariables["PYTHONIOENCODING"] = "utf-8";
            psi.EnvironmentVariables["NOONOO_EXE"] = Application.ExecutablePath;

            var p = new Process { StartInfo = psi, EnableRaisingEvents = true };
            p.OutputDataReceived += (s, e) => { if (e.Data != null) OnEngineLine(e.Data); };
            p.ErrorDataReceived += (s, e) => { if (e.Data != null) Log(e.Data); };
            p.Exited += (s, e) => BeginInvokeSafe(() => EngineStopped(p.ExitCode));
            try
            {
                p.Start();
            }
            catch (Exception ex)
            {
                Fatal("NooNoo couldn't start its engine with " + python + ".\n\n" + ex.Message);
                return;
            }
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            engine = p;
        }

        void OnEngineLine(string line)
        {
            if (line.StartsWith("NOONOO_READY "))
            {
                string url = line.Substring("NOONOO_READY ".Length).Trim();
                BeginInvokeSafe(() => ShowWindow(url));
            }
            else if (line == "NOONOO_QUIT")
            {
                BeginInvokeSafe(Close);
            }
            else if (line.StartsWith("NOONOO_NOTIFY "))
            {
                string body = line.Substring("NOONOO_NOTIFY ".Length);
                BeginInvokeSafe(() => Notify(body));
            }
            else
            {
                Log(line);
            }
        }

        void Log(string line)
        {
            lock (logLock)
            {
                try { log?.WriteLine(line); } catch (Exception) { }
            }
        }

        void BeginInvokeSafe(Action action)
        {
            try
            {
                if (IsHandleCreated && !IsDisposed) BeginInvoke(action);
            }
            catch (InvalidOperationException) { }   // closing
        }

        void EngineStopped(int code)
        {
            if (quitting) return;
            Fatal("NooNoo's engine stopped unexpectedly (code " + code + ").\n\nDetails are in " + LogPath);
        }

        void Fatal(string text)
        {
            quitting = true;
            var answer = MessageBox.Show(text + "\n\nOpen the log?", "NooNoo", MessageBoxButtons.YesNo, MessageBoxIcon.Error);
            if (answer == DialogResult.Yes && File.Exists(LogPath))
            {
                try { Process.Start("notepad.exe", "\"" + LogPath + "\""); } catch (Exception) { }
            }
            Environment.Exit(1);
        }

        void StopEngine()
        {
            var p = engine;
            if (p == null) return;
            try
            {
                if (p.HasExited) return;
                p.StandardInput.Close();              // engine pauses jobs, saves, exits
                if (!p.WaitForExit(5000))
                {
                    // the engine and anything it started (yt-dlp, ffmpeg)
                    var kill = Process.Start(new ProcessStartInfo("taskkill", "/T /F /PID " + p.Id)
                    { UseShellExecute = false, CreateNoWindow = true });
                    kill?.WaitForExit(5000);
                }
            }
            catch (Exception) { }
        }

        // ---- window --------------------------------------------------------------------

        async void ShowWindow(string url)
        {
            if (ready || !Uri.TryCreate(url, UriKind.Absolute, out Uri uri) || uri.Host != "127.0.0.1") return;
            enginePort = uri.Port;
            xpFrame = url.Contains("frame=xp");
            FormBorderStyle = xpFrame ? FormBorderStyle.None : FormBorderStyle.Sizable;
            RecreateHandle();                         // picks up CreateParams for this frame
            RestorePlacement();

            web = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = XpFace };
            Controls.Add(web);
            ready = true;
            Show();
            Activate();

            try
            {
                var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(DataDir, "WebView2"));
                await web.EnsureCoreWebView2Async(env);
            }
            catch (WebView2RuntimeNotFoundException)
            {
                var answer = MessageBox.Show(this, "NooNoo needs Microsoft Edge WebView2, which comes with Windows 11 " +
                    "but seems to be missing.\n\nOpen Microsoft's download page?", "NooNoo",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Error);
                if (answer == DialogResult.Yes) OpenInBrowser("https://developer.microsoft.com/microsoft-edge/webview2/");
                Close();
                return;
            }
            catch (Exception ex)
            {
                Fatal("NooNoo couldn't open its window.\n\n" + ex.Message);
                return;
            }

            var core = web.CoreWebView2;
            var settings = core.Settings;
#if DEBUG
            settings.AreDevToolsEnabled = true;
#else
            settings.AreDevToolsEnabled = false;
#endif
            settings.AreBrowserAcceleratorKeysEnabled = false;   // Ctrl+F, Ctrl+N... belong to NooNoo
            settings.IsZoomControlEnabled = false;
            settings.IsStatusBarEnabled = false;
            settings.IsPasswordAutosaveEnabled = false;
            settings.IsGeneralAutofillEnabled = false;
            core.WebMessageReceived += OnPageMessage;
            core.NavigationStarting += OnNavigationStarting;
            core.NewWindowRequested += (s, e) => { e.Handled = true; OpenInBrowser(e.Uri); };
            core.ProcessFailed += (s, e) => { if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) core.Reload(); };
            core.Navigate(url);
        }

        // Only NooNoo's own page loads in the window; any other link opens in the default browser.
        void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (IsEnginePage(e.Uri) || e.Uri == "about:blank") return;
            e.Cancel = true;
            OpenInBrowser(e.Uri);
        }

        bool IsEnginePage(string address) =>
            Uri.TryCreate(address, UriKind.Absolute, out Uri u) && u.Scheme == "http" && u.Host == "127.0.0.1" && u.Port == enginePort;

        // Web links only: other schemes can launch programs or open local files.
        static void OpenInBrowser(string address)
        {
            if (!Uri.TryCreate(address, UriKind.Absolute, out Uri u) || (u.Scheme != "https" && u.Scheme != "http")) return;
            try { Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true }); } catch (Exception) { }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            quitting = true;
            SavePlacement();
            if (tray != null) tray.Visible = false;
            StopEngine();
            base.OnFormClosing(e);
        }

        // A frameless window would cover the taskbar when maximised; keep it to the screen's working area.
        protected override void OnLocationChanged(EventArgs e)
        {
            base.OnLocationChanged(e);
            if (xpFrame) FitMaximizedBounds();
        }

        void FitMaximizedBounds()
        {
            var screen = Screen.FromRectangle(Bounds);
            var area = screen.WorkingArea;
            MaximizedBounds = new Rectangle(area.X - screen.Bounds.X, area.Y - screen.Bounds.Y, area.Width, area.Height);
        }

        void ToggleMaximized()
        {
            if (WindowState == FormWindowState.Maximized)
            {
                WindowState = FormWindowState.Normal;
            }
            else
            {
                if (xpFrame) FitMaximizedBounds();
                WindowState = FormWindowState.Maximized;
            }
        }

        // Where the window was last time: "x,y,width,height,maximized", if it's still on a screen.
        void RestorePlacement()
        {
            try
            {
                var parts = File.ReadAllText(PlacementPath).Trim().Split(',');
                var r = new Rectangle(int.Parse(parts[0]), int.Parse(parts[1]), int.Parse(parts[2]), int.Parse(parts[3]));
                bool onScreen = false;
                foreach (var s in Screen.AllScreens)
                    if (s.WorkingArea.IntersectsWith(new Rectangle(r.X, r.Y, Math.Max(100, r.Width), 40))) onScreen = true;
                if (onScreen && r.Width >= MinimumSize.Width && r.Height >= MinimumSize.Height) Bounds = r;
                if (parts.Length > 4 && parts[4] == "1")
                {
                    if (xpFrame) FitMaximizedBounds();
                    WindowState = FormWindowState.Maximized;
                }
            }
            catch (Exception) { }   // first run, or an unreadable file: centred
        }

        void SavePlacement()
        {
            if (!ready) return;
            try
            {
                var r = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
                File.WriteAllText(PlacementPath, string.Join(",", r.X, r.Y, r.Width, r.Height,
                    WindowState == FormWindowState.Maximized ? 1 : 0));
            }
            catch (Exception) { }
        }

        // ---- notifications ("Download complete") ----------------------------------------------

        string notifiedFile;   // the finished download or export the shown notification is about, if any

        void Notify(string body)
        {
            string title = "NooNoo", text = "", file = null;
            try
            {
                var info = json.Deserialize<Dictionary<string, object>>(body);
                if (info.TryGetValue("title", out object t) && t is string ts) title = ts;
                if (info.TryGetValue("text", out object x) && x is string xs) text = xs;
                if (info.TryGetValue("file", out object f) && f is string fs) file = fs;
            }
            catch (Exception) { return; }
            if (tray == null)
            {
                tray = new NotifyIcon { Icon = Icon, Text = "NooNoo", Visible = true };
                tray.BalloonTipClicked += (s, e) => NotificationClicked();
                tray.Click += (s, e) => ShowFromTray();
            }
            notifiedFile = file;
            tray.ShowBalloonTip(5000, title, string.IsNullOrEmpty(text) ? " " : text, ToolTipIcon.None);
        }

        // "Download complete" shows the file in Explorer; any other notification, or one whose file has
        // since been moved or deleted, opens the Monitor tab.
        void NotificationClicked()
        {
            string file = notifiedFile;
            if (!string.IsNullOrEmpty(file) && Path.IsPathRooted(file) && file.IndexOf('"') < 0 && File.Exists(file))
            {
                try
                {
                    // /select only highlights the file in its folder; it never opens or runs it
                    Process.Start(new ProcessStartInfo("explorer.exe", "/select,\"" + Path.GetFullPath(file) + "\"")
                    { UseShellExecute = false });
                    return;
                }
                catch (Exception) { }
            }
            ShowFromTray();
            CallMenu("monitor");
        }

        void ShowFromTray()
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
        }

        // ---- page <-> window ---------------------------------------------------------------------

        void OnPageMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (!IsEnginePage(e.Source)) return;
            Dictionary<string, object> msg;
            try { msg = json.Deserialize<Dictionary<string, object>>(e.WebMessageAsJson); }
            catch (Exception) { return; }
            if (msg == null || !(msg.TryGetValue("action", out object a) && a is string action)) return;
            int id = msg.TryGetValue("id", out object i) && i is int n ? n : 0;
            string start = msg.TryGetValue("start", out object st) ? st as string : null;
            // After this handler returns: dialogs and window drags run their own message loops.
            BeginInvoke((Action)(() => HandlePageAction(id, action, start)));
        }

        void HandlePageAction(int id, string action, string start)
        {
            switch (action)
            {
                case "minimize":
                    WindowState = FormWindowState.Minimized;
                    Reply(id, null);
                    break;
                case "maximize":
                    ToggleMaximized();
                    Reply(id, null);
                    break;
                case "close":
                    Close();
                    break;
                case "dragWindow":   // the XP title bar: Windows moves the window, with snapping
                    Native.ReleaseCapture();
                    Native.SendMessage(Handle, Native.WM_NCLBUTTONDOWN, (IntPtr)Native.HTCAPTION, IntPtr.Zero);
                    Reply(id, null);
                    break;
                case "dragGrip":     // the size grip, bottom right
                    if (WindowState == FormWindowState.Normal)
                    {
                        Native.ReleaseCapture();
                        Native.SendMessage(Handle, Native.WM_NCLBUTTONDOWN, (IntPtr)Native.HTBOTTOMRIGHT, IntPtr.Zero);
                    }
                    Reply(id, null);
                    break;
                case "clipboard":
                    string text = null;
                    try { if (Clipboard.ContainsText()) text = Clipboard.GetText(); } catch (Exception) { }
                    Reply(id, text);
                    break;
                case "chooseFolder":
                    Reply(id, FolderPicker.Choose(Handle, "Save downloads to", ExistingFolder(start)));
                    break;
                case "chooseFile":
                    using (var dialog = new OpenFileDialog
                    {
                        Title = "Add a video or sound file to the Edit tab",
                        Filter = "Video and sound files|*.mp4;*.m4v;*.mov;*.mkv;*.webm;*.avi;*.mxf;*.mts;*.m2ts;*.ts;*.3gp;" +
                                 "*.flv;*.wmv;*.mpg;*.mpeg;*.mp3;*.m4a;*.aac;*.opus;*.ogg;*.oga;*.flac;*.wav;*.aif;*.aiff;*.wma|All files|*.*",
                        CheckFileExists = true,
                        Multiselect = false,
                        InitialDirectory = ExistingFolder(start) ?? "",
                    })
                    {
                        Reply(id, dialog.ShowDialog(this) == DialogResult.OK ? dialog.FileName : null);
                    }
                    break;
                default:
                    Reply(id, null);
                    break;
            }
        }

        // The folder named, or the nearest one above it that exists (~ is the user's home).
        static string ExistingFolder(string start)
        {
            if (string.IsNullOrWhiteSpace(start)) return null;
            string path = start.Trim();
            if (path == "~" || path.StartsWith("~/") || path.StartsWith("~\\"))
                path = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) + path.Substring(1);
            try
            {
                while (!string.IsNullOrEmpty(path) && !Directory.Exists(path)) path = Path.GetDirectoryName(path);
            }
            catch (Exception) { return null; }
            return string.IsNullOrEmpty(path) ? null : path;
        }

        void Reply(int id, string value)
        {
            if (web?.CoreWebView2 == null || id == 0) return;
            string arg = value == null ? "null" : json.Serialize(value);
            _ = web.CoreWebView2.ExecuteScriptAsync("window.__nativeReply(" + id + ", " + arg + ")");
        }

        void CallMenu(string command)
        {
            if (web?.CoreWebView2 == null) return;
            _ = web.CoreWebView2.ExecuteScriptAsync("window.noonooMenu && window.noonooMenu(" + json.Serialize(command) + ")");
        }
    }

    // The Windows folder picker (the one Explorer uses), through its COM interface.
    static class FolderPicker
    {
        const uint FOS_PICKFOLDERS = 0x20, FOS_FORCEFILESYSTEM = 0x40, FOS_PATHMUSTEXIST = 0x800;
        const uint SIGDN_FILESYSPATH = 0x80058000;

        public static string Choose(IntPtr owner, string title, string start)
        {
            IFileOpenDialog dialog = null;
            try
            {
                dialog = (IFileOpenDialog)new FileOpenDialogCom();
                dialog.GetOptions(out uint options);
                dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
                dialog.SetTitle(title);
                dialog.SetOkButtonLabel("Choose");
                if (start != null)
                {
                    try
                    {
                        SHCreateItemFromParsingName(start, IntPtr.Zero, typeof(IShellItem).GUID, out IShellItem folder);
                        dialog.SetFolder(folder);
                    }
                    catch (Exception) { }
                }
                if (dialog.Show(owner) != 0) return null;   // cancelled
                dialog.GetResult(out IShellItem result);
                result.GetDisplayName(SIGDN_FILESYSPATH, out string path);
                return path;
            }
            catch (Exception)
            {
                return null;
            }
            finally
            {
                if (dialog != null) Marshal.ReleaseComObject(dialog);
            }
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
        static extern void SHCreateItemFromParsingName([MarshalAs(UnmanagedType.LPWStr)] string path, IntPtr bindContext,
            [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IShellItem item);

        [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")]
        class FileOpenDialogCom { }

        [ComImport, Guid("D57C7288-D4AD-4768-BE02-9D969532D960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IFileOpenDialog
        {
            [PreserveSig] int Show(IntPtr owner);   // IModalWindow
            void SetFileTypes(uint count, IntPtr filterSpec);
            void SetFileTypeIndex(uint index);
            void GetFileTypeIndex(out uint index);
            void Advise(IntPtr events, out uint cookie);
            void Unadvise(uint cookie);
            void SetOptions(uint options);
            void GetOptions(out uint options);
            void SetDefaultFolder(IShellItem item);
            void SetFolder(IShellItem item);
            void GetFolder(out IShellItem item);
            void GetCurrentSelection(out IShellItem item);
            void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
            void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
            void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
            void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
            void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
            void GetResult(out IShellItem item);
            void AddPlace(IShellItem item, int place);
            void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string extension);
            void Close(int result);
            void SetClientGuid(ref Guid guid);
            void ClearClientData();
            void SetFilter(IntPtr filter);
            void GetResults(out IntPtr items);           // IFileOpenDialog
            void GetSelectedItems(out IntPtr items);
        }

        [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IShellItem
        {
            void BindToHandler(IntPtr bindContext, ref Guid handler, ref Guid riid, out IntPtr result);
            void GetParent(out IShellItem parent);
            void GetDisplayName(uint form, [MarshalAs(UnmanagedType.LPWStr)] out string name);
            void GetAttributes(uint mask, out uint attributes);
            void Compare(IShellItem other, uint hint, out int order);
        }
    }

    static class Native
    {
        public const int WS_MINIMIZEBOX = 0x20000, WS_MAXIMIZEBOX = 0x10000, WS_SYSMENU = 0x80000, WS_THICKFRAME = 0x40000;
        public const int WM_NCCALCSIZE = 0x83, WM_NCLBUTTONDOWN = 0xA1, HTCAPTION = 2, HTBOTTOMRIGHT = 17;
        const int SW_RESTORE = 9;

        [DllImport("user32.dll")] public static extern bool ReleaseCapture();
        [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string className, string title);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);

        public static void BringForward(string title)
        {
            var hWnd = FindWindow(null, title);
            if (hWnd == IntPtr.Zero) return;
            if (IsIconic(hWnd)) ShowWindow(hWnd, SW_RESTORE);
            SetForegroundWindow(hWnd);
        }
    }
}

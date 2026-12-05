// ai-bridge 桌面 App（WebView2 宿主，无浏览器命令行标志、无警告条）
// 用 .NET Framework 自带 csc 编译：C# 5 语法，不要用 $"..."、?.、nameof。
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class App
{
    private static readonly string AppDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
    private static int Port = 18080;

    [STAThread]
    private static void Main(string[] args)
    {
        try { Directory.SetCurrentDirectory(AppDir); } catch { }
        for (int i = 0; i < args.Length; i++)
        {
            if ((args[i] == "--port" || args[i] == "-p") && i + 1 < args.Length)
            {
                int p;
                if (int.TryParse(args[i + 1], out p)) Port = p;
            }
        }

        Log(string.Empty);
        Log("启动：端口=" + Port + "，AppDir=" + AppDir);

        if (!EnsureServer())
        {
            MessageBox.Show(
                "服务没能启动。\n\n可能原因：没找到 node.exe，或者 src\\cli.mjs 起不来。\n详情见：" + Path.Combine(AppDir, "launcher-run.log"),
                "ai-bridge 中转站", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        Log("服务就绪：http://127.0.0.1:" + Port);

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        Form form = new Form();
        form.Text = "ai-bridge 中转站";
        form.Icon = LoadIcon();
        form.StartPosition = FormStartPosition.CenterScreen;
        form.ClientSize = new Size(1280, 860);
        form.MinimumSize = new Size(960, 620);
        form.BackColor = Color.FromArgb(15, 17, 21);
        form.ForeColor = Color.FromArgb(228, 232, 238);

        WebView2 view = new WebView2();
        view.Dock = DockStyle.Fill;
        form.Controls.Add(view);

        form.Shown += delegate { Launch(form, view); };
        Application.Run(form);
    }

    private static async void Launch(Form form, WebView2 view)
    {
        try
        {
            string dataDir = Path.Combine(AppDir, "webview-data");
            Directory.CreateDirectory(dataDir);
            CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, dataDir, null);
            await view.EnsureCoreWebView2Async(env);

            CoreWebView2Settings s = view.CoreWebView2.Settings;
            s.AreDevToolsEnabled = false;
            s.IsStatusBarEnabled = false;
            s.IsZoomControlEnabled = true;
            s.AreDefaultContextMenusEnabled = true;

            view.CoreWebView2.DocumentTitleChanged += delegate
            {
                string t = view.CoreWebView2.DocumentTitle;
                if (!string.IsNullOrEmpty(t))
                {
                    try { form.Text = t; } catch { }
                }
            };

            string url = "http://127.0.0.1:" + Port;
            view.CoreWebView2.Navigate(url);
            Log("WebView2 就绪，导航到 " + url);
        }
        catch (Exception ex)
        {
            Log("WebView2 初始化失败：" + ex.GetType().Name + " " + ex.Message);
            string url = "http://127.0.0.1:" + Port;
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
            MessageBox.Show(
                "这台机器上的 WebView2 运行时不可用，已经改用默认浏览器打开。\n\n" + ex.Message,
                "ai-bridge 中转站", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            try { form.Close(); } catch { }
        }
    }

    private static Icon LoadIcon()
    {
        try
        {
            string p = Path.Combine(AppDir, "desktop", "ai-bridge.ico");
            if (File.Exists(p)) return new Icon(p);
        }
        catch { }
        return null;
    }

    private static bool EnsureServer()
    {
        int found;
        if (FindOpenPort(Port, 6, out found))
        {
            Port = found;
            Log("端口 " + found + " 上已经有服务，直接复用");
            return true;
        }

        string node = FindNode();
        if (node == null)
        {
            Log("没找到 node.exe");
            return false;
        }
        Log("node=" + node + "，开始拉起服务");

        try
        {
            ProcessStartInfo psi = new ProcessStartInfo(node, "\"src\\cli.mjs\" ui --no-open --port " + Port);
            psi.WorkingDirectory = AppDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            Process p = Process.Start(psi);
            if (p == null) return false;
            Log("node 已启动 PID=" + p.Id);
        }
        catch (Exception ex)
        {
            Log("拉起 node 失败：" + ex.Message);
            return false;
        }

        for (int i = 0; i < 100; i++)
        {
            if (PortOpen(Port)) return true;
            Thread.Sleep(400);
        }
        Log("等了 40 秒，端口 " + Port + " 还没起来");
        return false;
    }

    private static bool FindOpenPort(int start, int span, out int found)
    {
        for (int i = 0; i < span; i++)
        {
            if (PortOpen(start + i))
            {
                found = start + i;
                return true;
            }
        }
        found = 0;
        return false;
    }

    private static bool PortOpen(int port)
    {
        try
        {
            TcpClient c = new TcpClient();
            IAsyncResult ar = c.BeginConnect("127.0.0.1", port, null, null);
            bool ok = ar.AsyncWaitHandle.WaitOne(400);
            if (ok && c.Connected)
            {
                c.EndConnect(ar);
                c.Close();
                return true;
            }
            c.Close();
            return false;
        }
        catch
        {
            return false;
        }
    }

    private static string FindNode()
    {
        string[] fixedPaths = new string[]
        {
            @"C:\Program Files\nodejs\node.exe",
            @"C:\Program Files (x86)\nodejs\node.exe",
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\nodejs\node.exe"),
        };
        for (int i = 0; i < fixedPaths.Length; i++)
        {
            if (File.Exists(fixedPaths[i])) return fixedPaths[i];
        }
        string path = Environment.GetEnvironmentVariable("PATH");
        if (!string.IsNullOrEmpty(path))
        {
            string[] parts = path.Split(';');
            for (int i = 0; i < parts.Length; i++)
            {
                try
                {
                    string cand = Path.Combine(parts[i].Trim(), "node.exe");
                    if (File.Exists(cand)) return cand;
                }
                catch { }
            }
        }
        return null;
    }

    private static void Log(string msg)
    {
        try
        {
            string line = "[" + DateTime.Now.ToString("HH:mm:ss") + "] " + msg + Environment.NewLine;
            File.AppendAllText(Path.Combine(AppDir, "launcher-run.log"), line, Encoding.UTF8);
        }
        catch { }
    }
}

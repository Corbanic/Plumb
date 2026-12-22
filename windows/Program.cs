using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

static class Program
{
    [STAThread]
    static void Main()
    {
        Application.EnableVisualStyles();
        Application.Run(new PlumbWindow());
    }
}

class PlumbWindow : Form
{
    const string WebHost = "plumb.example"; // served from the web folder beside the exe, never from the internet
    readonly WebView2 view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(10, 10, 10) };

    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    public PlumbWindow()
    {
        Text = "Plumb.";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        BackColor = view.DefaultBackgroundColor;
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(1280, 820);
        Controls.Add(view);
        Load += async (s, e) =>
        {
            try { await Start(); }
            catch (WebView2RuntimeNotFoundException) { Fail("Plumb needs Microsoft Edge WebView2 Runtime. Install it from Microsoft, then open Plumb again."); }
            catch (Exception ex) { Fail("Plumb could not start.\n\n" + ex.Message); }
        };
    }

    async System.Threading.Tasks.Task Start()
    {
        var data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Plumb");
        await view.EnsureCoreWebView2Async(await CoreWebView2Environment.CreateAsync(null, data));
        var web = view.CoreWebView2;
        web.Settings.AreBrowserAcceleratorKeysEnabled = false; // F5 would restart the page mid-flight
        web.Settings.IsStatusBarEnabled = false;
        web.SetVirtualHostNameToFolderMapping(WebHost, Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "web"), CoreWebView2HostResourceAccessKind.Deny);
        web.NavigationStarting += (s, e) => { if (new Uri(e.Uri).Host != WebHost) e.Cancel = true; };
        await web.Profile.ClearBrowsingDataAsync(CoreWebView2BrowsingDataKinds.DiskCache); // or an update could keep showing old files
        web.Navigate("https://" + WebHost + "/index.html");
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        int dark = 1;
        DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int)); // dark title bar, ignored by older Windows
    }

    void Fail(string why)
    {
        MessageBox.Show(this, why, "Plumb", MessageBoxButtons.OK, MessageBoxIcon.Error);
        Close();
    }
}

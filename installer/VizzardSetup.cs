using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Vizzard Setup & Uninstaller")]
[assembly: AssemblyProduct("Vizzard")]
[assembly: AssemblyVersion("1.5.10.0")]

namespace VizzardInstaller
{
    internal static class BrandChrome
    {
        public static readonly Color HeaderBg = Color.FromArgb(245, 239, 226);
        public static readonly Color BodyBg = Color.FromArgb(247, 245, 240);
        public static readonly Color Ink = Color.FromArgb(17, 17, 17);
        public static readonly Color SubInk = Color.FromArgb(75, 72, 66);
        public static readonly Color BorderCream = Color.FromArgb(209, 198, 175);
        public static readonly Color DividerCream = Color.FromArgb(221, 211, 190);
        public static readonly Color DangerBg = Color.FromArgb(185, 28, 28);

        [DllImport("shell32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        public static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);

        public static GraphicsPath RoundedRect(RectangleF bounds, float radius)
        {
            float d = radius * 2;
            var path = new GraphicsPath();
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        public static void CopyDirectoryOverwrite(string sourceDir, string targetDir)
        {
            Directory.CreateDirectory(targetDir);
            foreach (string file in Directory.GetFiles(sourceDir))
            {
                string dest = Path.Combine(targetDir, Path.GetFileName(file));
                File.Copy(file, dest, true);
            }
            foreach (string dir in Directory.GetDirectories(sourceDir))
            {
                string dest = Path.Combine(targetDir, Path.GetFileName(dir));
                CopyDirectoryOverwrite(dir, dest);
            }
        }

        public static string FindVizzardRoot(string extractDir)
        {
            string direct = Path.Combine(extractDir, "Vizzard.exe");
            if (File.Exists(direct)) return extractDir;
            var nested = Directory.GetFiles(extractDir, "Vizzard.exe", SearchOption.AllDirectories);
            if (nested.Length > 0) return Path.GetDirectoryName(nested[0]) ?? extractDir;
            return extractDir;
        }

        public static string ReadExeProductVersion(string exePath, string fallback)
        {
            try
            {
                if (File.Exists(exePath))
                {
                    var info = FileVersionInfo.GetVersionInfo(exePath);
                    if (!string.IsNullOrWhiteSpace(info.ProductVersion))
                    {
                        return info.ProductVersion.Trim();
                    }
                }
            }
            catch { }
            return fallback;
        }

        public static Panel CreateHeaderPanel(string title, string subtitle)
        {
            var panel = new Panel
            {
                Dock = DockStyle.Top,
                Height = 92,
                BackColor = HeaderBg,
            };
            panel.Paint += (s, e) =>
            {
                e.Graphics.SmoothingMode = SmoothingMode.HighQuality;
                var rect = new RectangleF(20, 20, 52, 52);
                using (var path = RoundedRect(rect, 12))
                using (var fill = new SolidBrush(HeaderBg))
                using (var pen = new Pen(BorderCream, 1.5f))
                {
                    e.Graphics.FillPath(fill, path);
                    e.Graphics.DrawPath(pen, path);
                }

                // Crisp anti-aliased vector Vz monogram (zero pixelated/cropped edges at any DPI)
                using (var vPen = new Pen(Ink, 3.6f) { StartCap = LineCap.Round, EndCap = LineCap.Round, LineJoin = LineJoin.Round })
                using (var zPen = new Pen(Ink, 2.7f) { StartCap = LineCap.Round, EndCap = LineCap.Round, LineJoin = LineJoin.Round })
                {
                    e.Graphics.DrawLines(vPen, new[]
                    {
                        new PointF(31.5f, 34.5f),
                        new PointF(38.5f, 56.5f),
                        new PointF(45.5f, 34.5f),
                    });
                    e.Graphics.DrawLines(zPen, new[]
                    {
                        new PointF(48.5f, 44.5f),
                        new PointF(59.5f, 44.5f),
                        new PointF(48.5f, 56.5f),
                        new PointF(60.0f, 56.5f),
                    });
                }

                using (var div = new Pen(DividerCream, 1))
                {
                    e.Graphics.DrawLine(div, 0, panel.Height - 1, panel.Width, panel.Height - 1);
                }
            };

            var titleLbl = new Label
            {
                Text = title,
                Location = new Point(86, 16),
                AutoSize = true,
                UseMnemonic = false,
                Font = new Font("Segoe UI Semibold", 14.5f, FontStyle.Bold),
                ForeColor = Ink,
                BackColor = Color.Transparent,
            };
            var subLbl = new Label
            {
                Text = subtitle,
                Location = new Point(87, 46),
                Size = new Size(490, 38),
                UseMnemonic = false,
                Font = new Font("Segoe UI", 9f),
                ForeColor = SubInk,
                BackColor = Color.Transparent,
            };
            panel.SizeChanged += (s, e) =>
            {
                subLbl.Size = new Size(Math.Max(220, panel.ClientSize.Width - 106), 38);
            };
            panel.Controls.Add(titleLbl);
            panel.Controls.Add(subLbl);
            return panel;
        }
    }

    public sealed class SetupForm : Form
    {
        private const string DefaultDownloadUrl =
            "https://github.com/isthatnkhl-byte/vizzard-browser/releases/latest/download/Vizzard-win32-x64.zip";
        private const string AppDisplayName = "Vizzard";
        private const string AppVersion = "1.5.10";

        private Panel headerPanel;
        private Panel optionsPanel;
        private Panel progressPanel;
        private TextBox pathBox;
        private Button browseBtn;
        private CheckBox desktopChk;
        private CheckBox startMenuChk;
        private CheckBox defaultPermsChk;
        private CheckBox autoLaunchChk;
        private Button localZipBtn;
        private Label sourceHintLbl;
        private Button installBtn;

        private Label statusTitleLbl;
        private Label statusSubLbl;
        private ProgressBar progressBar;
        private TextBox logBox;
        private Button actionDoneBtn;
        private Button closeBtn;

        private string customZipPath = "";
        private string installedExePath = "";
        private bool isInstalling = false;

        public SetupForm()
        {
            Text = "Vizzard Setup";
            ClientSize = new Size(650, 492);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = BrandChrome.BodyBg;
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            headerPanel = BrandChrome.CreateHeaderPanel(
                "Install Vizzard",
                "Downloads & installs Vizzard cleanly with workspace isolation, shortcuts, and link permissions.");
            Controls.Add(headerPanel);
            BuildOptionsPanel();
            BuildProgressPanel();
            DetectSiblingZip();
        }

        private void BuildOptionsPanel()
        {
            optionsPanel = new Panel
            {
                Location = new Point(0, 92),
                Size = new Size(650, 400),
                BackColor = BrandChrome.BodyBg,
            };

            var locLabel = new Label
            {
                Text = "Choose where to install Vizzard:",
                Location = new Point(24, 20),
                AutoSize = true,
                Font = new Font("Segoe UI Semibold", 9.5f, FontStyle.Bold),
                ForeColor = Color.FromArgb(24, 24, 27),
            };

            var defaultInstallDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Programs",
                "Vizzard");

            pathBox = new TextBox
            {
                Location = new Point(24, 46),
                Size = new Size(492, 26),
                Text = defaultInstallDir,
                Font = new Font("Segoe UI", 9.5f),
            };

            browseBtn = new Button
            {
                Text = "Browse...",
                Location = new Point(526, 44),
                Size = new Size(100, 28),
                FlatStyle = FlatStyle.System,
                Cursor = Cursors.Hand,
            };
            browseBtn.Click += (s, e) =>
            {
                using (var dlg = new FolderBrowserDialog())
                {
                    dlg.Description = "Select folder where Vizzard should be installed";
                    dlg.SelectedPath = pathBox.Text;
                    if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
                    {
                        var chosen = dlg.SelectedPath.Trim();
                        if (!chosen.EndsWith("Vizzard", StringComparison.OrdinalIgnoreCase))
                        {
                            chosen = Path.Combine(chosen, "Vizzard");
                        }
                        pathBox.Text = chosen;
                    }
                }
            };

            var optGroupLabel = new Label
            {
                Text = "Setup preferences & permissions:",
                Location = new Point(24, 92),
                AutoSize = true,
                UseMnemonic = false,
                Font = new Font("Segoe UI Semibold", 9.5f, FontStyle.Bold),
                ForeColor = Color.FromArgb(24, 24, 27),
            };

            desktopChk = new CheckBox
            {
                Text = "Create a Desktop shortcut icon for Vizzard",
                Location = new Point(26, 120),
                Size = new Size(596, 24),
                UseMnemonic = false,
                Checked = true,
            };

            startMenuChk = new CheckBox
            {
                Text = "Create a Start Menu shortcut and register in Windows Installed Apps",
                Location = new Point(26, 148),
                Size = new Size(596, 24),
                UseMnemonic = false,
                Checked = true,
            };

            defaultPermsChk = new CheckBox
            {
                Text = "Grant browser permissions & register links/files (http, https, .html, .pdf)",
                Location = new Point(26, 176),
                Size = new Size(596, 24),
                UseMnemonic = false,
                Checked = true,
            };

            autoLaunchChk = new CheckBox
            {
                Text = "Start Vizzard automatically when installation finishes",
                Location = new Point(26, 204),
                Size = new Size(596, 24),
                UseMnemonic = false,
                Checked = true,
            };

            sourceHintLbl = new Label
            {
                Text = "Installer will download the latest Vizzard package automatically (~140 MB).",
                Location = new Point(24, 248),
                Size = new Size(602, 22),
                UseMnemonic = false,
                Font = new Font("Segoe UI", 8.8f),
                ForeColor = Color.FromArgb(85, 85, 92),
            };

            localZipBtn = new Button
            {
                Text = "Select offline .zip package...",
                Location = new Point(24, 336),
                Size = new Size(190, 34),
                FlatStyle = FlatStyle.Standard,
                Cursor = Cursors.Hand,
            };
            localZipBtn.Click += (s, e) => PickLocalZip();

            installBtn = new Button
            {
                Text = "Install Vizzard",
                Location = new Point(466, 334),
                Size = new Size(160, 38),
                BackColor = BrandChrome.Ink,
                ForeColor = BrandChrome.HeaderBg,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI Semibold", 10f, FontStyle.Bold),
                Cursor = Cursors.Hand,
            };
            installBtn.FlatAppearance.BorderSize = 0;
            installBtn.Click += async (s, e) => await StartInstallationAsync();

            optionsPanel.Controls.AddRange(new Control[]
            {
                locLabel, pathBox, browseBtn,
                optGroupLabel, desktopChk, startMenuChk, defaultPermsChk, autoLaunchChk,
                sourceHintLbl, localZipBtn, installBtn
            });
            Controls.Add(optionsPanel);
        }

        private void BuildProgressPanel()
        {
            progressPanel = new Panel
            {
                Location = new Point(0, 92),
                Size = new Size(650, 400),
                BackColor = BrandChrome.BodyBg,
                Visible = false,
            };

            statusTitleLbl = new Label
            {
                Text = "Preparing installation...",
                Location = new Point(24, 20),
                Size = new Size(602, 26),
                Font = new Font("Segoe UI Semibold", 11.5f, FontStyle.Bold),
                ForeColor = BrandChrome.Ink,
            };

            statusSubLbl = new Label
            {
                Text = "Please keep this window open while Vizzard and its dependencies install.",
                Location = new Point(24, 48),
                Size = new Size(602, 20),
                Font = new Font("Segoe UI", 9f),
                ForeColor = Color.FromArgb(82, 82, 91),
            };

            progressBar = new ProgressBar
            {
                Location = new Point(24, 76),
                Size = new Size(602, 22),
                Minimum = 0,
                Maximum = 100,
                Style = ProgressBarStyle.Continuous,
            };

            logBox = new TextBox
            {
                Location = new Point(24, 112),
                Size = new Size(602, 208),
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                BackColor = Color.FromArgb(18, 20, 24),
                ForeColor = Color.FromArgb(224, 232, 226),
                Font = new Font("Consolas", 8.8f),
                BorderStyle = BorderStyle.FixedSingle,
            };

            actionDoneBtn = new Button
            {
                Text = "Launch Vizzard",
                Location = new Point(372, 336),
                Size = new Size(146, 36),
                BackColor = BrandChrome.Ink,
                ForeColor = BrandChrome.HeaderBg,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI Semibold", 9.5f, FontStyle.Bold),
                Visible = false,
                Cursor = Cursors.Hand,
            };
            actionDoneBtn.FlatAppearance.BorderSize = 0;
            actionDoneBtn.Click += (s, e) => LaunchInstalledAppAndExit();

            closeBtn = new Button
            {
                Text = "Cancel",
                Location = new Point(528, 336),
                Size = new Size(98, 36),
                FlatStyle = FlatStyle.Standard,
                Cursor = Cursors.Hand,
            };
            closeBtn.Click += (s, e) =>
            {
                if (!isInstalling)
                {
                    Close();
                }
            };

            progressPanel.Controls.AddRange(new Control[]
            {
                statusTitleLbl, statusSubLbl, progressBar, logBox, actionDoneBtn, closeBtn
            });
            Controls.Add(progressPanel);
        }

        private void DetectSiblingZip()
        {
            try
            {
                var exeDir = Path.GetDirectoryName(Application.ExecutablePath) ?? "";
                var sibling = Path.Combine(exeDir, "Vizzard-win32-x64.zip");
                if (File.Exists(sibling))
                {
                    customZipPath = sibling;
                    sourceHintLbl.Text = "Offline package detected next to installer: Vizzard-win32-x64.zip";
                }
            }
            catch { }
        }

        private void PickLocalZip()
        {
            using (var ofd = new OpenFileDialog())
            {
                ofd.Title = "Choose Vizzard Release ZIP Archive";
                ofd.Filter = "Vizzard ZIP Archive (*.zip)|*.zip|All files (*.*)|*.*";
                if (ofd.ShowDialog(this) == DialogResult.OK && File.Exists(ofd.FileName))
                {
                    customZipPath = ofd.FileName;
                    sourceHintLbl.Text = "Selected local package: " + Path.GetFileName(customZipPath);
                }
            }
        }

        private void LogLine(string message)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<string>(LogLine), message);
                return;
            }
            string stamp = DateTime.Now.ToString("HH:mm:ss");
            logBox.AppendText("[" + stamp + "] " + message + Environment.NewLine);
        }

        private void SetProgress(int pct, string title, string sub = null)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<int, string, string>(SetProgress), pct, title, sub);
                return;
            }
            progressBar.Value = Math.Max(0, Math.Min(100, pct));
            if (!string.IsNullOrEmpty(title)) statusTitleLbl.Text = title;
            if (sub != null) statusSubLbl.Text = sub;
        }

        private async Task StartInstallationAsync()
        {
            string targetDir = (pathBox.Text ?? "").Trim();
            if (string.IsNullOrWhiteSpace(targetDir))
            {
                MessageBox.Show(this, "Please select a valid installation folder.", "Vizzard Setup", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            isInstalling = true;
            optionsPanel.Visible = false;
            progressPanel.Visible = true;
            closeBtn.Enabled = false;
            actionDoneBtn.Visible = false;
            logBox.Clear();

            string tempZip = Path.Combine(Path.GetTempPath(), "vizzard-setup-" + Guid.NewGuid().ToString("N").Substring(0, 8) + ".zip");
            string extractTemp = Path.Combine(Path.GetTempPath(), "vizzard-extract-" + Guid.NewGuid().ToString("N").Substring(0, 8));

            try
            {
                SetProgress(4, "Preparing install directory...", targetDir);
                LogLine("Install destination: " + targetDir);
                Directory.CreateDirectory(targetDir);

                foreach (var proc in Process.GetProcessesByName("Vizzard"))
                {
                    try { proc.Kill(); proc.WaitForExit(3000); } catch { }
                }

                string zipToExtract = customZipPath;
                if (string.IsNullOrEmpty(zipToExtract) || !File.Exists(zipToExtract))
                {
                    SetProgress(8, "Downloading Vizzard package...", DefaultDownloadUrl);
                    LogLine("Connecting to release server: " + DefaultDownloadUrl);
                    await DownloadPackageAsync(DefaultDownloadUrl, tempZip);
                    zipToExtract = tempZip;
                }
                else
                {
                    SetProgress(45, "Using local Vizzard package...", Path.GetFileName(zipToExtract));
                    LogLine("Using local archive: " + zipToExtract);
                }

                SetProgress(62, "Extracting browser files and Chromium dependencies...", "Setting up WebView, Widevine, Adblock & runtime libraries");
                LogLine("Extracting package files...");
                await Task.Run(() =>
                {
                    if (Directory.Exists(extractTemp)) Directory.Delete(extractTemp, true);
                    Directory.CreateDirectory(extractTemp);
                    string fullExtractRoot = Path.GetFullPath(extractTemp);
                    if (!fullExtractRoot.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal))
                        fullExtractRoot += Path.DirectorySeparatorChar;
                    long totalExtracted = 0;
                    const long maxExtractedBytes = 1024L * 1024L * 1024L;
                    using (var archive = ZipFile.OpenRead(zipToExtract))
                    {
                        foreach (var entry in archive.Entries)
                        {
                            string destPath = Path.GetFullPath(Path.Combine(fullExtractRoot, entry.FullName));
                            if (!destPath.StartsWith(fullExtractRoot, StringComparison.OrdinalIgnoreCase))
                                throw new InvalidOperationException("Archive entry escapes install directory.");
                            if (string.IsNullOrEmpty(entry.Name))
                            {
                                Directory.CreateDirectory(destPath);
                                continue;
                            }
                            Directory.CreateDirectory(Path.GetDirectoryName(destPath));
                            using (var inStream = entry.Open())
                            using (var outStream = File.Create(destPath))
                            {
                                byte[] buf = new byte[81920];
                                int read;
                                while ((read = inStream.Read(buf, 0, buf.Length)) > 0)
                                {
                                    totalExtracted += read;
                                    if (totalExtracted > maxExtractedBytes)
                                        throw new InvalidOperationException("Archive exceeds safe extracted size limit.");
                                    outStream.Write(buf, 0, read);
                                }
                            }
                        }
                    }
                    string sourceRoot = BrandChrome.FindVizzardRoot(extractTemp);
                    if (!File.Exists(Path.Combine(sourceRoot, "Vizzard.exe")))
                    {
                        throw new InvalidOperationException("Archive does not contain Vizzard.exe.");
                    }
                    BrandChrome.CopyDirectoryOverwrite(sourceRoot, targetDir);
                });
                LogLine("Extracted Vizzard binaries and dependencies cleanly.");

                installedExePath = Path.Combine(targetDir, "Vizzard.exe");
                string icoPath = Path.Combine(targetDir, "resources", "app.asar.unpacked", "assets", "vizzard.ico");
                if (!File.Exists(icoPath))
                {
                    icoPath = installedExePath;
                }

                SetProgress(84, "Creating shortcuts & uninstaller...", "");
                string desktopLnk = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                    "Vizzard.lnk");
                if (desktopChk.Checked)
                {
                    CreateShortcut(desktopLnk, installedExePath, targetDir, icoPath);
                    LogLine("Created Desktop shortcut: " + desktopLnk);
                }

                string startMenuLnk = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                    "Vizzard.lnk");
                if (startMenuChk.Checked)
                {
                    CreateShortcut(startMenuLnk, installedExePath, targetDir, icoPath);
                    LogLine("Created Start Menu shortcut: " + startMenuLnk);
                }

                WriteUninstallerAndRegistry(
                    targetDir,
                    installedExePath,
                    icoPath,
                    desktopChk.Checked ? desktopLnk : "",
                    startMenuChk.Checked ? startMenuLnk : "");
                LogLine("Installed GUI Uninstaller (VizzardUninstall.exe) and Windows Installed Apps entry.");

                if (defaultPermsChk.Checked)
                {
                    SetProgress(93, "Configuring browser link & file permissions...", "Registering http, https, .html, .pdf capabilities");
                    RegisterDefaultCapabilities(installedExePath);
                    LogLine("Registered Windows protocol & file associations (http, https, .html, .htm, .pdf).");
                }

                try { BrandChrome.SHChangeNotify(0x08000000, 0x0000, IntPtr.Zero, IntPtr.Zero); } catch { }
                SetProgress(100, "Vizzard is installed and ready!", "Installation completed cleanly.");
                LogLine("Setup finished successfully.");

                isInstalling = false;
                closeBtn.Enabled = true;
                closeBtn.Text = "Finish";
                actionDoneBtn.Visible = true;

                if (autoLaunchChk.Checked && File.Exists(installedExePath))
                {
                    await Task.Delay(700);
                    LaunchInstalledAppAndExit();
                }
            }
            catch (Exception ex)
            {
                isInstalling = false;
                closeBtn.Enabled = true;
                closeBtn.Text = "Close";
                SetProgress(0, "Installation did not complete", ex.Message);
                LogLine("ERROR: " + ex.Message);

                var res = MessageBox.Show(
                    this,
                    "Setup could not download or extract the package:\n" + ex.Message + "\n\nWould you like to select a local Vizzard-win32-x64.zip file manually?",
                    "Vizzard Setup",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Error);
                if (res == DialogResult.Yes)
                {
                    optionsPanel.Visible = true;
                    progressPanel.Visible = false;
                    PickLocalZip();
                }
            }
            finally
            {
                try { if (File.Exists(tempZip)) File.Delete(tempZip); } catch { }
                try { if (Directory.Exists(extractTemp)) Directory.Delete(extractTemp, true); } catch { }
            }
        }

        private async Task DownloadPackageAsync(string url, string destPath)
        {
            var initialUri = new Uri(url);
            if (!string.Equals(initialUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Refusing insecure non-HTTPS installer download URL.");
            try
            {
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072 | (SecurityProtocolType)12288;
            }
            catch
            {
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072;
            }
            string currentUrl = initialUri.AbsoluteUri;
            for (int hop = 0; hop < 6; hop++)
            {
                var uri = new Uri(currentUrl);
                if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("Installer redirect downgraded to insecure non-HTTPS URL.");
                string host = uri.Host.ToLowerInvariant();
                bool allowedHost =
                    host == "github.com" ||
                    host == "api.github.com" ||
                    host == "objects.githubusercontent.com" ||
                    host == "release-assets.githubusercontent.com" ||
                    host == "codeload.github.com";
                if (!allowedHost)
                    throw new InvalidOperationException("Installer redirected to an untrusted host: " + host);

                var req = (HttpWebRequest)WebRequest.Create(uri);
                req.Method = "GET";
                req.AllowAutoRedirect = false;
                req.UserAgent = "VizzardSetup/" + AppVersion;
                req.Timeout = 30000;
                using (var resp = (HttpWebResponse)await req.GetResponseAsync())
                {
                    int status = (int)resp.StatusCode;
                    if (status >= 300 && status < 400)
                    {
                        string loc = resp.Headers["Location"];
                        if (string.IsNullOrEmpty(loc))
                            throw new InvalidOperationException("Installer redirect missing Location header.");
                        currentUrl = new Uri(uri, loc).AbsoluteUri;
                        continue;
                    }
                    if (status < 200 || status >= 300)
                        throw new InvalidOperationException("Download failed with HTTP " + status);

                    long total = resp.ContentLength;
                    long maxBytes = 600L * 1024L * 1024L;
                    if (total > maxBytes)
                        throw new InvalidOperationException("Installer download exceeds maximum size.");

                    int lastLogged = -10;
                    long received = 0;
                    using (var inStream = resp.GetResponseStream())
                    using (var outStream = File.Create(destPath))
                    {
                        byte[] buf = new byte[81920];
                        int read;
                        while ((read = await inStream.ReadAsync(buf, 0, buf.Length)) > 0)
                        {
                            received += read;
                            if (received > maxBytes)
                                throw new InvalidOperationException("Installer download exceeds maximum size.");
                            await outStream.WriteAsync(buf, 0, read);
                            int pct = total > 0 ? (int)((received * 100L) / total) : 0;
                            if (pct >= lastLogged + 20)
                            {
                                lastLogged = pct;
                                double mbDone = received / (1024.0 * 1024.0);
                                double mbTotal = total > 0 ? total / (1024.0 * 1024.0) : 0;
                                string sub = mbTotal > 0
                                    ? string.Format("Downloaded {0:F1} MB of {1:F1} MB ({2}%)", mbDone, mbTotal, pct)
                                    : string.Format("Downloaded {0:F1} MB...", mbDone);
                                SetProgress(10 + (int)(pct * 0.48), "Downloading Vizzard package...", sub);
                                LogLine("Download progress: " + sub);
                            }
                        }
                    }
                    return;
                }
            }
            throw new InvalidOperationException("Too many redirects while downloading installer package.");
        }

        private void LaunchInstalledAppAndExit()
        {
            try
            {
                if (!string.IsNullOrEmpty(installedExePath) && File.Exists(installedExePath))
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = installedExePath,
                        WorkingDirectory = Path.GetDirectoryName(installedExePath) ?? "",
                        UseShellExecute = true,
                    });
                }
            }
            catch { }
            Close();
        }

        private static void CreateShortcut(string lnkPath, string targetExe, string workDir, string iconPath)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(lnkPath) ?? "");
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null) return;
            object shell = Activator.CreateInstance(shellType);
            object sc = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
            Type scType = sc.GetType();
            scType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, sc, new object[] { targetExe });
            scType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, sc, new object[] { workDir });
            scType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, sc, new object[] { iconPath + ",0" });
            scType.InvokeMember("Description", BindingFlags.SetProperty, null, sc, new object[] { "Vizzard Desktop Browser" });
            scType.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
        }

        private static void RegisterDefaultCapabilities(string exePath)
        {
            string progId = "VizzardHTML";
            string openCmd = "\"" + exePath + "\" \"%1\"";
            string iconVal = "\"" + exePath + "\",0";
            string[] supportedExts = new[] {
                ".html", ".htm", ".pdf", ".svg", ".webp",
                ".md", ".markdown", ".mdx",
                ".pptx", ".docx", ".xlsx", ".csv",
                ".txt", ".json", ".png", ".jpg", ".jpeg"
            };

            using (var progKey = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + progId))
            {
                progKey.SetValue("", "Vizzard Document");
                progKey.CreateSubKey("DefaultIcon").SetValue("", iconVal);
                progKey.CreateSubKey(@"shell\open\command").SetValue("", openCmd);
                using (var appSub = progKey.CreateSubKey("Application"))
                {
                    appSub.SetValue("ApplicationName", AppDisplayName);
                    appSub.SetValue("ApplicationIcon", iconVal);
                    appSub.SetValue("ApplicationDescription", "Fast workspace-isolated browser powered by Electron & WebContentsView.");
                }
            }
            using (var exeApp = Registry.CurrentUser.CreateSubKey(@"Software\Classes\Applications\Vizzard.exe"))
            {
                exeApp.SetValue("FriendlyAppName", AppDisplayName);
                exeApp.CreateSubKey("DefaultIcon").SetValue("", iconVal);
                exeApp.CreateSubKey(@"shell\open\command").SetValue("", openCmd);
                using (var supported = exeApp.CreateSubKey("SupportedTypes"))
                {
                    foreach (var ext in supportedExts)
                    {
                        supported.SetValue(ext, "");
                    }
                }
            }
            using (var capKey = Registry.CurrentUser.CreateSubKey(@"Software\Clients\StartMenuInternet\Vizzard\Capabilities"))
            {
                capKey.SetValue("ApplicationName", AppDisplayName);
                capKey.SetValue("ApplicationDescription", "Fast workspace-isolated browser powered by Electron & WebContentsView.");
                capKey.SetValue("ApplicationIcon", iconVal);
                using (var urls = capKey.CreateSubKey("URLAssociations"))
                {
                    urls.SetValue("http", progId);
                    urls.SetValue("https", progId);
                }
                using (var files = capKey.CreateSubKey("FileAssociations"))
                {
                    foreach (var ext in supportedExts)
                    {
                        files.SetValue(ext, progId);
                    }
                }
            }
            foreach (var ext in supportedExts)
            {
                using (var owp = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + ext + @"\OpenWithProgids"))
                {
                    owp.SetValue(progId, "");
                }
            }
            foreach (var proto in new[] { "http", "https" })
            {
                using (var owp = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + proto + @"\OpenWithProgids"))
                {
                    owp.SetValue(progId, "");
                }
            }
            using (var regApps = Registry.CurrentUser.CreateSubKey(@"Software\RegisteredApplications"))
            {
                regApps.SetValue("Vizzard", @"Software\Clients\StartMenuInternet\Vizzard\Capabilities");
            }
            try
            {
                BrandChrome.SHChangeNotify(0x08000000, 0x0000, IntPtr.Zero, IntPtr.Zero);
            }
            catch { }
        }

        private static void WriteUninstallerAndRegistry(
            string installDir,
            string exePath,
            string iconPath,
            string desktopLnk,
            string startMenuLnk)
        {
            string uninstallExe = Path.Combine(installDir, "VizzardUninstall.exe");
            try
            {
                File.Copy(Application.ExecutablePath, uninstallExe, true);
            }
            catch { }

            string uninstallCommand = File.Exists(uninstallExe)
                ? "\"" + uninstallExe + "\" --uninstall --install-dir=\"" + installDir + "\""
                : "\"" + Application.ExecutablePath + "\" --uninstall --install-dir=\"" + installDir + "\"";
            string actualVersion = BrandChrome.ReadExeProductVersion(exePath, AppVersion);

            using (var uKey = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\Vizzard"))
            {
                uKey.SetValue("DisplayName", AppDisplayName);
                uKey.SetValue("DisplayVersion", actualVersion);
                uKey.SetValue("Publisher", AppDisplayName);
                uKey.SetValue("InstallLocation", installDir);
                uKey.SetValue("DisplayIcon", iconPath);
                uKey.SetValue("UninstallString", uninstallCommand);
                uKey.SetValue("DesktopShortcut", desktopLnk);
                uKey.SetValue("StartMenuShortcut", startMenuLnk);
                uKey.SetValue("NoModify", 1, RegistryValueKind.DWord);
                uKey.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (isInstalling)
            {
                e.Cancel = true;
                return;
            }
            base.OnFormClosing(e);
        }
    }

    public sealed class UpdateApplyForm : Form
    {
        private readonly int targetPid;
        private readonly string zipPath;
        private readonly string installDir;
        private readonly string exePath;
        private readonly string nextVersion;
        private readonly string logFilePath;

        private Label statusLbl;
        private Label subLbl;
        private ProgressBar bar;

        public UpdateApplyForm(int pid, string zip, string dir, string exe, string ver, string logPath)
        {
            targetPid = pid;
            zipPath = zip;
            installDir = string.IsNullOrWhiteSpace(dir) ? (Path.GetDirectoryName(exe) ?? "") : dir;
            exePath = string.IsNullOrWhiteSpace(exe) ? Path.Combine(installDir, "Vizzard.exe") : exe;
            nextVersion = ver;
            logFilePath = logPath;

            Text = "Updating Vizzard";
            ClientSize = new Size(600, 198);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            ControlBox = false;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = BrandChrome.BodyBg;
            Font = new Font("Segoe UI", 9.5f);
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            Controls.Add(BrandChrome.CreateHeaderPanel(
                string.IsNullOrEmpty(nextVersion) ? "Updating Vizzard" : "Updating Vizzard to v" + nextVersion,
                "Applying update cleanly while keeping all tabs, workspaces & saved data."));

            statusLbl = new Label
            {
                Text = "Waiting for Vizzard to close...",
                Location = new Point(22, 108),
                Size = new Size(556, 22),
                UseMnemonic = false,
                Font = new Font("Segoe UI Semibold", 9.5f, FontStyle.Bold),
                ForeColor = BrandChrome.Ink,
            };
            subLbl = new Label
            {
                Text = installDir,
                Location = new Point(22, 132),
                Size = new Size(556, 18),
                UseMnemonic = false,
                Font = new Font("Segoe UI", 8.5f),
                ForeColor = BrandChrome.SubInk,
            };
            bar = new ProgressBar
            {
                Location = new Point(22, 158),
                Size = new Size(556, 18),
                Minimum = 0,
                Maximum = 100,
                Style = ProgressBarStyle.Continuous,
            };
            Controls.AddRange(new Control[] { statusLbl, subLbl, bar });

            Shown += async (s, e) => await ApplyAsync();
        }

        private void AppendLog(string msg)
        {
            if (string.IsNullOrWhiteSpace(logFilePath)) return;
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(logFilePath) ?? "");
                File.AppendAllText(logFilePath, "[" + DateTime.Now.ToString("s") + "] " + msg + Environment.NewLine, Encoding.UTF8);
            }
            catch { }
        }

        private void SetUi(int pct, string status, string sub)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<int, string, string>(SetUi), pct, status, sub);
                return;
            }
            bar.Value = Math.Max(0, Math.Min(100, pct));
            statusLbl.Text = status;
            if (sub != null) subLbl.Text = sub;
        }

        private async Task ApplyAsync()
        {
            string extractTemp = Path.Combine(Path.GetTempPath(), "vizzard-apply-" + Guid.NewGuid().ToString("N").Substring(0, 8));
            try
            {
                AppendLog("Updater binary started. targetPid=" + targetPid + " installDir=" + installDir + " zip=" + zipPath);
                SetUi(12, "Closing Vizzard processes...", null);
                await Task.Run(() => WaitAndCloseVizzard());

                SetUi(35, "Extracting update package...", Path.GetFileName(zipPath));
                string sourceRoot = await Task.Run(() =>
                {
                    if (Directory.Exists(extractTemp)) Directory.Delete(extractTemp, true);
                    Directory.CreateDirectory(extractTemp);
                    string fullExtractRoot = Path.GetFullPath(extractTemp);
                    if (!fullExtractRoot.EndsWith(Path.DirectorySeparatorChar.ToString()))
                    {
                        fullExtractRoot += Path.DirectorySeparatorChar;
                    }
                    using (var archive = ZipFile.OpenRead(zipPath))
                    {
                        const int maxEntries = 12000;
                        const long maxEntryBytes = 512L * 1024L * 1024L;
                        const long maxTotalBytes = 1536L * 1024L * 1024L;
                        if (archive.Entries.Count > maxEntries)
                        {
                            throw new InvalidOperationException("Update archive exceeded maximum entry count.");
                        }
                        long totalExtracted = 0;
                        byte[] copyBuf = new byte[81920];
                        foreach (var entry in archive.Entries)
                        {
                            string relName = (entry.FullName ?? "").Replace('/', Path.DirectorySeparatorChar);
                            if (string.IsNullOrEmpty(relName) ||
                                Path.IsPathRooted(relName) ||
                                relName.IndexOf(':') >= 0 ||
                                relName.IndexOf('\0') >= 0 ||
                                relName.StartsWith(".." + Path.DirectorySeparatorChar) ||
                                relName.IndexOf(Path.DirectorySeparatorChar + ".." + Path.DirectorySeparatorChar) >= 0 ||
                                relName.EndsWith(Path.DirectorySeparatorChar + "..") ||
                                relName == "..")
                            {
                                throw new InvalidOperationException("Update archive contained an unsafe path entry.");
                            }
                            if ((entry.ExternalAttributes & unchecked((int)0xA0000000)) == unchecked((int)0xA0000000))
                            {
                                throw new InvalidOperationException("Update archive contained a disallowed symlink entry.");
                            }
                            string destPath = Path.GetFullPath(Path.Combine(fullExtractRoot, relName));
                            if (!destPath.StartsWith(fullExtractRoot, StringComparison.OrdinalIgnoreCase))
                            {
                                throw new InvalidOperationException("Update archive contained an unsafe path entry.");
                            }
                            if (string.IsNullOrEmpty(entry.Name))
                            {
                                Directory.CreateDirectory(destPath);
                            }
                            else
                            {
                                if (entry.Length > maxEntryBytes)
                                {
                                    throw new InvalidOperationException("Update archive entry exceeded maximum size.");
                                }
                                string parent = Path.GetDirectoryName(destPath);
                                if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                                using (var srcStream = entry.Open())
                                using (var dstStream = File.Create(destPath))
                                {
                                    int read;
                                    while ((read = srcStream.Read(copyBuf, 0, copyBuf.Length)) > 0)
                                    {
                                        totalExtracted += read;
                                        if (totalExtracted > maxTotalBytes)
                                        {
                                            throw new InvalidOperationException("Update archive exceeded maximum uncompressed size.");
                                        }
                                        dstStream.Write(copyBuf, 0, read);
                                    }
                                }
                            }
                        }
                    }
                    return BrandChrome.FindVizzardRoot(extractTemp);
                });

                if (!File.Exists(Path.Combine(sourceRoot, "Vizzard.exe")))
                {
                    throw new InvalidOperationException("Extracted package did not contain Vizzard.exe.");
                }

                SetUi(68, "Replacing Vizzard application files...", installDir);
                await Task.Run(() =>
                {
                    BrandChrome.CopyDirectoryOverwrite(sourceRoot, installDir);
                    string uninstallDest = Path.Combine(installDir, "VizzardUninstall.exe");
                    if (!string.Equals(Path.GetFullPath(Application.ExecutablePath), Path.GetFullPath(uninstallDest), StringComparison.OrdinalIgnoreCase))
                    {
                        try { File.Copy(Application.ExecutablePath, uninstallDest, true); } catch { }
                    }
                    string actualVer = BrandChrome.ReadExeProductVersion(exePath, nextVersion);
                    if (!string.IsNullOrEmpty(actualVer))
                    {
                        try
                        {
                            using (var uKey = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\Vizzard", true))
                            {
                                if (uKey != null) uKey.SetValue("DisplayVersion", actualVer);
                            }
                        }
                        catch { }
                    }
                    AppendLog("Files replaced successfully. ProductVersion now " + actualVer);
                });

                SetUi(95, "Relaunching Vizzard...", null);
                try { BrandChrome.SHChangeNotify(0x08000000, 0x0000, IntPtr.Zero, IntPtr.Zero); } catch { }

                string fullInstallDir = Path.GetFullPath(installDir);
                string fullExePath = Path.GetFullPath(exePath);
                if (!fullInstallDir.EndsWith(Path.DirectorySeparatorChar.ToString()))
                {
                    fullInstallDir += Path.DirectorySeparatorChar;
                }
                if (File.Exists(fullExePath) && fullExePath.StartsWith(fullInstallDir, StringComparison.OrdinalIgnoreCase))
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = fullExePath,
                        WorkingDirectory = installDir,
                        UseShellExecute = true,
                    });
                }
            }
            catch (Exception ex)
            {
                AppendLog("Updater ERROR: " + ex);
                MessageBox.Show(
                    this,
                    "Could not finish applying the update:\n" + ex.Message,
                    "Vizzard Updater",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
            }
            finally
            {
                try { if (File.Exists(zipPath)) File.Delete(zipPath); } catch { }
                try { if (Directory.Exists(extractTemp)) Directory.Delete(extractTemp, true); } catch { }
                Close();
            }
        }

        private void WaitAndCloseVizzard()
        {
            if (targetPid > 0)
            {
                try
                {
                    var p = Process.GetProcessById(targetPid);
                    p.WaitForExit(6000);
                }
                catch { }
            }

            string normalizedExe = Path.GetFullPath(exePath);
            for (int round = 0; round < 3; round++)
            {
                foreach (var proc in Process.GetProcessesByName("Vizzard"))
                {
                    try
                    {
                        string procPath = "";
                        try { procPath = proc.MainModule != null ? Path.GetFullPath(proc.MainModule.FileName) : ""; } catch { }
                        if (string.IsNullOrEmpty(procPath) || string.Equals(procPath, normalizedExe, StringComparison.OrdinalIgnoreCase))
                        {
                            proc.Kill();
                            proc.WaitForExit(2000);
                        }
                    }
                    catch { }
                }
                if (CanWriteExclusive(normalizedExe)) break;
                System.Threading.Thread.Sleep(250);
            }

            for (int i = 0; i < 24; i++)
            {
                if (CanWriteExclusive(normalizedExe)) break;
                System.Threading.Thread.Sleep(200);
            }
        }

        private static bool CanWriteExclusive(string filePath)
        {
            if (!File.Exists(filePath)) return true;
            try
            {
                using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                {
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }
    }

    public sealed class UninstallForm : Form
    {
        private readonly string installDir;
        private Panel headerPanel;
        private Panel optionsPanel;
        private Panel progressPanel;

        private CheckBox chkCacheData;
        private CheckBox chkHistory;
        private CheckBox chkBookmarks;
        private CheckBox chkPasswords;
        private CheckBox chkAllProfileData;
        private Button selectAllBtn;
        private Button keepPersonalBtn;
        private Button uninstallBtn;
        private Button cancelBtn;

        private Label statusTitleLbl;
        private Label statusSubLbl;
        private ProgressBar progressBar;
        private TextBox logBox;
        private Button finishBtn;

        private bool isUninstalling = false;
        private bool finishedCleanly = false;

        private static readonly string[] CacheAndSessionTargets = {
            "Cache",
            "Code Cache",
            "GPUCache",
            "DawnGraphiteCache",
            "DawnWebGPUCache",
            "ShaderCache",
            "GrShaderCache",
            "blob_storage",
            "logs",
            "Partitions",
            "Service Worker",
            "Session Storage",
            "Local Storage",
            "IndexedDB",
            "Cookies",
            "Cookies-journal",
            "Network",
        };

        public UninstallForm(string targetInstallDir)
        {
            installDir = ResolveInstallDir(targetInstallDir);
            Text = "Uninstall Vizzard";
            ClientSize = new Size(650, 512);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = BrandChrome.BodyBg;
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            headerPanel = BrandChrome.CreateHeaderPanel(
                "Uninstall Vizzard",
                "Choose whether to keep or remove your history, bookmarks, cache, and saved browser data.");
            Controls.Add(headerPanel);
            BuildOptionsPanel();
            BuildProgressPanel();
        }

        private static string ResolveInstallDir(string candidate)
        {
            if (!string.IsNullOrWhiteSpace(candidate) && Directory.Exists(candidate))
            {
                return candidate.Trim();
            }
            try
            {
                using (var uKey = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\Vizzard"))
                {
                    var fromReg = uKey != null ? uKey.GetValue("InstallLocation") as string : null;
                    if (!string.IsNullOrWhiteSpace(fromReg) && Directory.Exists(fromReg))
                    {
                        return fromReg.Trim();
                    }
                }
            }
            catch { }

            string exeDir = Path.GetDirectoryName(Application.ExecutablePath) ?? "";
            if (!string.IsNullOrEmpty(exeDir) && File.Exists(Path.Combine(exeDir, "Vizzard.exe")))
            {
                return exeDir;
            }
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Programs",
                "Vizzard");
        }

        private void BuildOptionsPanel()
        {
            optionsPanel = new Panel
            {
                Location = new Point(0, 92),
                Size = new Size(650, 420),
                BackColor = BrandChrome.BodyBg,
            };

            var infoLbl = new Label
            {
                Text = "Application folder to remove:",
                Location = new Point(24, 18),
                AutoSize = true,
                Font = new Font("Segoe UI Semibold", 9.5f, FontStyle.Bold),
                ForeColor = Color.FromArgb(24, 24, 27),
            };

            var pathLbl = new Label
            {
                Text = installDir,
                Location = new Point(24, 42),
                Size = new Size(602, 22),
                UseMnemonic = false,
                Font = new Font("Consolas", 8.8f),
                ForeColor = BrandChrome.SubInk,
            };

            var dataHeader = new Label
            {
                Text = "Choose personal data to delete during uninstall:",
                Location = new Point(24, 78),
                AutoSize = true,
                Font = new Font("Segoe UI Semibold", 9.5f, FontStyle.Bold),
                ForeColor = Color.FromArgb(24, 24, 27),
            };

            chkCacheData = new CheckBox
            {
                Text = "Delete browser caches, cookies, site logins & workspace disk data",
                Location = new Point(26, 108),
                Size = new Size(596, 24),
                UseMnemonic = false,
                Checked = true,
            };

            chkHistory = new CheckBox
            {
                Text = "Delete browsing history & Browse Time usage stats",
                Location = new Point(26, 138),
                Size = new Size(596, 24),
                UseMnemonic = false,
                Checked = false,
            };

            chkBookmarks = new CheckBox
            {
                Text = "Delete saved bookmarks, favorites, saved sessions & open tabs",
                Location = new Point(26, 168),
                Size = new Size(596, 24),
                UseMnemonic = false,
                Checked = false,
            };

            chkPasswords = new CheckBox
            {
                Text = "Delete encrypted passwords & 2FA authenticator vault",
                Location = new Point(26, 198),
                Size = new Size(596, 24),
                UseMnemonic = false,
                Checked = false,
            };

            chkAllProfileData = new CheckBox
            {
                Text = "Delete all remaining settings, extensions & entire Vizzard AppData profile",
                Location = new Point(26, 228),
                Size = new Size(596, 24),
                UseMnemonic = false,
                Checked = false,
            };
            chkAllProfileData.CheckedChanged += (s, e) =>
            {
                if (chkAllProfileData.Checked)
                {
                    chkCacheData.Checked = true;
                    chkHistory.Checked = true;
                    chkBookmarks.Checked = true;
                    chkPasswords.Checked = true;
                }
            };

            selectAllBtn = new Button
            {
                Text = "Select All Data",
                Location = new Point(26, 268),
                Size = new Size(124, 28),
                FlatStyle = FlatStyle.Standard,
                Cursor = Cursors.Hand,
            };
            selectAllBtn.Click += (s, e) =>
            {
                chkCacheData.Checked = true;
                chkHistory.Checked = true;
                chkBookmarks.Checked = true;
                chkPasswords.Checked = true;
                chkAllProfileData.Checked = true;
            };

            keepPersonalBtn = new Button
            {
                Text = "Keep Personal Data",
                Location = new Point(160, 268),
                Size = new Size(146, 28),
                FlatStyle = FlatStyle.Standard,
                Cursor = Cursors.Hand,
            };
            keepPersonalBtn.Click += (s, e) =>
            {
                chkAllProfileData.Checked = false;
                chkHistory.Checked = false;
                chkBookmarks.Checked = false;
                chkPasswords.Checked = false;
                chkCacheData.Checked = true;
            };

            var noteLbl = new Label
            {
                Text = "Unchecked personal items stay safely backed up in AppData if you reinstall later.",
                Location = new Point(24, 308),
                Size = new Size(602, 22),
                Font = new Font("Segoe UI", 8.8f),
                ForeColor = Color.FromArgb(95, 92, 86),
            };

            uninstallBtn = new Button
            {
                Text = "Uninstall Vizzard",
                Location = new Point(354, 354),
                Size = new Size(164, 38),
                BackColor = BrandChrome.DangerBg,
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI Semibold", 10f, FontStyle.Bold),
                Cursor = Cursors.Hand,
            };
            uninstallBtn.FlatAppearance.BorderSize = 0;
            uninstallBtn.Click += async (s, e) => await StartUninstallAsync();

            cancelBtn = new Button
            {
                Text = "Cancel",
                Location = new Point(528, 354),
                Size = new Size(98, 38),
                FlatStyle = FlatStyle.Standard,
                Cursor = Cursors.Hand,
            };
            cancelBtn.Click += (s, e) => Close();

            optionsPanel.Controls.AddRange(new Control[]
            {
                infoLbl, pathLbl, dataHeader,
                chkCacheData, chkHistory, chkBookmarks, chkPasswords, chkAllProfileData,
                selectAllBtn, keepPersonalBtn, noteLbl, uninstallBtn, cancelBtn
            });
            Controls.Add(optionsPanel);
        }

        private void BuildProgressPanel()
        {
            progressPanel = new Panel
            {
                Location = new Point(0, 92),
                Size = new Size(650, 420),
                BackColor = BrandChrome.BodyBg,
                Visible = false,
            };

            statusTitleLbl = new Label
            {
                Text = "Uninstalling Vizzard...",
                Location = new Point(24, 20),
                Size = new Size(602, 26),
                Font = new Font("Segoe UI Semibold", 11.5f, FontStyle.Bold),
                ForeColor = BrandChrome.Ink,
            };

            statusSubLbl = new Label
            {
                Text = "Removing shortcuts, application files, and selected browser data.",
                Location = new Point(24, 48),
                Size = new Size(602, 20),
                Font = new Font("Segoe UI", 9f),
                ForeColor = Color.FromArgb(82, 82, 91),
            };

            progressBar = new ProgressBar
            {
                Location = new Point(24, 76),
                Size = new Size(602, 22),
                Minimum = 0,
                Maximum = 100,
                Style = ProgressBarStyle.Continuous,
            };

            logBox = new TextBox
            {
                Location = new Point(24, 112),
                Size = new Size(602, 226),
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                BackColor = Color.FromArgb(18, 20, 24),
                ForeColor = Color.FromArgb(224, 232, 226),
                Font = new Font("Consolas", 8.8f),
                BorderStyle = BorderStyle.FixedSingle,
            };

            finishBtn = new Button
            {
                Text = "Finish",
                Location = new Point(506, 354),
                Size = new Size(120, 38),
                BackColor = BrandChrome.Ink,
                ForeColor = BrandChrome.HeaderBg,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI Semibold", 9.8f, FontStyle.Bold),
                Enabled = false,
                Cursor = Cursors.Hand,
            };
            finishBtn.FlatAppearance.BorderSize = 0;
            finishBtn.Click += (s, e) => Close();

            progressPanel.Controls.AddRange(new Control[]
            {
                statusTitleLbl, statusSubLbl, progressBar, logBox, finishBtn
            });
            Controls.Add(progressPanel);
        }

        private void LogLine(string message)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<string>(LogLine), message);
                return;
            }
            string stamp = DateTime.Now.ToString("HH:mm:ss");
            logBox.AppendText("[" + stamp + "] " + message + Environment.NewLine);
        }

        private void SetProgress(int pct, string title, string sub = null)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<int, string, string>(SetProgress), pct, title, sub);
                return;
            }
            progressBar.Value = Math.Max(0, Math.Min(100, pct));
            if (!string.IsNullOrEmpty(title)) statusTitleLbl.Text = title;
            if (sub != null) statusSubLbl.Text = sub;
        }

        private async Task StartUninstallAsync()
        {
            isUninstalling = true;
            optionsPanel.Visible = false;
            progressPanel.Visible = true;
            finishBtn.Enabled = false;
            logBox.Clear();

            bool rmCache = chkCacheData.Checked;
            bool rmHistory = chkHistory.Checked;
            bool rmBookmarks = chkBookmarks.Checked;
            bool rmPasswords = chkPasswords.Checked;
            bool rmAllProfile = chkAllProfileData.Checked;

            try
            {
                SetProgress(12, "Closing running Vizzard processes...", "");
                LogLine("Closing active Vizzard windows...");
                await Task.Run(() =>
                {
                    foreach (var proc in Process.GetProcessesByName("Vizzard"))
                    {
                        try { proc.Kill(); proc.WaitForExit(4000); } catch { }
                    }
                });

                SetProgress(30, "Removing shortcuts & Windows registrations...", "");
                await Task.Run(() =>
                {
                    string regDesktop = "";
                    string regStartMenu = "";
                    try
                    {
                        using (var uKey = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\Vizzard"))
                        {
                            if (uKey != null)
                            {
                                regDesktop = uKey.GetValue("DesktopShortcut") as string ?? "";
                                regStartMenu = uKey.GetValue("StartMenuShortcut") as string ?? "";
                            }
                        }
                    }
                    catch { }

                    var shortcuts = new List<string>
                    {
                        regDesktop,
                        regStartMenu,
                        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Vizzard.lnk"),
                        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Vizzard.lnk"),
                    };
                    string desktopDir = Path.GetFullPath(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory)).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                    string programsDir = Path.GetFullPath(Environment.GetFolderPath(Environment.SpecialFolder.Programs)).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                    foreach (var lnk in shortcuts)
                    {
                        if (string.IsNullOrWhiteSpace(lnk)) continue;
                        string fullLnk;
                        try { fullLnk = Path.GetFullPath(lnk); } catch { continue; }
                        bool inAllowedRoot =
                            fullLnk.StartsWith(desktopDir, StringComparison.OrdinalIgnoreCase) ||
                            fullLnk.StartsWith(programsDir, StringComparison.OrdinalIgnoreCase);
                        if (!inAllowedRoot || !fullLnk.EndsWith(".lnk", StringComparison.OrdinalIgnoreCase)) continue;
                        if (File.Exists(fullLnk) && (File.GetAttributes(fullLnk) & FileAttributes.ReparsePoint) == 0)
                        {
                            try
                            {
                                File.Delete(fullLnk);
                                LogLine("Removed shortcut: " + fullLnk);
                            }
                            catch { }
                        }
                    }

                    DeleteSubKeySafe(Registry.CurrentUser, @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Vizzard");
                    DeleteSubKeySafe(Registry.CurrentUser, @"Software\Clients\StartMenuInternet\Vizzard");
                    DeleteSubKeySafe(Registry.CurrentUser, @"Software\Classes\VizzardHTML");
                    try
                    {
                        using (var regApps = Registry.CurrentUser.OpenSubKey(@"Software\RegisteredApplications", true))
                        {
                            if (regApps != null) regApps.DeleteValue("Vizzard", false);
                        }
                    }
                    catch { }
                });
                LogLine("Removed Windows Start Menu / App registration entries.");

                SetProgress(55, "Cleaning selected user data & caches...", "");
                await Task.Run(() => CleanUserData(rmCache, rmHistory, rmBookmarks, rmPasswords, rmAllProfile));

                SetProgress(82, "Removing installed Vizzard application files...", installDir);
                await Task.Run(() => CleanApplicationDirectory());

                try { BrandChrome.SHChangeNotify(0x08000000, 0x0000, IntPtr.Zero, IntPtr.Zero); } catch { }
                SetProgress(100, "Vizzard has been uninstalled.", "You can close this window now.");
                LogLine("Uninstall completed.");
                finishedCleanly = true;
            }
            catch (Exception ex)
            {
                SetProgress(0, "Uninstall finished with warnings", ex.Message);
                LogLine("ERROR: " + ex.Message);
            }
            finally
            {
                isUninstalling = false;
                finishBtn.Enabled = true;
            }
        }

        private void CleanUserData(bool rmCache, bool rmHistory, bool rmBookmarks, bool rmPasswords, bool rmAllProfile)
        {
            if (!rmCache && !rmHistory && !rmBookmarks && !rmPasswords && !rmAllProfile)
            {
                LogLine("Preserved all personal browsing data, bookmarks, history, vault & settings.");
                return;
            }

            string roaming = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            var userDataCandidates = new[]
            {
                Path.Combine(roaming, "Vizzard"),
            };

            foreach (var profileDir in userDataCandidates)
            {
                if (!Directory.Exists(profileDir)) continue;

                if (rmAllProfile)
                {
                    try
                    {
                        Directory.Delete(profileDir, true);
                        LogLine("Deleted entire Vizzard profile directory: " + profileDir);
                    }
                    catch (Exception ex)
                    {
                        LogLine("Could not remove some files in " + profileDir + ": " + ex.Message);
                    }
                    continue;
                }

                if (rmCache)
                {
                    foreach (var target in CacheAndSessionTargets)
                    {
                        string p = Path.Combine(profileDir, target);
                        try
                        {
                            if (Directory.Exists(p)) Directory.Delete(p, true);
                            else if (File.Exists(p)) File.Delete(p);
                        }
                        catch { }
                    }
                    LogLine("Cleared caches, cookies & workspace storage in " + profileDir);
                }

                string dataDir = Path.Combine(profileDir, "vizzard-data");
                if (rmPasswords)
                {
                    string vaultPath = Path.Combine(dataDir, "vizzard-vault.json");
                    if (File.Exists(vaultPath))
                    {
                        try
                        {
                            File.Delete(vaultPath);
                            LogLine("Deleted encrypted password & 2FA vault.");
                        }
                        catch { }
                    }
                }

                string storePath = Path.Combine(dataDir, "vizzard-store.json");
                if ((rmHistory || rmBookmarks || rmCache) && File.Exists(storePath))
                {
                    PruneStoreJson(storePath, rmHistory, rmBookmarks, rmCache);
                }
            }
        }

        private void PruneStoreJson(string storePath, bool rmHistory, bool rmBookmarks, bool rmCache)
        {
            try
            {
                var storeInfo = new FileInfo(storePath);
                if (storeInfo.Length > 32L * 1024L * 1024L)
                {
                    LogLine("Skipped pruning oversized store JSON (> 32 MiB).");
                    return;
                }
                if ((storeInfo.Attributes & FileAttributes.ReparsePoint) != 0)
                {
                    LogLine("Skipped pruning reparse-point store path.");
                    return;
                }
                string raw = File.ReadAllText(storePath, Encoding.UTF8);
                var ser = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
                var obj = ser.DeserializeObject(raw) as Dictionary<string, object>;
                if (obj == null) return;

                if (rmHistory)
                {
                    obj["history"] = new object[0];
                    obj["workspaceHistory"] = new Dictionary<string, object>();
                    obj["browseTime"] = new Dictionary<string, object>();
                    obj["workspaceBrowseTime"] = new Dictionary<string, object>();
                    LogLine("Cleared browsing history & Browse Time stats from store.");
                }
                if (rmBookmarks)
                {
                    obj["bookmarks"] = new object[0];
                    obj["workspaceBookmarks"] = new Dictionary<string, object>();
                    obj["workspaceFavorites"] = new Dictionary<string, object>();
                    obj["workspaceSavedSessions"] = new Dictionary<string, object>();
                    obj["persistedTabs"] = new object[0];
                    obj["persistedTabGroups"] = new object[0];
                    obj["activeTabIndexByWorkspace"] = new Dictionary<string, object>();
                    LogLine("Cleared bookmarks, favorites, saved sessions & tabs from store.");
                }
                if (rmCache)
                {
                    obj["downloads"] = new object[0];
                    obj["blockedTotal"] = 0;
                    obj["agentVisits"] = new object[0];
                }

                File.WriteAllText(storePath, ser.Serialize(obj), Encoding.UTF8);
            }
            catch (Exception ex)
            {
                LogLine("Store cleanup warning: " + ex.Message);
            }
        }

        private bool IsSafeInstallDirectoryForDelete(string dir)
        {
            if (string.IsNullOrWhiteSpace(dir)) return false;
            string full = Path.GetFullPath(dir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            string root = Path.GetPathRoot(full).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            if (string.Equals(full, root, StringComparison.OrdinalIgnoreCase)) return false;
            string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile).TrimEnd(Path.DirectorySeparatorChar);
            string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows).TrimEnd(Path.DirectorySeparatorChar);
            string progFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles).TrimEnd(Path.DirectorySeparatorChar);
            string progFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86).TrimEnd(Path.DirectorySeparatorChar);
            if (string.Equals(full, userProfile, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(full, winDir, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(full, progFiles, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(full, progFilesX86, StringComparison.OrdinalIgnoreCase))
                return false;
            if (!Directory.Exists(full)) return false;
            try
            {
                if ((File.GetAttributes(full) & FileAttributes.ReparsePoint) != 0) return false;
                string exeCandidate = Path.Combine(full, "Vizzard.exe");
                if (!File.Exists(exeCandidate)) return false;
                if ((File.GetAttributes(exeCandidate) & FileAttributes.ReparsePoint) != 0) return false;
                return true;
            }
            catch
            {
                return false;
            }
        }

        private void CleanApplicationDirectory()
        {
            if (!Directory.Exists(installDir))
            {
                LogLine("Install folder already absent: " + installDir);
                return;
            }
            if (!IsSafeInstallDirectoryForDelete(installDir))
            {
                LogLine("Refusing to delete unvalidated directory: " + installDir);
                return;
            }

            string selfExe = Path.GetFullPath(Application.ExecutablePath);
            foreach (string file in Directory.GetFiles(installDir))
            {
                string full = Path.GetFullPath(file);
                if (string.Equals(full, selfExe, StringComparison.OrdinalIgnoreCase)) continue;
                try
                {
                    if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) continue;
                    File.Delete(file);
                }
                catch { }
            }
            foreach (string dir in Directory.GetDirectories(installDir))
            {
                try
                {
                    if ((File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0) continue;
                    Directory.Delete(dir, true);
                }
                catch { }
            }
            LogLine("Removed Vizzard application files in " + installDir);
        }

        private static void DeleteSubKeySafe(RegistryKey root, string subKeyPath)
        {
            try { root.DeleteSubKeyTree(subKeyPath, false); } catch { }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (isUninstalling)
            {
                e.Cancel = true;
                return;
            }
            if (finishedCleanly && IsSafeInstallDirectoryForDelete(installDir))
            {
                try
                {
                    var psi = new ProcessStartInfo
                    {
                        FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe"),
                        Arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -Command \"Start-Sleep -Seconds 2; if (Test-Path -LiteralPath $env:VIZZARD_REMOVE_DIR) { Remove-Item -LiteralPath $env:VIZZARD_REMOVE_DIR -Recurse -Force -ErrorAction SilentlyContinue }\"",
                        WorkingDirectory = Path.GetTempPath(),
                        WindowStyle = ProcessWindowStyle.Hidden,
                        CreateNoWindow = true,
                        UseShellExecute = false,
                    };
                    psi.EnvironmentVariables["VIZZARD_REMOVE_DIR"] = installDir;
                    Process.Start(psi);
                }
                catch { }
            }
            base.OnFormClosing(e);
        }
    }

    internal static class Program
    {
        [STAThread]
        public static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool uninstallMode = false;
            bool applyUpdateMode = false;
            string installDirArg = "";
            string zipArg = "";
            string exeArg = "";
            string versionArg = "";
            string logArg = "";
            int pidArg = 0;

            string exeName = Path.GetFileNameWithoutExtension(Application.ExecutablePath) ?? "";
            if (exeName.IndexOf("Uninstall", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                uninstallMode = true;
            }

            if (args != null)
            {
                foreach (var arg in args)
                {
                    if (string.IsNullOrEmpty(arg)) continue;
                    if (string.Equals(arg, "--uninstall", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(arg, "/uninstall", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(arg, "-uninstall", StringComparison.OrdinalIgnoreCase))
                    {
                        uninstallMode = true;
                    }
                    else if (string.Equals(arg, "--apply-update", StringComparison.OrdinalIgnoreCase))
                    {
                        applyUpdateMode = true;
                        uninstallMode = false;
                    }
                    else if (arg.StartsWith("--install-dir=", StringComparison.OrdinalIgnoreCase))
                    {
                        installDirArg = arg.Substring("--install-dir=".Length).Trim('"');
                    }
                    else if (arg.StartsWith("--zip=", StringComparison.OrdinalIgnoreCase))
                    {
                        zipArg = arg.Substring("--zip=".Length).Trim('"');
                    }
                    else if (arg.StartsWith("--exe=", StringComparison.OrdinalIgnoreCase))
                    {
                        exeArg = arg.Substring("--exe=".Length).Trim('"');
                    }
                    else if (arg.StartsWith("--version=", StringComparison.OrdinalIgnoreCase))
                    {
                        versionArg = arg.Substring("--version=".Length).Trim('"');
                    }
                    else if (arg.StartsWith("--log=", StringComparison.OrdinalIgnoreCase))
                    {
                        logArg = arg.Substring("--log=".Length).Trim('"');
                    }
                    else if (arg.StartsWith("--pid=", StringComparison.OrdinalIgnoreCase))
                    {
                        int.TryParse(arg.Substring("--pid=".Length).Trim(), out pidArg);
                    }
                }
            }

            if (applyUpdateMode && !string.IsNullOrEmpty(zipArg))
            {
                Application.Run(new UpdateApplyForm(pidArg, zipArg, installDirArg, exeArg, versionArg, logArg));
            }
            else if (uninstallMode)
            {
                Application.Run(new UninstallForm(installDirArg));
            }
            else
            {
                Application.Run(new SetupForm());
            }
        }
    }
}

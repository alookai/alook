public static partial class AlookWinComputerHelper {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct MONITORINFOEX {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
    public string szDevice;
  }

  private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

  [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(POINT pt);
  [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] private static extern bool OpenClipboard(IntPtr hWndNewOwner);
  [DllImport("user32.dll")] private static extern bool CloseClipboard();
  [DllImport("user32.dll")] private static extern bool EmptyClipboard();
  [DllImport("user32.dll")] private static extern bool IsClipboardFormatAvailable(uint format);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern uint RegisterClipboardFormat(string lpszFormat);
  [DllImport("user32.dll")] private static extern IntPtr GetClipboardData(uint uFormat);
  [DllImport("user32.dll")] private static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);
  [DllImport("user32.dll")] private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX lpmi);
  [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] private static extern int RegOpenKeyEx(UIntPtr hKey, string subKey, uint options, int samDesired, out UIntPtr phkResult);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] private static extern int RegQueryValueEx(UIntPtr hKey, string valueName, IntPtr reserved, out uint type, StringBuilder data, ref uint cbData);
  [DllImport("advapi32.dll")] private static extern int RegCloseKey(UIntPtr hKey);
  [DllImport("kernel32.dll")] private static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);
  [DllImport("kernel32.dll")] private static extern IntPtr GlobalLock(IntPtr hMem);
  [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(IntPtr hMem);
  [DllImport("kernel32.dll")] private static extern UIntPtr GlobalSize(IntPtr hMem);
  [DllImport("kernel32.dll")] private static extern IntPtr GlobalFree(IntPtr hMem);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateFile(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFinalPathNameByHandleW(IntPtr hFile, StringBuilder lpszFilePath, uint cchFilePath, uint dwFlags);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr hObject);

  private static readonly HashSet<string> SOM_INTERACTIVE_ROLES = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "Button", "Hyperlink", "Edit", "CheckBox", "RadioButton", "ComboBox",
    "MenuItem", "TabItem", "Slider", "ListItem", "TreeItem", "DataItem", "SplitButton"
  };

  private struct SomBox { public int Index; public Rect Bounds; }

  private static bool TryInt(Hashtable p, string key, out int val) {
    val = 0;
    if (p == null || !p.ContainsKey(key) || p[key] == null) return false;
    try {
      double d = Convert.ToDouble(p[key]);
      if (double.IsNaN(d) || double.IsInfinity(d)) return false;
      val = (int)Math.Round(d);
      return true;
    } catch { return false; }
  }

  private static double DoubleVal(Hashtable p, string key, double def) {
    if (p == null || !p.ContainsKey(key) || p[key] == null) return def;
    try {
      double d = Convert.ToDouble(p[key]);
      return (double.IsNaN(d) || double.IsInfinity(d)) ? def : d;
    } catch { return def; }
  }

  private static INPUT MakeAbsMove(int x, int y) {
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77);
    int vw = Math.Max(1, GetSystemMetrics(78)), vh = Math.Max(1, GetSystemMetrics(79));
    INPUT mv = new INPUT();
    mv.type = 0;
    mv.u.mi.dx = (int)Math.Round(((x - vx) * 65535.0) / Math.Max(1, vw - 1));
    mv.u.mi.dy = (int)Math.Round(((y - vy) * 65535.0) / Math.Max(1, vh - 1));
    mv.u.mi.dwFlags = 0xC001;
    return mv;
  }

  private static bool SendMove(int x, int y) {
    return SendInput(1, new INPUT[] { MakeAbsMove(x, y) }, Marshal.SizeOf(typeof(INPUT))) > 0;
  }

  private static bool SendDrag(int fx, int fy, int tx, int ty, string btn, int steps, int durationMs) {
    uint down = string.Equals(btn, "right", StringComparison.OrdinalIgnoreCase) ? 0x0008u : 0x0002u;
    uint up = string.Equals(btn, "right", StringComparison.OrdinalIgnoreCase) ? 0x0010u : 0x0004u;
    INPUT d = new INPUT(); d.type = 0; d.u.mi.dwFlags = down;
    if (SendInput(2, new INPUT[] { MakeAbsMove(fx, fy), d }, Marshal.SizeOf(typeof(INPUT))) == 0) return false;
    try {
      int stepMs = Math.Max(1, durationMs / Math.Max(1, steps));
      for (int i = 1; i <= steps; i++) {
        Thread.Sleep(stepMs);
        int ix = (int)Math.Round(fx + ((tx - fx) * (double)i) / steps);
        int iy = (int)Math.Round(fy + ((ty - fy) * (double)i) / steps);
        SendMove(ix, iy);
      }
      return true;
    } finally {
      INPUT u = new INPUT(); u.type = 0; u.u.mi.dwFlags = up;
      SendInput(1, new INPUT[] { u }, Marshal.SizeOf(typeof(INPUT)));
    }
  }

  private static bool ResolvePoint(IntPtr hWnd, int selIdx, int pid, string appName, Hashtable p, string idxKey, string xKey, string yKey, string label, out int px, out int py, out Hashtable err) {
    err = null;
    int idx = Int(p, idxKey, -1);
    if (idx >= 0) {
      AutomationElement el = RequireElement(hWnd, selIdx, pid, appName, idx, false, out err);
      if (err != null) { px = 0; py = 0; return false; }
      if (!TryRectCenter(el.Current.BoundingRectangle, out px, out py)) {
        err = Fail("element_not_clickable", "Element " + idx + " has no valid on-screen bounding rectangle.", null);
        return false;
      }
      return true;
    }
    if (TryInt(p, xKey, out px) && TryInt(p, yKey, out py)) return true;
    err = Fail("invalid_argument", label + " requires " + idxKey + " or both numeric " + xKey + " and " + yKey + ".", null);
    px = 0; py = 0;
    return false;
  }

  public static bool IsPointInsideRect(int x, int y, int left, int top, int right, int bottom) {
    return right > left && bottom > top && x >= left && x < right && y >= top && y < bottom;
  }

  public static bool RectsIntersect(int ax1, int ay1, int ax2, int ay2, int bx1, int by1, int bx2, int by2) {
    return ax2 > ax1 && ay2 > ay1 && bx2 > bx1 && by2 > by1
      && ax1 < bx2 && ax2 > bx1 && ay1 < by2 && ay2 > by1;
  }

  public static bool IsSamePidPopupClass(string cls) {
    return string.Equals(cls, "#32768", StringComparison.OrdinalIgnoreCase)
      || string.Equals(cls, "ComboLBox", StringComparison.OrdinalIgnoreCase);
  }

  private static string ClassNameOf(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return "";
    StringBuilder sb = new StringBuilder(128);
    int n = GetClassName(hWnd, sb, sb.Capacity);
    return n > 0 ? sb.ToString() : "";
  }

  public static bool IsAllowedSamePidPointerHit(long targetHwnd, long rootHwnd, long rootOwnerHwnd, int targetPid, int hitPid, int rootPid, string rootClass, string hitClass, bool insideMainBounds) {
    if (rootHwnd == targetHwnd) return rootPid == targetPid && insideMainBounds;
    if (hitPid != targetPid) return false;
    return rootOwnerHwnd == targetHwnd || IsSamePidPopupClass(rootClass) || IsSamePidPopupClass(hitClass);
  }

  private static bool AssertPointerTargetAllowed(IntPtr hWnd, int targetPid, int cx, int cy, string label, out Hashtable err) {
    err = null;
    AssertNotSecurityForeground();
    RECT wr = BoundsOf(hWnd);
    if (wr.Right <= wr.Left || wr.Bottom <= wr.Top) {
      err = Fail("window_not_focused", "Target window has no valid on-screen bounds for synthetic pointer input.", null);
      return false;
    }
    bool insideMain = IsPointInsideRect(cx, cy, wr.Left, wr.Top, wr.Right, wr.Bottom);
    POINT pt;
    pt.X = cx;
    pt.Y = cy;
    IntPtr hit = WindowFromPoint(pt);
    if (hit == IntPtr.Zero) {
      if (!insideMain) {
        err = Fail(
          "invalid_argument",
          label + " (" + cx + ", " + cy + ") is outside target window bounds (" + wr.Left + "," + wr.Top + " " + (wr.Right - wr.Left) + "x" + (wr.Bottom - wr.Top) + ").",
          "Re-observe the window and choose coordinates strictly inside the target window."
        );
      } else {
        err = Fail("window_not_focused", label + " (" + cx + ", " + cy + ") did not resolve to any visible window.", null);
      }
      return false;
    }
    IntPtr root = GetAncestor(hit, 2u);
    if (root == IntPtr.Zero) root = hit;
    IntPtr rootOwner = GetAncestor(hit, 3u);
    if (rootOwner == IntPtr.Zero) rootOwner = root;
    uint hitPid = 0, rootPid = 0;
    GetWindowThreadProcessId(hit, out hitPid);
    GetWindowThreadProcessId(root, out rootPid);
    if (hitPid == 0) hitPid = rootPid;
    string hitProc = hitPid > 0 ? ProcName((int)hitPid) : "";
    string rootProc = rootPid > 0 ? ProcName((int)rootPid) : "";
    if (!string.IsNullOrEmpty(hitProc)) AssertProcAllowed(hitProc);
    if (!string.IsNullOrEmpty(rootProc) && !string.Equals(rootProc, hitProc, StringComparison.OrdinalIgnoreCase)) AssertProcAllowed(rootProc);
    if (IsAllowedSamePidPointerHit(hWnd.ToInt64(), root.ToInt64(), rootOwner.ToInt64(), targetPid, (int)hitPid, (int)rootPid, ClassNameOf(root), ClassNameOf(hit), insideMain)) {
      return true;
    }
    if (!insideMain) {
      err = Fail(
        "invalid_argument",
        label + " (" + cx + ", " + cy + ") is outside target window bounds (" + wr.Left + "," + wr.Top + " " + (wr.Right - wr.Left) + "x" + (wr.Bottom - wr.Top) + ").",
        "Re-observe the window and choose coordinates strictly inside the target window."
      );
      return false;
    }
    string blocker = !string.IsNullOrEmpty(hitProc) ? hitProc : rootProc;
    err = Fail(
      "window_not_focused",
      label + " (" + cx + ", " + cy + ") is occluded by another window (" + (string.IsNullOrEmpty(blocker) ? "unknown" : blocker) + ").",
      "Bring the target window to the front and ensure no other window covers the target point."
    );
    return false;
  }

  private static Hashtable RunPointerOp(IntPtr hWnd, int selIdx, int pid, string appName, IntPtr fgBefore, bool restore, bool noShot, string kind, string evidence, bool restoreBeforeSnap, int[] checkPoints, Func<bool> op) {
    if (!EnsureForeground(hWnd, restore)) {
      return Fail("window_not_focused", "Target window is not focused for synthetic input.", "Pass \"restoreWindow\": true to restore and focus.");
    }
    POINT saved;
    bool hasSaved = GetCursorPos(out saved);
    try {
      Hashtable hitErr = null;
      if (checkPoints != null) {
        for (int i = 0; i + 1 < checkPoints.Length; i += 2) {
          if (!AssertPointerTargetAllowed(hWnd, pid, checkPoints[i], checkPoints[i + 1], kind + " coordinate", out hitErr)) {
            hasSaved = false;
            return hitErr;
          }
        }
      }
      if (!op()) return UipiFail();
      if (restoreBeforeSnap && hasSaved) { Thread.Sleep(25); SetCursorPos(saved.X, saved.Y); hasSaved = false; }
      Hashtable snap = Snapshot(hWnd, selIdx, pid, appName, DEFAULT_MAX_ELEMENTS, noShot, DEFAULT_MAX_EDGE, "png", false, false);
      return Ok(Map("action", kind, "effect", "unverifiable", "delivery", "foreground", "route", "synthetic_events", "evidence", evidence, "verified", false, "snapshot", snap));
    } finally {
      if (hasSaved) SetCursorPos(saved.X, saved.Y);
      if (restore && fgBefore != IntPtr.Zero && fgBefore != hWnd) EnsureForeground(fgBefore, true);
    }
  }

  private static void DrawSomBoxes(Bitmap bmp, List<SomBox> boxes, int winX, int winY, int winW, int winH) {
    if (boxes == null || boxes.Count == 0 || winW <= 1 || winH <= 1) return;
    double sx = (double)bmp.Width / winW, sy = (double)bmp.Height / winH;
    using (Graphics g = Graphics.FromImage(bmp))
    using (Pen pen = new Pen(Color.FromArgb(240, 235, 56, 36), 2.0f))
    using (SolidBrush bg = new SolidBrush(Color.FromArgb(240, 217, 38, 25)))
    using (SolidBrush fg = new SolidBrush(Color.White))
    using (Font font = new Font("Arial", 9.0f, System.Drawing.FontStyle.Bold)) {
      int limit = Math.Min(80, boxes.Count);
      for (int i = 0; i < limit; i++) {
        Rect r = boxes[i].Bounds;
        float x = (float)((r.X - winX) * sx), y = (float)((r.Y - winY) * sy);
        float w = (float)(r.Width * sx), h = (float)(r.Height * sy);
        if (w < 2 || h < 2 || x + w <= 0 || y + h <= 0 || x >= bmp.Width || y >= bmp.Height) continue;
        g.DrawRectangle(pen, x, y, w, h);
        string label = "#" + boxes[i].Index;
        SizeF sz = g.MeasureString(label, font);
        float bx = Math.Max(0, Math.Min(bmp.Width - sz.Width, x));
        float by = Math.Max(0, Math.Min(bmp.Height - sz.Height, y));
        g.FillRectangle(bg, bx, by, sz.Width, sz.Height);
        g.DrawString(label, font, fg, bx, by);
      }
    }
  }

  private static void SaveScaledBitmap(Bitmap raw, int srcW, int srcH, int maxEdge, double scale, string fmt, string outPath, List<SomBox> somBoxes, int winX, int winY, out int outW, out int outH, out double effScale) {
    double reqScale = Math.Max(0.25, Math.Min(2.0, scale));
    double rawW = srcW * reqScale, rawH = srcH * reqScale;
    int edge = maxEdge > 0 ? maxEdge : DEFAULT_MAX_EDGE;
    double capRatio = Math.Max(rawW, rawH) > edge ? (double)edge / Math.Max(rawW, rawH) : 1.0;
    outW = Math.Max(1, (int)Math.Round(rawW * capRatio));
    outH = Math.Max(1, (int)Math.Round(rawH * capRatio));
    effScale = Math.Round((double)outW / Math.Max(1, srcW), 3);
    ImageFormat imgFmt = fmt == "jpeg" ? ImageFormat.Jpeg : ImageFormat.Png;
    bool annotated = somBoxes != null && somBoxes.Count > 0;
    if (outW != srcW || outH != srcH) {
      using (Bitmap scaled = new Bitmap(outW, outH, PixelFormat.Format32bppArgb)) {
        using (Graphics sg = Graphics.FromImage(scaled)) {
          sg.InterpolationMode = InterpolationMode.HighQualityBicubic;
          sg.DrawImage(raw, 0, 0, outW, outH);
        }
        if (annotated) DrawSomBoxes(scaled, somBoxes, winX, winY, srcW, srcH);
        scaled.Save(outPath, imgFmt);
      }
    } else {
      if (annotated) DrawSomBoxes(raw, somBoxes, winX, winY, srcW, srcH);
      raw.Save(outPath, imgFmt);
    }
  }

  private static void AssertNoBlockedWindowOverlapsRect(RECT targetRect, IntPtr excludeHwnd) {
    AssertNotSecurityForeground();
    foreach (IntPtr hWnd in VisibleWindows()) {
      if (hWnd == excludeHwnd || IsIconic(hWnd)) continue;
      RECT other = BoundsOf(hWnd);
      if (!RectsIntersect(targetRect.Left, targetRect.Top, targetRect.Right, targetRect.Bottom, other.Left, other.Top, other.Right, other.Bottom)) {
        continue;
      }
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      if (pid > 0) AssertProcAllowed(ProcName((int)pid));
    }
  }

  public static string CanonicalizeWindowsPath(string path) {
    if (string.IsNullOrEmpty(path)) return null;
    IntPtr hFile = CreateFile(path, 0u, 7u, IntPtr.Zero, 3u, 0x02000000u, IntPtr.Zero);
    if (hFile == IntPtr.Zero || hFile == new IntPtr(-1)) return null;
    try {
      StringBuilder sb = new StringBuilder(32768);
      uint len = GetFinalPathNameByHandleW(hFile, sb, (uint)sb.Capacity, 0u);
      if (len == 0 || len >= sb.Capacity) return null;
      string resolved = sb.ToString();
      if (resolved.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) {
        return "\\\\" + resolved.Substring(8);
      }
      if (resolved.StartsWith("\\\\?\\", StringComparison.Ordinal)) {
        return resolved.Substring(4);
      }
      return resolved;
    } finally {
      CloseHandle(hFile);
    }
  }

  public static string ValidateWindowsLaunchTarget(string raw) {
    if (string.IsNullOrWhiteSpace(raw)) return "\"app\" must be a non-empty executable name or .exe path.";
    for (int i = 0; i < raw.Length; i++) {
      char c = raw[i];
      if (char.IsControl(c)) return "Application target must not contain control characters or NUL bytes.";
      if (c == '"' || c == '\'' || c == ';' || c == '|' || c == '&' || c == '<' || c == '>' || c == '`' || c == '$' || c == '%') {
        return "Application target contains disallowed shell character.";
      }
    }
    string trimmed = raw.Trim();
    if (trimmed.StartsWith("\\\\") || trimmed.StartsWith("//")) return "UNC network paths are not permitted for launchApp.";
    if (trimmed.Contains("..")) return "Path traversal segments are not permitted for launchApp.";
    if (trimmed.EndsWith("\\") || trimmed.EndsWith("/")) return "Application target must reference an executable file.";
    int colonIdx = trimmed.IndexOf(':');
    if (colonIdx >= 0) {
      bool validDrive = trimmed.Length >= 3 && char.IsLetter(trimmed[0]) && trimmed[1] == ':' && (trimmed[2] == '\\' || trimmed[2] == '/') && trimmed.IndexOf(':', 2) < 0;
      if (!validDrive) return "URI schemes and protocol handlers are not permitted for launchApp.";
    }
    string ext = Path.GetExtension(trimmed);
    if (!string.IsNullOrEmpty(ext) && !string.Equals(ext, ".exe", StringComparison.OrdinalIgnoreCase)) {
      return "Only .exe executables are permitted for launchApp (rejected \"" + ext + "\").";
    }
    return null;
  }

  private static string ReadRegistryDefaultString(UIntPtr rootKey, string subKey) {
    UIntPtr hKey;
    if (RegOpenKeyEx(rootKey, subKey, 0u, 0x20019, out hKey) != 0) return null;
    try {
      uint type = 0;
      StringBuilder sb = new StringBuilder(2048);
      uint cbData = (uint)(sb.Capacity * 2);
      if (RegQueryValueEx(hKey, "", IntPtr.Zero, out type, sb, ref cbData) != 0) return null;
      if (type != 1u && type != 2u) return null;
      string raw = sb.ToString().Trim();
      if (type == 2u) raw = Environment.ExpandEnvironmentVariables(raw);
      return raw.Length > 0 ? raw : null;
    } finally {
      RegCloseKey(hKey);
    }
  }

  private static string ResolveWindowsExecutable(string appName) {
    string trimmed = (appName ?? "").Trim();
    if (trimmed.Length >= 3 && char.IsLetter(trimmed[0]) && trimmed[1] == ':') {
      try {
        string full = Path.GetFullPath(trimmed);
        if (!full.StartsWith("\\\\") && full.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) && File.Exists(full)) return full;
      } catch { }
      return null;
    }
    if (trimmed.IndexOf('\\') >= 0 || trimmed.IndexOf('/') >= 0) return null;
    string exeName = trimmed.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? trimmed : (trimmed + ".exe");
    string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
    string[] dirs = pathEnv.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
    for (int i = 0; i < dirs.Length; i++) {
      string dir = dirs[i].Trim().Trim('"');
      if (dir.Length < 3 || dir.StartsWith("\\\\") || !Path.IsPathRooted(dir)) continue;
      string cand = Path.Combine(dir, exeName);
      if (File.Exists(cand)) return Path.GetFullPath(cand);
    }
    string[] sysDirs = new string[] {
      Environment.GetFolderPath(Environment.SpecialFolder.System),
      Environment.GetFolderPath(Environment.SpecialFolder.Windows)
    };
    for (int i = 0; i < sysDirs.Length; i++) {
      if (string.IsNullOrEmpty(sysDirs[i])) continue;
      string cand = Path.Combine(sysDirs[i], exeName);
      if (File.Exists(cand)) return Path.GetFullPath(cand);
    }
    string regSub = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\" + exeName;
    UIntPtr[] roots = new UIntPtr[] { new UIntPtr(0x80000001u), new UIntPtr(0x80000002u) };
    for (int i = 0; i < roots.Length; i++) {
      string regVal = ReadRegistryDefaultString(roots[i], regSub);
      if (string.IsNullOrEmpty(regVal)) continue;
      string cleaned = regVal.Trim().Trim('"');
      if (ValidateWindowsLaunchTarget(cleaned) != null) continue;
      if (cleaned.Length >= 3 && char.IsLetter(cleaned[0]) && cleaned[1] == ':' && File.Exists(cleaned)) {
        string full = Path.GetFullPath(cleaned);
        if (!full.StartsWith("\\\\") && full.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) return full;
      }
    }
    return null;
  }

  private static Hashtable LaunchAppSafely(Hashtable p) {
    string appName = Str(p, "app", "");
    bool activate = Bool(p, "activate", true);
    AssertProcAllowed(appName);
    string invalidReason = ValidateWindowsLaunchTarget(appName);
    if (invalidReason != null) return Fail("invalid_argument", invalidReason, null);
    string resolvedExe = ResolveWindowsExecutable(appName);
    if (string.IsNullOrEmpty(resolvedExe)) return Fail("app_not_found", "Executable not found: " + appName, null);
    string canonicalExe = CanonicalizeWindowsPath(resolvedExe);
    if (string.IsNullOrEmpty(canonicalExe)) return Fail("permission_denied", "Unable to canonicalize executable path: " + resolvedExe, null);
    string invalidCanon = ValidateWindowsLaunchTarget(canonicalExe);
    if (invalidCanon != null) return Fail("permission_denied", "Canonical executable target rejected: " + invalidCanon, null);
    string resolvedBase = Path.GetFileNameWithoutExtension(canonicalExe);
    AssertProcAllowed(resolvedExe);
    AssertProcAllowed(canonicalExe);
    AssertProcAllowed(resolvedBase);
    try {
      FileVersionInfo fvi = FileVersionInfo.GetVersionInfo(canonicalExe);
      if (!string.IsNullOrEmpty(fvi.ProductName)) AssertProcAllowed(fvi.ProductName);
      if (!string.IsNullOrEmpty(fvi.InternalName)) AssertProcAllowed(fvi.InternalName);
      if (!string.IsNullOrEmpty(fvi.OriginalFilename)) AssertProcAllowed(fvi.OriginalFilename);
    } catch (InvalidOperationException ex) {
      if (IsPolicyException(ex)) throw;
    } catch { }
    ProcessStartInfo psi = new ProcessStartInfo(canonicalExe);
    psi.UseShellExecute = false;
    psi.WorkingDirectory = Path.GetDirectoryName(canonicalExe) ?? Environment.CurrentDirectory;
    Process proc = Process.Start(psi);
    if (proc == null) return Fail("app_not_found", "Failed to launch: " + appName, null);
    try { proc.WaitForInputIdle(3000); } catch { }
    string resolvedName = resolvedBase;
    int resolvedPid = 0;
    try { resolvedPid = proc.Id; resolvedName = proc.ProcessName ?? resolvedBase; } catch { }
    if (IsSecurityProc(resolvedName) || IsBlockedAppName(resolvedName)) {
      try { if (!proc.HasExited) proc.Kill(); } catch { }
      if (IsSecurityProc(resolvedName)) return Fail("security_prompt_blocked", "Blocked security prompt: " + resolvedName, null);
      return Fail("app_blocked", "Blocked sensitive credential manager: " + resolvedName, null);
    }
    if (!activate) {
      try {
        proc.Refresh();
        if (proc.MainWindowHandle != IntPtr.Zero) ShowWindow(proc.MainWindowHandle, 6);
      } catch { }
    }
    return Ok(Map("id", resolvedName.ToLowerInvariant() + ":" + resolvedPid, "name", resolvedName, "pid", resolvedPid, "active", activate));
  }

  private static Hashtable CaptureDisplay(Hashtable p) {
    AssertNotSecurityForeground();
    List<MONITORINFOEX> monitors = new List<MONITORINFOEX>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr hMon, IntPtr hdc, ref RECT rc, IntPtr data) {
      MONITORINFOEX mi = new MONITORINFOEX();
      mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
      if (GetMonitorInfo(hMon, ref mi)) monitors.Add(mi);
      return true;
    }, IntPtr.Zero);
    if (monitors.Count == 0) return Fail("screenshot_failed", "No active Windows displays enumerated.", null);
    monitors.Sort((a, b) => (((a.dwFlags & 1) != 0) ? 0 : 1).CompareTo(((b.dwFlags & 1) != 0) ? 0 : 1));
    int reqIdx = Int(p, "displayIndex", 0);
    if (reqIdx < 0 || reqIdx >= monitors.Count) return Fail("invalid_argument", "displayIndex " + reqIdx + " out of range.", null);

    Hashtable[] displayInfos = new Hashtable[monitors.Count];
    for (int i = 0; i < monitors.Count; i++) {
      RECT r = monitors[i].rcMonitor;
      displayInfos[i] = Map(
        "index", i,
        "id", monitors[i].szDevice ?? ("display-" + i),
        "x", r.Left,
        "y", r.Top,
        "width", Math.Max(1, r.Right - r.Left),
        "height", Math.Max(1, r.Bottom - r.Top),
        "scale", 1.0,
        "isPrimary", (monitors[i].dwFlags & 1) != 0
      );
    }
    RECT mr = monitors[reqIdx].rcMonitor;
    AssertNoBlockedWindowOverlapsRect(mr, IntPtr.Zero);
    int mw = Math.Max(1, mr.Right - mr.Left), mh = Math.Max(1, mr.Bottom - mr.Top);
    string fmt = string.Equals(Str(p, "format", "png"), "jpeg", StringComparison.OrdinalIgnoreCase) ? "jpeg" : "png";
    int maxEdge = Int(p, "maxEdge", DEFAULT_MAX_EDGE);
    double scale = DoubleVal(p, "scale", 1.0);
    string captureId = "win-disp-" + Interlocked.Increment(ref _snapshotSeq);
    try {
      using (Bitmap raw = new Bitmap(mw, mh, PixelFormat.Format32bppArgb)) {
        bool blitted = false;
        using (Graphics g = Graphics.FromImage(raw)) {
          IntPtr dst = g.GetHdc();
          IntPtr src = GetDC(IntPtr.Zero);
          try {
            if (src != IntPtr.Zero) blitted = BitBlt(dst, 0, 0, mw, mh, src, mr.Left, mr.Top, 0x00CC0020);
          } finally {
            if (src != IntPtr.Zero) ReleaseDC(IntPtr.Zero, src);
            g.ReleaseHdc(dst);
          }
        }
        if (!blitted) return Fail("screenshot_failed", "BitBlt failed capturing display.", null);
        AssertNoBlockedWindowOverlapsRect(mr, IntPtr.Zero);
        string outPath = Path.Combine(Path.GetTempPath(), "computer-driver-" + captureId + (fmt == "jpeg" ? ".jpg" : ".png"));
        int tw, th; double effScale;
        SaveScaledBitmap(raw, mw, mh, maxEdge, scale, fmt, outPath, null, 0, 0, out tw, out th, out effScale);
        Hashtable shot = Map("captureId", captureId, "path", outPath, "format", fmt, "width", tw, "height", th, "scale", effScale);
        return Ok(Map("ok", true, "displays", displayInfos, "displayIndex", reqIdx, "screenshot", shot));
      }
    } catch (InvalidOperationException ex) {
      if (IsPolicyException(ex)) throw;
      return Fail("screenshot_failed", ex.Message, null);
    } catch (Exception ex) {
      return Fail("screenshot_failed", ex.Message, null);
    }
  }

  private static bool IsZeroClipboardFlag(uint fmt) {
    if (fmt == 0 || !IsClipboardFormatAvailable(fmt)) return false;
    IntPtr hMem = GetClipboardData(fmt);
    if (hMem == IntPtr.Zero) return false;
    ulong sz = GlobalSize(hMem).ToUInt64();
    if (sz == 0) return true;
    IntPtr ptr = GlobalLock(hMem);
    if (ptr == IntPtr.Zero) return true;
    try {
      return sz >= 4 ? (Marshal.ReadInt32(ptr) == 0) : (Marshal.ReadByte(ptr) == 0);
    } finally {
      GlobalUnlock(hMem);
    }
  }

  private static bool OpenClipboardWithRetry() {
    for (int i = 0; i < 5; i++) {
      if (OpenClipboard(IntPtr.Zero)) return true;
      if (i < 4) Thread.Sleep(20);
    }
    return false;
  }

  private static Hashtable ReadClipboard(Hashtable p) {
    IntPtr fg; uint fgPid = ForegroundPid(out fg);
    if (fgPid > 0) AssertProcAllowed(ProcName((int)fgPid));
    uint fmtExclude = RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing");
    uint fmtIgnore = RegisterClipboardFormat("Clipboard Viewer Ignore");
    uint fmtHistory = RegisterClipboardFormat("CanIncludeInClipboardHistory");
    uint fmtCloud = RegisterClipboardFormat("CanUploadToCloudClipboard");
    int maxChars = Math.Max(1, Math.Min(65536, Int(p, "maxChars", 16384)));
    string full = "";
    if (!OpenClipboardWithRetry()) return Fail("accessibility_error", "Failed to open Windows clipboard.", null);
    try {
      if ((fmtExclude != 0 && IsClipboardFormatAvailable(fmtExclude)) || (fmtIgnore != 0 && IsClipboardFormatAvailable(fmtIgnore))) {
        return Fail("app_blocked", "Clipboard contains concealed/sensitive data excluded from monitor processing.", "Password managers and concealed clipboard entries are blocked to protect secrets.");
      }
      if (IsZeroClipboardFlag(fmtHistory) || IsZeroClipboardFlag(fmtCloud)) {
        return Fail("app_blocked", "Clipboard entry is marked excluded from clipboard history or cloud sync.", "Password managers and concealed clipboard entries are blocked to protect secrets.");
      }
      if (IsClipboardFormatAvailable(13)) {
        IntPtr hData = GetClipboardData(13);
        if (hData != IntPtr.Zero) {
          IntPtr ptr = GlobalLock(hData);
          if (ptr != IntPtr.Zero) {
            try { full = Marshal.PtrToStringUni(ptr) ?? ""; }
            finally { GlobalUnlock(hData); }
          }
        }
      }
    } finally { CloseClipboard(); }
    bool trunc = full.Length > maxChars;
    return Ok(Map("ok", true, "text", trunc ? full.Substring(0, maxChars) : full, "length", full.Length, "truncated", trunc, "empty", full.Length == 0));
  }

  private static Hashtable WriteClipboard(Hashtable p) {
    if (p == null || !(p["text"] is string)) return Fail("invalid_argument", "\"text\" must be a string.", null);
    string text = (string)p["text"];
    if (text.IndexOf('\0') >= 0) return Fail("invalid_argument", "Clipboard text must not contain NUL bytes.", null);
    if (text.Length > 196608) return Fail("invalid_argument", "Clipboard text exceeds 196608 characters.", null);
    if (!OpenClipboardWithRetry()) return Fail("accessibility_error", "Failed to open Windows clipboard.", null);
    try {
      EmptyClipboard();
      char[] chars = (text + "\0").ToCharArray();
      IntPtr hMem = GlobalAlloc(0x0002, new UIntPtr((uint)(chars.Length * 2)));
      if (hMem == IntPtr.Zero) return Fail("accessibility_error", "GlobalAlloc failed for clipboard write.", null);
      IntPtr ptr = GlobalLock(hMem);
      if (ptr == IntPtr.Zero) { GlobalFree(hMem); return Fail("accessibility_error", "GlobalLock failed for clipboard write.", null); }
      try { Marshal.Copy(chars, 0, ptr, chars.Length); } finally { GlobalUnlock(hMem); }
      if (SetClipboardData(13, hMem) == IntPtr.Zero) { GlobalFree(hMem); return Fail("accessibility_error", "SetClipboardData failed.", null); }
    } finally { CloseClipboard(); }
    return Ok(Map("ok", true, "length", text.Length));
  }

  private static Hashtable ExecuteWindowAction(IntPtr hWnd, int selIdx, int pid, string appName, IntPtr fgBefore, bool noShot, Hashtable p) {
    string act = Str(p, "action", "");
    string waEffect = "confirmed";
    if (act == "move") {
      int mx, my;
      if (!TryInt(p, "x", out mx) || !TryInt(p, "y", out my)) return Fail("invalid_argument", "windowAction move requires numeric x and y.", null);
      if (!SetWindowPos(hWnd, IntPtr.Zero, mx, my, 0, 0, 0x0015)) return UipiFail();
    } else if (act == "resize") {
      int w, h;
      if (!TryInt(p, "width", out w) || !TryInt(p, "height", out h) || w < 50 || h < 50) return Fail("invalid_argument", "resize requires numeric width and height >= 50.", null);
      if (!SetWindowPos(hWnd, IntPtr.Zero, 0, 0, w, h, 0x0016)) return UipiFail();
    } else if (act == "minimize") {
      if (!IsWindow(hWnd)) return Fail("window_stale", "Target window is no longer valid.", null);
      ShowWindow(hWnd, 6); noShot = true;
      Thread.Sleep(40);
      if (!IsIconic(hWnd)) waEffect = "unverifiable";
    } else if (act == "maximize") {
      if (!IsWindow(hWnd)) return Fail("window_stale", "Target window is no longer valid.", null);
      ShowWindow(hWnd, 3);
    } else if (act == "restore") {
      if (!IsWindow(hWnd)) return Fail("window_stale", "Target window is no longer valid.", null);
      ShowWindow(hWnd, 9);
    } else if (act == "close") {
      if (!Bool(p, "allowClose", false)) return Fail("permission_denied", "Closing a window requires explicit \"allowClose\": true.", null);
      if (!PostMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero)) return UipiFail();
      Thread.Sleep(40);
      bool closed = !IsWindow(hWnd);
      string snapId = "win-" + Interlocked.Increment(ref _snapshotSeq);
      Hashtable closedSnap = Map("id", snapId, "app", Map("id", appName.ToLowerInvariant() + ":" + pid, "name", appName, "pid", pid, "active", false), "window", WindowInfo(hWnd, selIdx, pid, fgBefore), "treeText", "", "elementCount", 0);
      return Ok(Map("action", "windowAction", "effect", closed ? "confirmed" : "unverifiable", "delivery", "background", "route", "win32", "evidence", "win32:close", "verified", closed, "snapshot", closedSnap));
    } else return Fail("invalid_argument", "Unsupported windowAction: " + act, null);
    Thread.Sleep(40);
    Hashtable waSnap = Snapshot(hWnd, selIdx, pid, appName, DEFAULT_MAX_ELEMENTS, noShot, DEFAULT_MAX_EDGE, "png", false, false);
    return Ok(Map("action", "windowAction", "effect", waEffect, "delivery", DeliveryAfter(fgBefore, hWnd), "route", "win32", "evidence", "win32:" + act, "verified", waEffect == "confirmed", "snapshot", waSnap));
  }

  public static Hashtable MapDispatchException(Exception ex) {
    if (ex is ElementNotAvailableException)
      return Fail("window_stale", ex.Message, "Re-observe the window to refresh stale UI elements.");
    if (ex is ElementNotEnabledException) return Fail("element_not_enabled", ex.Message, null);
    if (ex is UnauthorizedAccessException)
      return Fail("permission_denied", ex.Message, "Target window may be elevated (Administrator).");
    InvalidOperationException inv = ex as InvalidOperationException;
    if (inv != null && IsPolicyException(inv)) {
      string code, msg;
      PolicyDetails(inv, out code, out msg);
      return Fail(code, msg, null);
    }
    return Fail("accessibility_error", ex != null ? ex.Message : "Unknown error", null);
  }
}

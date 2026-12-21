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
  [DllImport("kernel32.dll")] private static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);
  [DllImport("kernel32.dll")] private static extern IntPtr GlobalLock(IntPtr hMem);
  [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(IntPtr hMem);
  [DllImport("kernel32.dll")] private static extern IntPtr GlobalFree(IntPtr hMem);

  private static readonly HashSet<string> SOM_INTERACTIVE_ROLES = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "Button", "Hyperlink", "Edit", "CheckBox", "RadioButton", "ComboBox",
    "MenuItem", "TabItem", "Slider", "ListItem", "TreeItem", "DataItem", "SplitButton"
  };

  private struct SomBox { public int Index; public Rect Bounds; }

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

  private static bool ResolvePoint(IntPtr hWnd, int selIdx, int pid, string appName, Hashtable p, string idxKey, string xKey, string yKey, int defX, int defY, out int px, out int py, out Hashtable err) {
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
    px = Int(p, xKey, defX);
    py = Int(p, yKey, defY);
    return true;
  }

  private static Hashtable RunPointerOp(IntPtr hWnd, int selIdx, int pid, string appName, IntPtr fgBefore, bool restore, bool noShot, string kind, string evidence, bool restoreBeforeSnap, Func<bool> op) {
    POINT saved; bool hasSaved = GetCursorPos(out saved);
    try {
      if (!op()) return UipiFail();
      if (restoreBeforeSnap && hasSaved) { Thread.Sleep(25); SetCursorPos(saved.X, saved.Y); hasSaved = false; }
      Hashtable snap = Snapshot(hWnd, selIdx, pid, appName, DEFAULT_MAX_ELEMENTS, noShot, DEFAULT_MAX_EDGE, "png", false);
      return Ok(Map("action", kind, "effect", "unverifiable", "delivery", "foreground", "route", "synthetic_events", "evidence", evidence, "verified", false, "snapshot", snap));
    } finally {
      if (hasSaved) SetCursorPos(saved.X, saved.Y);
      if (restore && fgBefore != IntPtr.Zero && fgBefore != hWnd) EnsureForeground(fgBefore, true);
    }
  }

  private static void DrawSomBoxes(Bitmap bmp, List<SomBox> boxes, int winX, int winY, int winW, int winH) {
    if (boxes == null || boxes.Count == 0 || winW <= 1 || winH <= 1) return;
    double sx = (double)bmp.Width / winW;
    double sy = (double)bmp.Height / winH;
    using (Graphics g = Graphics.FromImage(bmp))
    using (Pen pen = new Pen(Color.FromArgb(240, 235, 56, 36), 2.0f))
    using (SolidBrush bg = new SolidBrush(Color.FromArgb(240, 217, 38, 25)))
    using (SolidBrush fg = new SolidBrush(Color.White))
    using (Font font = new Font("Arial", 9.0f, System.Drawing.FontStyle.Bold)) {
      int limit = Math.Min(80, boxes.Count);
      for (int i = 0; i < limit; i++) {
        Rect r = boxes[i].Bounds;
        float x = (float)((r.X - winX) * sx);
        float y = (float)((r.Y - winY) * sy);
        float w = (float)(r.Width * sx);
        float h = (float)(r.Height * sy);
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

  private static void AssertScreenCaptureAllowed() {
    AssertNotSecurityForeground();
    IntPtr fg; uint fgPid = ForegroundPid(out fg);
    if (fgPid > 0) AssertProcAllowed(ProcName((int)fgPid));
    foreach (IntPtr hWnd in VisibleWindows()) {
      uint pid; GetWindowThreadProcessId(hWnd, out pid);
      if (pid > 0) AssertProcAllowed(ProcName((int)pid));
    }
  }

  private static Hashtable CaptureDisplay(Hashtable p) {
    AssertScreenCaptureAllowed();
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
      displayInfos[i] = Map("index", i, "id", monitors[i].szDevice ?? ("display-" + i), "width", Math.Max(1, r.Right - r.Left), "height", Math.Max(1, r.Bottom - r.Top), "scale", 1.0, "isPrimary", (monitors[i].dwFlags & 1) != 0);
    }
    RECT mr = monitors[reqIdx].rcMonitor;
    int mw = Math.Max(1, mr.Right - mr.Left), mh = Math.Max(1, mr.Bottom - mr.Top);
    string fmt = string.Equals(Str(p, "format", "png"), "jpeg", StringComparison.OrdinalIgnoreCase) ? "jpeg" : "png";
    int maxEdge = Int(p, "maxEdge", DEFAULT_MAX_EDGE);
    string captureId = "win-disp-" + Interlocked.Increment(ref _snapshotSeq);
    try {
      using (Bitmap raw = new Bitmap(mw, mh, PixelFormat.Format32bppArgb)) {
        using (Graphics g = Graphics.FromImage(raw)) {
          IntPtr dst = g.GetHdc();
          IntPtr src = GetDC(IntPtr.Zero);
          try {
            if (src != IntPtr.Zero) BitBlt(dst, 0, 0, mw, mh, src, mr.Left, mr.Top, 0x00CC0020);
          } finally {
            if (src != IntPtr.Zero) ReleaseDC(IntPtr.Zero, src);
            g.ReleaseHdc(dst);
          }
        }
        int edge = maxEdge > 0 ? maxEdge : DEFAULT_MAX_EDGE;
        double ratio = Math.Max(mw, mh) > edge ? (double)edge / Math.Max(mw, mh) : 1.0;
        int tw = Math.Max(1, (int)Math.Round(mw * ratio)), th = Math.Max(1, (int)Math.Round(mh * ratio));
        string outPath = Path.Combine(Path.GetTempPath(), "computer-driver-" + captureId + (fmt == "jpeg" ? ".jpg" : ".png"));
        ImageFormat imgFmt = fmt == "jpeg" ? ImageFormat.Jpeg : ImageFormat.Png;
        if (tw != mw || th != mh) {
          using (Bitmap scaled = new Bitmap(tw, th, PixelFormat.Format32bppArgb)) {
            using (Graphics sg = Graphics.FromImage(scaled)) {
              sg.InterpolationMode = InterpolationMode.HighQualityBicubic;
              sg.DrawImage(raw, 0, 0, tw, th);
            }
            scaled.Save(outPath, imgFmt);
          }
        } else raw.Save(outPath, imgFmt);
        Hashtable shot = Map("captureId", captureId, "path", outPath, "format", fmt, "width", tw, "height", th, "scale", Math.Round(ratio, 3));
        return Ok(Map("ok", true, "displays", displayInfos, "displayIndex", reqIdx, "screenshot", shot));
      }
    } catch (Exception ex) {
      return Fail("screenshot_failed", ex.Message, null);
    }
  }

  private static Hashtable ReadClipboard(Hashtable p) {
    IntPtr fg; uint fgPid = ForegroundPid(out fg);
    if (fgPid > 0) AssertProcAllowed(ProcName((int)fgPid));
    uint fmtExclude = RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing");
    uint fmtHistory = RegisterClipboardFormat("CanIncludeInClipboardHistory");
    if (fmtExclude != 0 && IsClipboardFormatAvailable(fmtExclude)) {
      return Fail("app_blocked", "Clipboard contains concealed/sensitive data excluded from monitor processing.", "Password managers and concealed clipboard entries are blocked to protect secrets.");
    }
    int maxChars = Math.Max(1, Math.Min(65536, Int(p, "maxChars", 16384)));
    string full = "";
    if (!OpenClipboard(IntPtr.Zero)) return Fail("accessibility_error", "Failed to open Windows clipboard.", null);
    try {
      if (fmtHistory != 0 && IsClipboardFormatAvailable(fmtHistory)) {
        IntPtr hHist = GetClipboardData(fmtHistory);
        if (hHist != IntPtr.Zero) {
          IntPtr pHist = GlobalLock(hHist);
          try {
            if (pHist != IntPtr.Zero && Marshal.ReadInt32(pHist) == 0) {
              return Fail("app_blocked", "Clipboard entry is marked excluded from clipboard history.", "Password managers and concealed clipboard entries are blocked to protect secrets.");
            }
          } finally { GlobalUnlock(hHist); }
        }
      }
      if (IsClipboardFormatAvailable(13)) {
        IntPtr hData = GetClipboardData(13);
        if (hData != IntPtr.Zero) {
          IntPtr ptr = GlobalLock(hData);
          try { if (ptr != IntPtr.Zero) full = Marshal.PtrToStringUni(ptr) ?? ""; }
          finally { GlobalUnlock(hData); }
        }
      }
    } finally { CloseClipboard(); }
    bool trunc = full.Length > maxChars;
    return Ok(Map("ok", true, "text", trunc ? full.Substring(0, maxChars) : full, "length", full.Length, "truncated", trunc, "empty", full.Length == 0));
  }

  private static Hashtable WriteClipboard(Hashtable p) {
    if (p == null || !(p["text"] is string)) return Fail("invalid_argument", "\"text\" must be a string.", null);
    string text = (string)p["text"];
    if (text.Length > 262144) return Fail("invalid_argument", "Clipboard text exceeds 262144 characters.", null);
    if (!OpenClipboard(IntPtr.Zero)) return Fail("accessibility_error", "Failed to open Windows clipboard.", null);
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
    if (act == "move") {
      if (!SetWindowPos(hWnd, IntPtr.Zero, Int(p, "x", 0), Int(p, "y", 0), 0, 0, 0x0015)) return UipiFail();
    } else if (act == "resize") {
      int w = Int(p, "width", 0), h = Int(p, "height", 0);
      if (w < 50 || h < 50) return Fail("invalid_argument", "resize requires width and height >= 50.", null);
      if (!SetWindowPos(hWnd, IntPtr.Zero, 0, 0, w, h, 0x0016)) return UipiFail();
    } else if (act == "minimize") { ShowWindow(hWnd, 6); noShot = true; }
    else if (act == "maximize") { ShowWindow(hWnd, 3); }
    else if (act == "restore") { ShowWindow(hWnd, 9); }
    else if (act == "close") {
      if (!Bool(p, "allowClose", false)) return Fail("permission_denied", "Closing a window requires explicit \"allowClose\": true.", null);
      PostMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero);
      string snapId = "win-" + Interlocked.Increment(ref _snapshotSeq);
      Hashtable closedSnap = Map("id", snapId, "app", Map("id", appName.ToLowerInvariant() + ":" + pid, "name", appName, "pid", pid, "active", false), "window", WindowInfo(hWnd, selIdx, pid, fgBefore), "treeText", "", "elementCount", 0);
      return Ok(Map("action", "windowAction", "effect", "confirmed", "delivery", "background", "route", "win32", "evidence", "win32:close", "verified", true, "snapshot", closedSnap));
    } else return Fail("invalid_argument", "Unsupported windowAction: " + act, null);
    Thread.Sleep(40);
    Hashtable waSnap = Snapshot(hWnd, selIdx, pid, appName, DEFAULT_MAX_ELEMENTS, noShot, DEFAULT_MAX_EDGE, "png", false);
    return Ok(Map("action", "windowAction", "effect", "confirmed", "delivery", DeliveryAfter(fgBefore, hWnd), "route", "win32", "evidence", "win32:" + act, "verified", true, "snapshot", waSnap));
  }
}

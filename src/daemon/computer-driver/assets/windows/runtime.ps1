param([switch]$Serve, [string]$CacheDllPath = "")
$ErrorActionPreference = "Stop"

$csharpSource = @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;

public static partial class AlookWinComputerHelper {
  private const int MAX_DEPTH = 32;
  private const int DEFAULT_MAX_ELEMENTS = 400;
  private const int DEFAULT_MAX_EDGE = 1280;
  private const int MAX_CACHED_WINDOWS = 32;
  private const long WALK_DEADLINE_MS = 8000;

  private static readonly HashSet<string> SECURITY_PROCS = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "credentialuibroker", "consent", "consentui", "logonui", "lsass"
  };
  private static readonly string[] BLOCKED_APP_TOKENS = new string[] {
    "1password", "bitwarden", "dashlane", "lastpass", "nordpass", "protonpass",
    "keepass", "enpass", "keeper", "strongbox", "roboform"
  };
  private static readonly Dictionary<string, ushort> VK_MAP = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase) {
    { "ctrl", 0x11 }, { "control", 0x11 }, { "cmdorctrl", 0x11 }, { "alt", 0x12 }, { "option", 0x12 }, { "opt", 0x12 },
    { "shift", 0x10 }, { "meta", 0x5B }, { "win", 0x5B }, { "windows", 0x5B }, { "cmd", 0x5B }, { "command", 0x5B }, { "super", 0x5B },
    { "enter", 0x0D }, { "return", 0x0D }, { "tab", 0x09 }, { "esc", 0x1B }, { "escape", 0x1B },
    { "space", 0x20 }, { "spacebar", 0x20 }, { "backspace", 0x08 }, { "bs", 0x08 },
    { "del", 0x2E }, { "delete", 0x2E }, { "forwarddelete", 0x2E }, { "insert", 0x2D }, { "ins", 0x2D },
    { "up", 0x26 }, { "down", 0x28 }, { "left", 0x25 }, { "right", 0x27 },
    { "home", 0x24 }, { "end", 0x23 }, { "pageup", 0x21 }, { "pagedown", 0x22 },
    { "-", 0xBD }, { "=", 0xBB }, { "[", 0xDB }, { "]", 0xDD }, { "\\", 0xDC },
    { ";", 0xBA }, { "'", 0xDE }, { ",", 0xBC }, { ".", 0xBE }, { "/", 0xBF }, { "`", 0xC0 }
  };

  private static long _snapshotSeq = 0;
  private static readonly Dictionary<string, List<AutomationElement>> _elements =
    new Dictionary<string, List<AutomationElement>>(StringComparer.OrdinalIgnoreCase);
  private static readonly List<string> _elementOrder = new List<string>();

  static AlookWinComputerHelper() {
    try {
      if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware();
    } catch {
      try { SetProcessDPIAware(); } catch { }
    }
  }

  [StructLayout(LayoutKind.Sequential)] private struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] private struct INPUT { public uint type; public InputUnion u; }
  [StructLayout(LayoutKind.Explicit)] private struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)] private struct MOUSEINPUT {
    public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)] private struct KEYBDINPUT {
    public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo;
  }
  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] private static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] private static extern IntPtr GetWindowDC(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hWnd, IntPtr hdc);
  [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT pt);
  [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] private static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] private static extern int GetSystemMetrics(int idx);
  [DllImport("gdi32.dll")] private static extern bool BitBlt(IntPtr dst, int x, int y, int w, int h, IntPtr src, int sx, int sy, uint rop);
  [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out RECT rect, int size);
  [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out int value, int size);
  [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();

  private static string Str(Hashtable p, string key, string fallback) { return (p != null && p[key] != null) ? p[key].ToString() : fallback; }
  private static int Int(Hashtable p, string key, int fallback) { return (p != null && p[key] != null) ? Convert.ToInt32(p[key]) : fallback; }
  private static bool Bool(Hashtable p, string key, bool fallback) { return (p != null && p[key] != null) ? Convert.ToBoolean(p[key]) : fallback; }
  private static Hashtable Map(params object[] kv) {
    Hashtable h = new Hashtable();
    for (int i = 0; i + 1 < kv.Length; i += 2) { if (kv[i + 1] != null) h[kv[i]] = kv[i + 1]; }
    return h;
  }
  private static Hashtable Ok(object result) { return Map("ok", true, "result", result); }
  private static Hashtable Fail(string code, string error, string hint) { return Map("ok", false, "code", code, "error", error, "hint", string.IsNullOrEmpty(hint) ? null : hint); }
  private static Hashtable UipiFail() { return Fail("permission_denied", "Windows UIPI or input restriction blocked synthetic input.", "Target window may be elevated (Administrator)."); }
  private static string DeliveryAfter(IntPtr fgBefore, IntPtr hWnd) { IntPtr fgAfter = GetForegroundWindow(); return (fgAfter != fgBefore && fgAfter == hWnd) ? "foreground" : "background"; }
  public static string NormalizeProcName(string name) {
    string s = (name ?? "").Trim().TrimEnd('/', '\\');
    int slash = Math.Max(s.LastIndexOf('\\'), s.LastIndexOf('/'));
    if (slash >= 0) s = s.Substring(slash + 1);
    if (s.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) s = s.Substring(0, s.Length - 4);
    return s;
  }
  public static bool IsSecurityProc(string name) {
    string norm = NormalizeProcName(name);
    return !string.IsNullOrEmpty(norm) && SECURITY_PROCS.Contains(norm);
  }
  public static bool IsBlockedAppName(string name) {
    string norm = NormalizeProcName(name);
    if (string.IsNullOrEmpty(norm)) return false;
    string low = norm.ToLowerInvariant().Replace(" ", "");
    for (int i = 0; i < BLOCKED_APP_TOKENS.Length; i++) {
      if (low.Contains(BLOCKED_APP_TOKENS[i])) return true;
    }
    return false;
  }
  private static void AssertProcAllowed(string pname) {
    if (IsSecurityProc(pname)) throw new InvalidOperationException("SECURITY_PROMPT:" + pname);
    if (IsBlockedAppName(pname)) throw new InvalidOperationException("APP_BLOCKED:" + pname);
  }
  private static bool IsPolicyException(InvalidOperationException ex) {
    return ex != null && ex.Message != null && (ex.Message.StartsWith("SECURITY_PROMPT:") || ex.Message.StartsWith("APP_BLOCKED:"));
  }
  private static void PolicyDetails(InvalidOperationException ex, out string code, out string msg) {
    if (ex.Message.StartsWith("SECURITY_PROMPT:")) {
      code = "security_prompt_blocked";
      msg = "Blocked security prompt: " + ex.Message.Substring(16);
    } else {
      code = "app_blocked";
      msg = "Blocked sensitive credential manager: " + ex.Message.Substring(12);
    }
  }
  private static uint ForegroundPid(out IntPtr fg) {
    fg = GetForegroundWindow();
    uint pid = 0;
    if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out pid);
    return pid;
  }
  private static string ProcName(int pid) {
    try { using (Process p = Process.GetProcessById(pid)) return p.ProcessName ?? ""; }
    catch { return ""; }
  }
  private static void AssertNotSecurityForeground() {
    IntPtr fg;
    uint pid = ForegroundPid(out fg);
    if (pid == 0) return;
    string pname = ProcName((int)pid);
    if (IsSecurityProc(pname)) throw new InvalidOperationException("SECURITY_PROMPT:" + pname);
  }
  private static string TitleOf(IntPtr hWnd) {
    int len = GetWindowTextLength(hWnd);
    if (len <= 0) return "";
    StringBuilder sb = new StringBuilder(len + 1);
    GetWindowText(hWnd, sb, sb.Capacity);
    return sb.ToString();
  }
  private static RECT BoundsOf(IntPtr hWnd) {
    RECT r;
    if (DwmGetWindowAttribute(hWnd, 9, out r, Marshal.SizeOf(typeof(RECT))) == 0 && r.Right > r.Left && r.Bottom > r.Top) return r;
    GetWindowRect(hWnd, out r);
    return r;
  }
  private static bool IsWindowCloaked(IntPtr hWnd) {
    int cloaked = 0;
    return DwmGetWindowAttribute(hWnd, 14, out cloaked, Marshal.SizeOf(typeof(int))) == 0 && cloaked != 0;
  }
  private static List<IntPtr> VisibleWindows() {
    List<IntPtr> list = new List<IntPtr>();
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (!IsWindowVisible(hWnd) || IsWindowCloaked(hWnd)) return true;
      RECT r = BoundsOf(hWnd);
      if (r.Right - r.Left > 1 && r.Bottom - r.Top > 1) list.Add(hWnd);
      return true;
    }, IntPtr.Zero);
    return list;
  }
  private static Hashtable WindowInfo(IntPtr hWnd, int idx, int pid, IntPtr fg) {
    RECT r = BoundsOf(hWnd);
    return Map(
      "id", "0x" + hWnd.ToInt64().ToString("x"), "index", idx, "title", TitleOf(hWnd), "appPid", pid,
      "bounds", Map("x", r.Left, "y", r.Top, "width", Math.Max(0, r.Right - r.Left), "height", Math.Max(0, r.Bottom - r.Top)),
      "minimized", IsIconic(hWnd), "focused", hWnd == fg
    );
  }

  private static List<IntPtr> FindWindows(string selector, out int matchedPid, out string matchedName) {
    matchedPid = 0;
    matchedName = "";
    string needle = (selector ?? "").Trim().ToLowerInvariant();
    if (needle.Length == 0) return new List<IntPtr>();
    AssertProcAllowed(needle);
    string needleProc = NormalizeProcName(needle);
    int numPid;
    bool isPid = int.TryParse(needle, out numPid);
    if (!isPid && needleProc.Length == 0) return new List<IntPtr>();
    List<IntPtr> all = VisibleWindows();
    int bestTier = 99;
    foreach (IntPtr hWnd in all) {
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      string pname = ProcName((int)pid);
      string pLow = NormalizeProcName(pname).ToLowerInvariant();
      string tLow = TitleOf(hWnd).ToLowerInvariant();
      int tier = 99;
      if (isPid && (int)pid == numPid) tier = 1;
      else if (needleProc.Length > 0 && pLow == needleProc) tier = 2;
      else if (needleProc.Length > 0 && pLow.Length > 0 && pLow.Contains(needleProc)) tier = 3;
      else if (tLow.Length > 0 && tLow.Contains(needle)) tier = 4;
      if (tier < bestTier) {
        bestTier = tier;
        matchedPid = (int)pid;
        matchedName = pname;
      }
    }
    List<IntPtr> hits = new List<IntPtr>();
    if (matchedPid == 0) return hits;
    AssertProcAllowed(matchedName);
    foreach (IntPtr hWnd in all) {
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      if ((int)pid == matchedPid) hits.Add(hWnd);
    }
    return hits;
  }

  private static IntPtr ResolveTarget(Hashtable p, out int pid, out string appName, out int selIdx, out Hashtable err) {
    err = null;
    selIdx = 0;
    string app = Str(p, "app", "");
    List<IntPtr> wins = FindWindows(app, out pid, out appName);
    if (wins.Count == 0) {
      err = Fail("app_not_found", "Application not found: " + app, null);
      return IntPtr.Zero;
    }
    string winId = Str(p, "windowId", null);
    int winIdx = Int(p, "windowIndex", -1);
    if (!string.IsNullOrEmpty(winId)) {
      for (int i = 0; i < wins.Count; i++) {
        if (string.Equals("0x" + wins[i].ToInt64().ToString("x"), winId, StringComparison.OrdinalIgnoreCase)
          || wins[i].ToInt64().ToString() == winId) {
          selIdx = i;
          return wins[i];
        }
      }
      err = Fail("window_not_found", "Window not found for " + appName, null);
      return IntPtr.Zero;
    }
    if (winIdx >= 0) {
      if (winIdx >= wins.Count) {
        err = Fail("window_not_found", "Window index out of range for " + appName, null);
        return IntPtr.Zero;
      }
      selIdx = winIdx;
      return wins[winIdx];
    }
    return wins[0];
  }

  private static CacheRequest MakeCacheRequest() {
    CacheRequest cr = new CacheRequest();
    cr.TreeScope = TreeScope.Element | TreeScope.Children;
    cr.AutomationElementMode = AutomationElementMode.Full;
    cr.Add(AutomationElement.NameProperty);
    cr.Add(AutomationElement.ControlTypeProperty);
    cr.Add(AutomationElement.IsEnabledProperty);
    cr.Add(AutomationElement.IsPasswordProperty);
    cr.Add(AutomationElement.BoundingRectangleProperty);
    cr.Add(ValuePattern.Pattern);
    cr.Add(ValuePattern.ValueProperty);
    return cr;
  }

  private static string Clean(string raw) {
    if (string.IsNullOrEmpty(raw)) return "";
    string s = raw.Replace("\r", " ").Replace("\n", " ").Replace("\t", " ").Trim();
    return s.Length > 160 ? s.Substring(0, 160) : s;
  }

  private static void Walk(AutomationElement el, int depth, int maxEl, CacheRequest cr, Stopwatch sw, List<AutomationElement> list, List<string> lines, List<SomBox> somBoxes, ref bool truncated) {
    if (el == null || depth > MAX_DEPTH) return;
    if (list.Count >= maxEl || sw.ElapsedMilliseconds >= WALK_DEADLINE_MS) { truncated = true; return; }
    int idx = list.Count;
    list.Add(el);
    string role = "Element", name = "", val = "";
    bool enabled = true;
    Rect rect = Rect.Empty;
    try {
      ControlType ct = el.Cached.ControlType;
      if (ct != null && !string.IsNullOrEmpty(ct.ProgrammaticName)) role = ct.ProgrammaticName.Replace("ControlType.", "");
      name = Clean(el.Cached.Name);
      enabled = el.Cached.IsEnabled;
      rect = el.Cached.BoundingRectangle;
      if (el.Cached.IsPassword) val = "[REDACTED]";
      else {
        object vpObj;
        if (el.TryGetCachedPattern(ValuePattern.Pattern, out vpObj) && vpObj is ValuePattern) {
          val = Clean(((ValuePattern)vpObj).Cached.Value);
        }
      }
    } catch { }
    StringBuilder sb = new StringBuilder();
    for (int d = 0; d < depth; d++) sb.Append('\t');
    sb.Append(idx).Append(' ').Append(role);
    if (name.Length > 0) sb.Append(" \"").Append(name.Replace("\"", "'")).Append('"');
    if (val.Length > 0) sb.Append(" val=\"").Append(val.Replace("\"", "'")).Append('"');
    if (!enabled) sb.Append(" [disabled]");
    if (!rect.IsEmpty && !double.IsInfinity(rect.X) && !double.IsInfinity(rect.Width) && rect.Width > 0 && rect.Height > 0) {
      sb.Append(string.Format(" @({0},{1} {2}x{3})", (int)Math.Round(rect.X), (int)Math.Round(rect.Y), (int)Math.Round(rect.Width), (int)Math.Round(rect.Height)));
      if (somBoxes != null && somBoxes.Count < 80 && depth > 0 && SOM_INTERACTIVE_ROLES.Contains(role)) {
        somBoxes.Add(new SomBox { Index = idx, Bounds = rect });
      }
    }
    lines.Add(sb.ToString());
    if (sw.ElapsedMilliseconds >= WALK_DEADLINE_MS) { truncated = true; return; }
    AutomationElementCollection kids = null;
    try { kids = el.CachedChildren; } catch { kids = null; }
    if (kids == null) {
      try { using (cr.Activate()) { kids = el.GetUpdatedCache(cr).CachedChildren; } } catch { kids = null; }
    }
    if (kids == null || kids.Count == 0) return;
    for (int i = 0; i < kids.Count; i++) {
      if (list.Count >= maxEl || sw.ElapsedMilliseconds >= WALK_DEADLINE_MS) { truncated = true; break; }
      Walk(kids[i], depth + 1, maxEl, cr, sw, list, lines, somBoxes, ref truncated);
    }
  }

  public static bool IsLikelyBlank(Bitmap bmp) {
    if (bmp == null || bmp.Width <= 0 || bmp.Height <= 0) return true;
    int w = bmp.Width, h = bmp.Height;
    int[,] pts = new int[,] {
      { w / 2, h / 2 },
      { w / 4, h / 4 },
      { (3 * w) / 4, h / 4 },
      { w / 4, (3 * h) / 4 },
      { (3 * w) / 4, (3 * h) / 4 }
    };
    for (int i = 0; i < 5; i++) {
      int px = Math.Max(0, Math.Min(w - 1, pts[i, 0]));
      int py = Math.Max(0, Math.Min(h - 1, pts[i, 1]));
      Color c = bmp.GetPixel(px, py);
      if (c.A != 0 && (c.R != 0 || c.G != 0 || c.B != 0)) return false;
    }
    return true;
  }

  private static Hashtable CaptureShot(IntPtr hWnd, int maxEdge, string format, List<SomBox> somBoxes, bool failOnShotPolicy) {
    string fmt = string.Equals(format, "jpeg", StringComparison.OrdinalIgnoreCase) ? "jpeg" : "png";
    if (IsIconic(hWnd)) return Map("path", "", "format", fmt, "error", "Window is minimized.");
    RECT r;
    GetWindowRect(hWnd, out r);
    int w = Math.Max(1, r.Right - r.Left), h = Math.Max(1, r.Bottom - r.Top);
    try {
      using (Bitmap raw = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
        using (Graphics g = Graphics.FromImage(raw)) {
          bool printed = false;
          IntPtr dst = g.GetHdc();
          try { printed = PrintWindow(hWnd, dst, 2); }
          finally { g.ReleaseHdc(dst); }
          bool usedBitBlt = false;
          if (!printed || IsLikelyBlank(raw)) {
            AssertNoBlockedWindowOverlapsRect(r, hWnd);
            usedBitBlt = true;
            IntPtr dst2 = g.GetHdc();
            try {
              IntPtr src = GetWindowDC(hWnd);
              if (src != IntPtr.Zero) {
                try { BitBlt(dst2, 0, 0, w, h, src, 0, 0, 0x00CC0020); }
                finally { ReleaseDC(hWnd, src); }
              }
            } finally {
              g.ReleaseHdc(dst2);
            }
          }
          if (usedBitBlt) AssertNoBlockedWindowOverlapsRect(r, hWnd);
        }
        string outPath = Path.Combine(Path.GetTempPath(), "computer-driver-" + Guid.NewGuid().ToString("N") + (fmt == "jpeg" ? ".jpg" : ".png"));
        int tw, th; double effScale;
        SaveScaledBitmap(raw, w, h, maxEdge, 1.0, fmt, outPath, somBoxes, r.Left, r.Top, out tw, out th, out effScale);
        bool annotated = somBoxes != null && somBoxes.Count > 0;
        return Map("path", outPath, "format", fmt, "width", tw, "height", th, "annotated", somBoxes != null ? (object)annotated : null);
      }
    } catch (InvalidOperationException ex) {
      if (IsPolicyException(ex)) {
        if (failOnShotPolicy) throw;
        string code, msg;
        PolicyDetails(ex, out code, out msg);
        return Map("path", "", "format", fmt, "code", code, "error", msg);
      }
      return Map("path", "", "format", fmt, "error", ex.Message);
    } catch (Exception ex) {
      return Map("path", "", "format", fmt, "error", ex.Message);
    }
  }

  private static void CacheElements(string key, List<AutomationElement> list) {
    _elements[key] = list;
    _elementOrder.Remove(key);
    _elementOrder.Add(key);
    while (_elements.Count > MAX_CACHED_WINDOWS && _elementOrder.Count > 0) {
      string oldest = _elementOrder[0];
      _elementOrder.RemoveAt(0);
      _elements.Remove(oldest);
    }
  }

  private static Hashtable Snapshot(IntPtr hWnd, int winIdx, int pid, string appName, int maxEl, bool noShot, int maxEdge, string fmt, bool annotate, bool failOnShotPolicy) {
    List<AutomationElement> list = new List<AutomationElement>();
    List<string> lines = new List<string>();
    List<SomBox> somBoxes = (!noShot && annotate) ? new List<SomBox>() : null;
    bool truncated = false;
    Stopwatch sw = Stopwatch.StartNew();
    CacheRequest cr = MakeCacheRequest();
    using (cr.Activate()) {
      AutomationElement root = AutomationElement.FromHandle(hWnd);
      if (root != null) Walk(root.GetUpdatedCache(cr), 0, maxEl > 0 ? maxEl : DEFAULT_MAX_ELEMENTS, cr, sw, list, lines, somBoxes, ref truncated);
    }
    CacheElements(pid + ":0x" + hWnd.ToInt64().ToString("x"), list);
    IntPtr fg;
    uint fgPid = ForegroundPid(out fg);
    string snapId = "win-" + Interlocked.Increment(ref _snapshotSeq);
    Hashtable shot = noShot ? null : CaptureShot(hWnd, maxEdge, fmt, somBoxes, failOnShotPolicy);
    if (shot != null && shot["error"] == null) shot["captureId"] = snapId;
    return Map(
      "id", snapId,
      "app", Map("id", appName.ToLowerInvariant() + ":" + pid, "name", appName, "pid", pid, "active", (int)fgPid == pid),
      "window", WindowInfo(hWnd, winIdx, pid, fg),
      "treeText", string.Join("\n", lines.ToArray()),
      "elementCount", list.Count,
      "truncated", truncated ? (object)true : null,
      "screenshot", shot
    );
  }

  private static bool EnsureForeground(IntPtr hWnd, bool restore) {
    IntPtr fg = GetForegroundWindow();
    if (fg == hWnd) return true;
    if (!restore) return false;
    uint curTid = GetCurrentThreadId();
    uint fgPid;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    bool attached = false;
    try {
      if (fgTid != 0 && fgTid != curTid) attached = AttachThreadInput(curTid, fgTid, true);
      if (IsIconic(hWnd)) ShowWindow(hWnd, 9);
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    } finally {
      if (attached) AttachThreadInput(curTid, fgTid, false);
    }
    Thread.Sleep(60);
    return GetForegroundWindow() == hWnd;
  }

  private static bool SendClick(int x, int y, string btn, int clicks) {
    POINT saved;
    bool hasSaved = GetCursorPos(out saved);
    try {
      uint down = 0x0002, up = 0x0004;
      if (string.Equals(btn, "right", StringComparison.OrdinalIgnoreCase)) { down = 0x0008; up = 0x0010; }
      else if (string.Equals(btn, "middle", StringComparison.OrdinalIgnoreCase)) { down = 0x0020; up = 0x0040; }
      List<INPUT> seq = new List<INPUT> { MakeAbsMove(x, y) };
      for (int i = 0; i < Math.Max(1, clicks); i++) {
        INPUT d = new INPUT(); d.type = 0; d.u.mi.dwFlags = down; seq.Add(d);
        INPUT u = new INPUT(); u.type = 0; u.u.mi.dwFlags = up; seq.Add(u);
      }
      return SendInput((uint)seq.Count, seq.ToArray(), Marshal.SizeOf(typeof(INPUT))) > 0;
    } finally {
      if (hasSaved) { Thread.Sleep(25); SetCursorPos(saved.X, saved.Y); }
    }
  }

  private static bool SendWheel(int x, int y, string dir, int amount) {
    POINT saved;
    bool hasSaved = GetCursorPos(out saved);
    try {
      SetCursorPos(x, y);
      int delta = Math.Max(1, amount) * 120;
      INPUT inp = new INPUT();
      inp.type = 0;
      inp.u.mi.dwFlags = (dir == "left" || dir == "right") ? 0x01000u : 0x0800u;
      inp.u.mi.mouseData = unchecked((uint)((dir == "down" || dir == "left") ? -delta : delta));
      return SendInput(1, new INPUT[] { inp }, Marshal.SizeOf(typeof(INPUT))) > 0;
    } finally {
      if (hasSaved) { Thread.Sleep(25); SetCursorPos(saved.X, saved.Y); }
    }
  }

  private static bool SendText(string text) {
    List<INPUT> seq = new List<INPUT>();
    for (int i = 0; i < text.Length; i++) {
      char ch = text[i];
      if (ch == '\r' && i + 1 < text.Length && text[i + 1] == '\n') i++;
      if (ch == '\r' || ch == '\n') {
        INPUT rd = new INPUT(); rd.type = 1; rd.u.ki.wVk = 0x0D; seq.Add(rd);
        INPUT ru = new INPUT(); ru.type = 1; ru.u.ki.wVk = 0x0D; ru.u.ki.dwFlags = 0x0002; seq.Add(ru);
      } else {
        INPUT d = new INPUT(); d.type = 1; d.u.ki.wScan = ch; d.u.ki.dwFlags = 0x0004; seq.Add(d);
        INPUT u = new INPUT(); u.type = 1; u.u.ki.wScan = ch; u.u.ki.dwFlags = 0x0006; seq.Add(u);
      }
    }
    return seq.Count == 0 || SendInput((uint)seq.Count, seq.ToArray(), Marshal.SizeOf(typeof(INPUT))) > 0;
  }

  private static bool IsExtendedVk(ushort vk) {
    return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C;
  }

  public static bool TryRectCenter(Rect br, out int cx, out int cy) {
    cx = 0; cy = 0;
    if (br.IsEmpty || double.IsNaN(br.X) || double.IsNaN(br.Y) || double.IsNaN(br.Width) || double.IsNaN(br.Height)
      || double.IsInfinity(br.X) || double.IsInfinity(br.Y) || double.IsInfinity(br.Width) || double.IsInfinity(br.Height)
      || br.Width <= 0 || br.Height <= 0) {
      return false;
    }
    cx = (int)Math.Round(br.X + br.Width / 2.0);
    cy = (int)Math.Round(br.Y + br.Height / 2.0);
    return true;
  }

  public static List<string> SplitCombo(string combo) {
    string s = (combo ?? "").Trim();
    if (s.Length == 0) return null;
    if (s == "+") return new List<string> { "+" };
    bool trailingPlus = s.EndsWith("++");
    string head = trailingPlus ? s.Substring(0, s.Length - 2) : s;
    if (trailingPlus && (head.Length == 0 || head.EndsWith("+"))) return null;
    List<string> parts = new List<string>();
    if (head.Length > 0) {
      string[] raw = head.Split('+');
      for (int i = 0; i < raw.Length; i++) {
        string tok = raw[i].Trim();
        if (tok.Length == 0) return null;
        parts.Add(tok);
      }
    }
    if (trailingPlus) parts.Add("+");
    return parts.Count > 0 ? parts : null;
  }

  private static int SendKeys(string combo) {
    List<string> parts = SplitCombo(combo);
    if (parts == null) return -1;
    List<ushort> vks = new List<ushort>();
    bool needShiftForPlus = false;
    for (int i = 0; i < parts.Count; i++) {
      string t = parts[i];
      ushort vk = 0;
      int fn;
      if (t == "+") { vk = 0xBB; needShiftForPlus = true; }
      else if (!VK_MAP.TryGetValue(t, out vk)) {
        if (t.Length == 1) {
          char c = char.ToUpperInvariant(t[0]);
          if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) vk = (ushort)c;
        } else if (t.Length > 1 && (t[0] == 'f' || t[0] == 'F') && int.TryParse(t.Substring(1), out fn) && fn >= 1 && fn <= 24) {
          vk = (ushort)(0x6F + fn);
        }
      }
      if (vk == 0) return -1;
      vks.Add(vk);
    }
    if (needShiftForPlus && !vks.Contains(0x10)) vks.Insert(0, 0x10);
    List<INPUT> seq = new List<INPUT>();
    for (int i = 0; i < vks.Count; i++) {
      INPUT d = new INPUT(); d.type = 1; d.u.ki.wVk = vks[i];
      if (IsExtendedVk(vks[i])) d.u.ki.dwFlags = 0x0001;
      seq.Add(d);
    }
    for (int i = vks.Count - 1; i >= 0; i--) {
      INPUT u = new INPUT(); u.type = 1; u.u.ki.wVk = vks[i];
      u.u.ki.dwFlags = IsExtendedVk(vks[i]) ? 0x0003u : 0x0002u;
      seq.Add(u);
    }
    return SendInput((uint)seq.Count, seq.ToArray(), Marshal.SizeOf(typeof(INPUT))) > 0 ? 1 : 0;
  }

  private static AutomationElement RequireElement(IntPtr hWnd, int winIdx, int pid, string appName, int idx, bool reqEnabled, out Hashtable err) {
    err = null;
    string key = pid + ":0x" + hWnd.ToInt64().ToString("x");
    List<AutomationElement> list;
    if (!_elements.TryGetValue(key, out list) || idx >= list.Count) {
      Snapshot(hWnd, winIdx, pid, appName, Math.Max(DEFAULT_MAX_ELEMENTS, idx + 1), true, DEFAULT_MAX_EDGE, "png", false, false);
      _elements.TryGetValue(key, out list);
    }
    if (list == null || idx < 0 || idx >= list.Count) { err = Fail("element_not_found", "Element " + idx + " not found.", null); return null; }
    if (reqEnabled && !list[idx].Current.IsEnabled) { err = Fail("element_not_enabled", "Element " + idx + " is disabled.", null); return null; }
    return list[idx];
  }

  private static string ApplyValuePattern(AutomationElement el, ValuePattern vp, string desired, out string effect, out string evidence) {
    vp.SetValue(desired);
    if (el.Current.IsPassword) {
      effect = "unverifiable";
      evidence = "ValuePattern:[REDACTED]";
      return "unproven";
    }
    string rb = vp.Current.Value ?? "";
    string committed = rb == desired ? "committed" : "not_committed";
    effect = committed == "committed" ? "confirmed" : "suspected_noop";
    evidence = "ValuePattern:readback=" + (rb == desired);
    return committed;
  }

  private static Hashtable ExecuteAction(string kind, Hashtable p) {
    AssertNotSecurityForeground();
    int pid, selIdx;
    string appName;
    Hashtable err;
    IntPtr hWnd = ResolveTarget(p, out pid, out appName, out selIdx, out err);
    if (err != null) return err;

    bool restore = Bool(p, "restoreWindow", false), noShot = Bool(p, "noScreenshot", false) || Bool(p, "textOnly", false);
    int elIdx = Int(p, "elementIndex", -1);
    IntPtr fgBefore = GetForegroundWindow();
    string effect = "confirmed", route = "accessibility", evidence = "", committed = null, delivery = "background";
    object pat;

    if (kind == "windowAction") {
      return ExecuteWindowAction(hWnd, selIdx, pid, appName, fgBefore, noShot, p);
    } else if (kind == "hover") {
      int hx, hy;
      if (!ResolvePoint(hWnd, selIdx, pid, appName, p, "elementIndex", "x", "y", "hover", out hx, out hy, out err)) return err;
      int waitMs = Math.Max(0, Math.Min(3000, Int(p, "waitMs", 100)));
      return RunPointerOp(hWnd, selIdx, pid, appName, fgBefore, restore, noShot, kind, "SendInput:hover:" + hx + "," + hy, false, new int[] { hx, hy }, () => {
        if (!SendMove(hx, hy)) return false;
        if (waitMs > 0) Thread.Sleep(waitMs);
        return true;
      });
    } else if (kind == "drag") {
      int fx, fy, tx, ty;
      if (!ResolvePoint(hWnd, selIdx, pid, appName, p, "fromElementIndex", "fromX", "fromY", "drag start", out fx, out fy, out err)) return err;
      if (!ResolvePoint(hWnd, selIdx, pid, appName, p, "toElementIndex", "toX", "toY", "drag end", out tx, out ty, out err)) return err;
      string btn = Str(p, "button", "left");
      int steps = Math.Max(2, Math.Min(30, Int(p, "steps", 10))), dur = Math.Max(50, Math.Min(3000, Int(p, "durationMs", 250)));
      return RunPointerOp(hWnd, selIdx, pid, appName, fgBefore, restore, noShot, kind, "SendInput:drag:" + btn, true, new int[] { fx, fy, tx, ty }, () => SendDrag(fx, fy, tx, ty, btn, steps, dur));
    } else if (kind == "click" && elIdx >= 0) {
      AutomationElement el = RequireElement(hWnd, selIdx, pid, appName, elIdx, true, out err);
      if (err != null) return err;
      string btn = Str(p, "button", "left");
      int clicks = Int(p, "clicks", 1);
      bool semanticOk = string.Equals(btn, "left", StringComparison.OrdinalIgnoreCase) && clicks == 1;
      if (semanticOk && el.TryGetCurrentPattern(InvokePattern.Pattern, out pat)) {
        ((InvokePattern)pat).Invoke(); evidence = "InvokePattern.Invoke";
      } else if (semanticOk && el.TryGetCurrentPattern(TogglePattern.Pattern, out pat)) {
        TogglePattern tp = (TogglePattern)pat; ToggleState before = tp.Current.ToggleState; tp.Toggle();
        effect = before != tp.Current.ToggleState ? "confirmed" : "suspected_noop";
        evidence = "TogglePattern:" + before + "->" + tp.Current.ToggleState;
      } else if (semanticOk && el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat)) {
        SelectionItemPattern sp = (SelectionItemPattern)pat; sp.Select();
        evidence = "SelectionItemPattern.Select:" + sp.Current.IsSelected;
      } else if (semanticOk && el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat)) {
        ExpandCollapsePattern ep = (ExpandCollapsePattern)pat;
        if (ep.Current.ExpandCollapseState == ExpandCollapseState.Collapsed) ep.Expand(); else ep.Collapse();
        evidence = "ExpandCollapsePattern:" + ep.Current.ExpandCollapseState;
      } else {
        if (!EnsureForeground(hWnd, restore)) return Fail("background_unavailable", "Element action requires foreground synthetic click.", "Pass \"restoreWindow\": true for foreground click.");
        int ex, ey;
        if (!TryRectCenter(el.Current.BoundingRectangle, out ex, out ey)) return Fail("element_not_clickable", "Element " + elIdx + " has no valid on-screen bounding rectangle.", null);
        if (!AssertPointerTargetAllowed(hWnd, pid, ex, ey, "Click coordinate", out err)) return err;
        if (!SendClick(ex, ey, btn, clicks)) return UipiFail();
        route = "synthetic_events"; delivery = "foreground"; effect = "unverifiable"; evidence = "SendInput:element_center:" + btn;
      }
      if (route == "accessibility") delivery = DeliveryAfter(fgBefore, hWnd);
    } else if (kind == "setValue") {
      AutomationElement el = RequireElement(hWnd, selIdx, pid, appName, elIdx, true, out err);
      if (err != null) return err;
      string desired = Str(p, "value", "");
      if (el.TryGetCurrentPattern(ValuePattern.Pattern, out pat)) {
        ValuePattern vp = (ValuePattern)pat;
        if (vp.Current.IsReadOnly) return Fail("value_not_settable", "Element value is read-only.", null);
        committed = ApplyValuePattern(el, vp, desired, out effect, out evidence);
      } else if (el.TryGetCurrentPattern(RangeValuePattern.Pattern, out pat)) {
        double num; if (!double.TryParse(desired, out num)) return Fail("invalid_argument", "Range requires numeric value.", null);
        RangeValuePattern rp = (RangeValuePattern)pat; rp.SetValue(num);
        committed = Math.Abs(rp.Current.Value - num) < 0.001 ? "committed" : "not_committed";
        effect = committed == "committed" ? "confirmed" : "suspected_noop";
        evidence = "RangeValuePattern:" + rp.Current.Value;
      } else return Fail("value_not_settable", "Element does not support ValuePattern or RangeValuePattern.", null);
      delivery = DeliveryAfter(fgBefore, hWnd);
    } else if (kind == "typeText" && elIdx >= 0) {
      AutomationElement el = RequireElement(hWnd, selIdx, pid, appName, elIdx, true, out err);
      if (err != null) return err;
      string text = Str(p, "text", "");
      bool isPwd = el.Current.IsPassword;
      if (!isPwd && el.TryGetCurrentPattern(ValuePattern.Pattern, out pat)) {
        ValuePattern vp = (ValuePattern)pat;
        if (vp.Current.IsReadOnly) return Fail("value_not_settable", "Element value is read-only.", null);
        committed = ApplyValuePattern(el, vp, (vp.Current.Value ?? "") + text, out effect, out evidence);
        delivery = DeliveryAfter(fgBefore, hWnd);
      } else {
        if (!EnsureForeground(hWnd, restore)) return Fail("background_unavailable", isPwd ? "Password field requires foreground typing to avoid overwriting existing secret." : "Element lacks ValuePattern for background typing.", "Pass \"restoreWindow\": true to focus and type.");
        el.SetFocus();
        if (!SendText(text)) return UipiFail();
        route = "synthetic_events"; delivery = "foreground"; committed = "unproven"; effect = "unverifiable"; evidence = "SendInput:unicode";
      }
    } else if (kind == "scroll" && elIdx >= 0) {
      AutomationElement el = RequireElement(hWnd, selIdx, pid, appName, elIdx, false, out err);
      if (err != null) return err;
      string dir = Str(p, "direction", "down");
      if (el.TryGetCurrentPattern(ScrollPattern.Pattern, out pat)) {
        ScrollAmount ha = dir == "left" ? ScrollAmount.SmallDecrement : (dir == "right" ? ScrollAmount.SmallIncrement : ScrollAmount.NoAmount);
        ScrollAmount va = dir == "up" ? ScrollAmount.SmallDecrement : (dir == "down" ? ScrollAmount.SmallIncrement : ScrollAmount.NoAmount);
        ((ScrollPattern)pat).Scroll(ha, va);
        evidence = "ScrollPattern:" + dir; delivery = DeliveryAfter(fgBefore, hWnd);
      } else {
        if (!EnsureForeground(hWnd, restore)) return Fail("window_not_focused", "Window is not focused for synthetic scroll.", "Pass \"restoreWindow\": true.");
        int ex, ey;
        if (!TryRectCenter(el.Current.BoundingRectangle, out ex, out ey)) return Fail("element_not_clickable", "Element " + elIdx + " has no valid on-screen bounding rectangle.", null);
        if (!AssertPointerTargetAllowed(hWnd, pid, ex, ey, "Scroll coordinate", out err)) return err;
        if (!SendWheel(ex, ey, dir, Int(p, "amount", 3))) return UipiFail();
        route = "synthetic_events"; delivery = "foreground"; effect = "unverifiable"; evidence = "SendInput:wheel:" + dir;
      }
    } else {
      if (!EnsureForeground(hWnd, restore)) return Fail("window_not_focused", "Target window is not focused for synthetic input.", "Pass \"restoreWindow\": true to restore and focus.");
      route = "synthetic_events"; delivery = "foreground"; effect = "unverifiable";
      RECT wr = BoundsOf(hWnd);
      int cx = Int(p, "x", wr.Left + (wr.Right - wr.Left) / 2), cy = Int(p, "y", wr.Top + (wr.Bottom - wr.Top) / 2);
      if (kind == "click") {
        string btn = Str(p, "button", "left");
        if (!AssertPointerTargetAllowed(hWnd, pid, cx, cy, "Click coordinate", out err)) return err;
        if (!SendClick(cx, cy, btn, Int(p, "clicks", 1))) return UipiFail();
        evidence = "SendInput:click:" + btn;
      } else if (kind == "typeText") {
        if (!SendText(Str(p, "text", ""))) return UipiFail();
        committed = "unproven"; evidence = "SendInput:unicode";
      } else if (kind == "pressKey" || kind == "hotkey") {
        string key = Str(p, "key", "");
        int kr = SendKeys(key);
        if (kr < 0) return Fail("invalid_argument", "Unsupported Windows key token: " + key, null);
        if (kr == 0) return UipiFail();
        evidence = "SendInput:key:" + key;
      } else if (kind == "scroll") {
        string dir = Str(p, "direction", "down");
        if (!AssertPointerTargetAllowed(hWnd, pid, cx, cy, "Scroll coordinate", out err)) return err;
        if (!SendWheel(cx, cy, dir, Int(p, "amount", 3))) return UipiFail();
        evidence = "SendInput:wheel:" + dir;
      } else return Fail("action_not_supported", "Unsupported action: " + kind, null);
    }

    Hashtable snap = Snapshot(hWnd, selIdx, pid, appName, DEFAULT_MAX_ELEMENTS, noShot, DEFAULT_MAX_EDGE, "png", false, false);
    return Ok(Map(
      "action", kind, "effect", effect, "delivery", delivery, "route", route,
      "evidence", evidence, "committed", committed, "verified", effect == "confirmed", "snapshot", snap
    ));
  }

  public static Hashtable Dispatch(string op, string kind, Hashtable p) {
    try {
      switch (op) {
        case "permissions": {
          bool uiaOk = true; string hint = null;
          try { if (AutomationElement.RootElement == null) { uiaOk = false; hint = "UIA RootElement unavailable."; } }
          catch (Exception ex) { uiaOk = false; hint = ex.Message; }
          return Ok(new Hashtable[] {
            Map("id", "accessibility", "granted", uiaOk, "status", uiaOk ? "granted" : "denied", "hint", hint),
            Map("id", "screenshots", "granted", true, "status", "granted")
          });
        }
        case "listApps": {
          IntPtr fg; uint fgPid = ForegroundPid(out fg);
          Dictionary<int, Hashtable> apps = new Dictionary<int, Hashtable>();
          foreach (IntPtr hWnd in VisibleWindows()) {
            uint pid; GetWindowThreadProcessId(hWnd, out pid);
            int ipid = (int)pid;
            if (ipid <= 0 || apps.ContainsKey(ipid)) continue;
            string name = ProcName(ipid);
            if (!string.IsNullOrEmpty(name)) {
              apps[ipid] = Map("id", name.ToLowerInvariant() + ":" + ipid, "name", name, "pid", ipid, "active", pid == fgPid);
            }
          }
          return Ok(new List<Hashtable>(apps.Values).ToArray());
        }
        case "launchApp":
          return LaunchAppSafely(p);
        case "listWindows": {
          int pid; string name;
          List<IntPtr> wins = FindWindows(Str(p, "app", ""), out pid, out name);
          if (wins.Count == 0) return Fail("app_not_found", "Application not found: " + Str(p, "app", ""), null);
          IntPtr fg = GetForegroundWindow();
          Hashtable[] arr = new Hashtable[wins.Count];
          for (int i = 0; i < wins.Count; i++) arr[i] = WindowInfo(wins[i], i, pid, fg);
          return Ok(arr);
        }
        case "getAppState": {
          AssertNotSecurityForeground();
          int pid, selIdx; string name; Hashtable err;
          IntPtr hWnd = ResolveTarget(p, out pid, out name, out selIdx, out err);
          if (err != null) return err;
          bool noShot = Bool(p, "noScreenshot", false) || Bool(p, "textOnly", false);
          bool annotate = Bool(p, "annotate", false);
          return Ok(Snapshot(hWnd, selIdx, pid, name, Int(p, "maxElements", DEFAULT_MAX_ELEMENTS), noShot, Int(p, "screenshotMaxEdge", DEFAULT_MAX_EDGE), Str(p, "screenshotFormat", "png"), annotate, true));
        }
        case "readClipboard":
          return ReadClipboard(p);
        case "writeClipboard":
          return WriteClipboard(p);
        case "captureDisplay":
          return CaptureDisplay(p);
        case "action":
          return ExecuteAction(kind, p);
        default:
          return Fail("invalid_argument", "Unknown helper operation: " + op, null);
      }
    } catch (Exception ex) {
      return MapDispatchException(ex);
    }
  }
}
'@

$primitivesSource = Get-Content -LiteralPath (Join-Path $PSScriptRoot "primitives.cs") -Raw -Encoding UTF8
$combinedSource = $csharpSource + "`n" + $primitivesSource
$refAssemblies = @(
  "UIAutomationClient", "UIAutomationTypes", "WindowsBase", "System.Drawing", "System.Core"
)
$loadedFromCache = $false
if (-not [string]::IsNullOrWhiteSpace($CacheDllPath)) {
  try {
    if ($CacheDllPath.StartsWith('\\') -or $CacheDllPath.StartsWith('//')) { throw 'unc' }
    $CacheDllPath = [IO.Path]::GetFullPath($CacheDllPath)
    if ($CacheDllPath.StartsWith('\\')) { throw 'unc' }
    $netExt = "-net$([Environment]::Version.Major).dll"
    $CacheDllPath = if ($CacheDllPath.EndsWith('.dll', [StringComparison]::OrdinalIgnoreCase)) {
      $CacheDllPath.Substring(0, $CacheDllPath.Length - 4) + $netExt
    } else { $CacheDllPath + $netExt }
    $aclExt = 'System.IO.FileSystemAclExtensions, System.IO.FileSystem.AccessControl' -as [type]
    $sidType = [Security.Principal.SecurityIdentifier]
    $allowedSids = @($sidType::new('S-1-5-18'), $sidType::new('S-1-5-32-544'))
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
      if ($null -ne $identity.User) { $allowedSids += $identity.User }
      if ($null -ne $identity.Owner) { $allowedSids += $identity.Owner }
    } finally { $identity.Dispose() }
    $creatorOwnerSid = $sidType::new('S-1-3-0')
    $reparse = [IO.FileAttributes]::ReparsePoint
    $fsr = [Security.AccessControl.FileSystemRights]
    $writeMask = [int]($fsr::WriteData -bor $fsr::AppendData -bor $fsr::WriteAttributes -bor
      $fsr::WriteExtendedAttributes -bor $fsr::Delete -bor $fsr::DeleteSubdirectoriesAndFiles -bor
      $fsr::ChangePermissions -bor $fsr::TakeOwnership) -bor 0x50000000
    $isSafeAcl = {
      param($acl)
      if ($null -eq $acl) { return $false }
      $owner = $acl.GetOwner($sidType)
      if (($null -eq $owner) -or -not ($allowedSids -contains $owner)) { return $false }
      $rules = $acl.GetAccessRules($true, $true, $sidType)
      if ($null -eq $rules -or $rules.Count -eq 0) { return $false }
      foreach ($rule in $rules) {
        if ($rule.AccessControlType -ne 'Allow') { continue }
        $ref = $rule.IdentityReference
        if (($allowedSids -contains $ref) -or ($ref -eq $creatorOwnerSid)) { continue }
        if (([int]$rule.FileSystemRights -band $writeMask) -ne 0) { return $false }
      }
      return $true
    }
    $isSafeDir = {
      param([string]$dirPath)
      if (([IO.File]::GetAttributes($dirPath) -band $reparse) -ne 0) { return $false }
      $dirAcl = if ($null -ne $aclExt) { $aclExt::GetAccessControl([IO.DirectoryInfo]::new($dirPath)) } else {
        [IO.Directory]::GetAccessControl($dirPath)
      }
      return (& $isSafeAcl $dirAcl)
    }
    $tryLoadAssembly = {
      param([string]$filePath)
      if (-not [IO.File]::Exists($filePath)) { return 'missing' }
      try {
        if (([IO.File]::GetAttributes($filePath) -band $reparse) -ne 0) { return 'unsafe' }
        $stream = [IO.FileStream]::new($filePath, 'Open', 'Read', 'Read, Delete')
        try {
          $fileAcl = if ($null -ne $aclExt) { $aclExt::GetAccessControl($stream) } else { $stream.GetAccessControl() }
          if (-not (& $isSafeAcl $fileAcl)) { return 'unsafe' }
          $ms = [IO.MemoryStream]::new()
          try { $stream.CopyTo($ms); [byte[]]$bytes = $ms.ToArray() }
          finally { $ms.Dispose() }
        } finally { $stream.Dispose() }
        if ($null -eq $bytes -or $bytes.Length -eq 0) { return 'invalid' }
        if (('AlookWinComputerHelper' -as [type]) -eq $null) { [void][Reflection.Assembly]::Load($bytes) }
        return $(if (('AlookWinComputerHelper' -as [type]) -ne $null) { 'loaded' } else { 'invalid' })
      } catch {
        return $(if ($_.Exception.GetBaseException() -is [UnauthorizedAccessException]) { 'unsafe' } else { 'invalid' })
      }
    }
    $winDir = [IO.Path]::GetDirectoryName($CacheDllPath)
    $cacheRoot = if ($winDir) { [IO.Path]::GetDirectoryName($winDir) } else { $null }
    $parentDir = if ($cacheRoot) { [IO.Path]::GetDirectoryName($cacheRoot) } else { $null }
    if ($winDir -and $cacheRoot -and $parentDir) {
      $dirsSafe = [IO.Directory]::Exists($parentDir) -and (& $isSafeDir $parentDir)
      $ancestor = [IO.Path]::GetDirectoryName($parentDir)
      while ($dirsSafe -and $ancestor) {
        if (([IO.File]::GetAttributes($ancestor) -band $reparse) -ne 0) { $dirsSafe = $false; break }
        $ancestor = [IO.Path]::GetDirectoryName($ancestor)
      }
      if ($dirsSafe) {
        foreach ($dir in @($cacheRoot, $winDir)) {
          if (-not [IO.Directory]::Exists($dir)) { [void][IO.Directory]::CreateDirectory($dir) }
          if (-not (& $isSafeDir $dir)) { $dirsSafe = $false; break }
        }
      }
      if ($dirsSafe) {
        $canCache = $true; $replaceExisting = $false
        $status = & $tryLoadAssembly $CacheDllPath
        if ($status -eq 'loaded') { $loadedFromCache = $true }
        elseif ($status -eq 'unsafe') { $canCache = $false }
        elseif ($status -eq 'invalid') { $replaceExisting = $true }
        if (-not $loadedFromCache -and $canCache) {
          $tmpSuffix = [Guid]::NewGuid().ToString('N').Substring(0, 8)
          $tmpDll = "$CacheDllPath.$PID.$tmpSuffix.dll"
          try {
            Add-Type -TypeDefinition $combinedSource -ReferencedAssemblies $refAssemblies `
              -OutputAssembly $tmpDll -OutputType Library
            if ((& $tryLoadAssembly $tmpDll) -eq 'loaded') {
              $loadedFromCache = $true; $stalePath = $null
              try {
                if ($replaceExisting -and [IO.File]::Exists($CacheDllPath)) {
                  $stalePath = "$CacheDllPath.stale.$PID.$tmpSuffix"
                  [IO.File]::Move($CacheDllPath, $stalePath)
                }
                [IO.File]::Move($tmpDll, $CacheDllPath)
              } catch {}
              if ($stalePath -and [IO.File]::Exists($stalePath)) { try { [IO.File]::Delete($stalePath) } catch {} }
            }
          } finally {
            if ([IO.File]::Exists($tmpDll)) { try { [IO.File]::Delete($tmpDll) } catch {} }
          }
        }
      }
    }
  } catch {}
}
if (-not $loadedFromCache) {
  Add-Type -TypeDefinition $combinedSource -ReferencedAssemblies $refAssemblies
}

function Convert-ToMap($obj) {
  $ht = @{}
  if ($null -ne $obj) { foreach ($prop in $obj.PSObject.Properties) { $ht[$prop.Name] = $prop.Value } }
  return $ht
}

$utf8 = New-Object System.Text.UTF8Encoding($false)
$writer = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$writer.AutoFlush = $true

if (-not $Serve) {
  $writer.WriteLine('{"ok":true,"result":{"ready":true}}')
  return
}

$reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
while ($true) {
  $line = $reader.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $req = $line | ConvertFrom-Json
    $resp = [AlookWinComputerHelper]::Dispatch([string]$req.op, [string]$req.kind, (Convert-ToMap $req.params))
  } catch {
    $resp = @{ ok = $false; code = "accessibility_error"; error = $_.Exception.Message }
  }
  $writer.WriteLine(($resp | ConvertTo-Json -Depth 12 -Compress))
}

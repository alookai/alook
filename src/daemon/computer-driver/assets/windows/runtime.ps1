param([switch]$Serve)
$ErrorActionPreference = "Stop"
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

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

public static class AlookWinComputerHelper {
  private const int MAX_DEPTH = 32;
  private const int DEFAULT_MAX_ELEMENTS = 400;
  private const int DEFAULT_MAX_EDGE = 1280;
  private const int MAX_CACHED_WINDOWS = 32;
  private static readonly string[] SECURITY_PROCS = new string[] {
    "credentialuibroker", "consent", "consentui", "logonui"
  };
  private static readonly Dictionary<string, ushort> VK_MAP = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase) {
    { "ctrl", 0x11 }, { "control", 0x11 }, { "alt", 0x12 }, { "option", 0x12 }, { "opt", 0x12 },
    { "shift", 0x10 }, { "meta", 0x5B }, { "win", 0x5B }, { "windows", 0x5B }, { "cmd", 0x5B }, { "command", 0x5B }, { "super", 0x5B },
    { "enter", 0x0D }, { "return", 0x0D }, { "tab", 0x09 }, { "esc", 0x1B }, { "escape", 0x1B },
    { "space", 0x20 }, { "spacebar", 0x20 }, { "backspace", 0x08 }, { "bs", 0x08 }, { "del", 0x2E }, { "delete", 0x2E },
    { "up", 0x26 }, { "down", 0x28 }, { "left", 0x25 }, { "right", 0x27 },
    { "home", 0x24 }, { "end", 0x23 }, { "pageup", 0x21 }, { "pagedown", 0x22 }
  };
  private static long _snapshotSeq = 0;
  private static readonly Dictionary<string, List<AutomationElement>> _elements =
    new Dictionary<string, List<AutomationElement>>(StringComparer.OrdinalIgnoreCase);
  private static readonly List<string> _elementOrder = new List<string>();

  static AlookWinComputerHelper() {
    try {
      if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) {
        SetProcessDPIAware();
      }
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
  [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] private static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hWnd, IntPtr hdc);
  [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT pt);
  [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] private static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] private static extern int GetSystemMetrics(int idx);
  [DllImport("gdi32.dll")] private static extern bool BitBlt(IntPtr dst, int x, int y, int w, int h, IntPtr src, int sx, int sy, uint rop);
  [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out RECT rect, int size);

  private static string Str(Hashtable p, string key, string fallback) {
    return (p != null && p[key] != null) ? p[key].ToString() : fallback;
  }
  private static int Int(Hashtable p, string key, int fallback) {
    return (p != null && p[key] != null) ? Convert.ToInt32(p[key]) : fallback;
  }
  private static bool Bool(Hashtable p, string key, bool fallback) {
    return (p != null && p[key] != null) ? Convert.ToBoolean(p[key]) : fallback;
  }
  private static Hashtable Map(params object[] kv) {
    Hashtable h = new Hashtable();
    for (int i = 0; i + 1 < kv.Length; i += 2) {
      if (kv[i + 1] != null) h[kv[i]] = kv[i + 1];
    }
    return h;
  }
  private static Hashtable Ok(object result) {
    return Map("ok", true, "result", result);
  }
  private static Hashtable Fail(string code, string error, string hint) {
    return Map("ok", false, "code", code, "error", error, "hint", string.IsNullOrEmpty(hint) ? null : hint);
  }
  private static string DeliveryAfter(IntPtr fgBefore, IntPtr hWnd) {
    IntPtr fgAfter = GetForegroundWindow();
    return (fgAfter != fgBefore && fgAfter == hWnd) ? "foreground" : "background";
  }
  private static bool IsSecurityProc(string name) {
    if (string.IsNullOrEmpty(name)) return false;
    string low = name.ToLowerInvariant();
    for (int i = 0; i < SECURITY_PROCS.Length; i++) {
      if (low.Contains(SECURITY_PROCS[i])) return true;
    }
    return false;
  }
  private static string ProcName(int pid) {
    try { using (Process p = Process.GetProcessById(pid)) return p.ProcessName ?? ""; }
    catch { return ""; }
  }
  private static void AssertNotSecurityForeground() {
    IntPtr fg = GetForegroundWindow();
    if (fg == IntPtr.Zero) return;
    uint pid;
    GetWindowThreadProcessId(fg, out pid);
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
  private static List<IntPtr> VisibleWindows() {
    List<IntPtr> list = new List<IntPtr>();
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (!IsWindowVisible(hWnd)) return true;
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

  public static Hashtable Permissions() {
    bool uiaOk = true;
    string hint = null;
    try { if (AutomationElement.RootElement == null) { uiaOk = false; hint = "UIA RootElement unavailable."; } }
    catch (Exception ex) { uiaOk = false; hint = ex.Message; }
    return Ok(new Hashtable[] {
      Map("id", "accessibility", "granted", uiaOk, "status", uiaOk ? "granted" : "denied", "hint", hint),
      Map("id", "screenshots", "granted", true, "status", "granted")
    });
  }

  public static Hashtable ListApps() {
    IntPtr fg = GetForegroundWindow();
    uint fgPid = 0;
    if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out fgPid);
    Dictionary<int, Hashtable> apps = new Dictionary<int, Hashtable>();
    foreach (IntPtr hWnd in VisibleWindows()) {
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      int ipid = (int)pid;
      if (ipid <= 0 || apps.ContainsKey(ipid)) continue;
      string name = ProcName(ipid);
      if (!string.IsNullOrEmpty(name)) {
        apps[ipid] = Map("id", name.ToLowerInvariant() + ":" + ipid, "name", name, "pid", ipid, "active", pid == fgPid);
      }
    }
    return Ok(new List<Hashtable>(apps.Values).ToArray());
  }

  public static Hashtable LaunchApp(Hashtable p) {
    string appName = Str(p, "app", "");
    bool activate = Bool(p, "activate", true);
    if (IsSecurityProc(appName)) return Fail("security_prompt_blocked", "Refused to launch OS security prompt.", null);
    ProcessStartInfo psi = new ProcessStartInfo(appName);
    psi.UseShellExecute = true;
    if (!activate) psi.WindowStyle = ProcessWindowStyle.Minimized;
    Process proc = Process.Start(psi);
    if (proc == null) return Fail("app_not_found", "Failed to launch: " + appName, null);
    try { proc.WaitForInputIdle(3000); } catch { }
    return Ok(Map("id", proc.ProcessName.ToLowerInvariant() + ":" + proc.Id, "name", proc.ProcessName, "pid", proc.Id, "active", activate));
  }

  private static List<IntPtr> FindWindows(string selector, out int matchedPid, out string matchedName) {
    matchedPid = 0;
    matchedName = "";
    string needle = (selector ?? "").Trim().ToLowerInvariant();
    int numPid;
    bool isPid = int.TryParse(needle, out numPid);
    List<IntPtr> hits = new List<IntPtr>();
    foreach (IntPtr hWnd in VisibleWindows()) {
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      string pname = ProcName((int)pid);
      string title = TitleOf(hWnd);
      bool match = (isPid && (int)pid == numPid) || pname.ToLowerInvariant() == needle
        || pname.ToLowerInvariant().Contains(needle) || (!string.IsNullOrEmpty(title) && title.ToLowerInvariant().Contains(needle));
      if (!match) continue;
      if (IsSecurityProc(pname)) throw new InvalidOperationException("SECURITY_PROMPT:" + pname);
      if (matchedPid == 0) { matchedPid = (int)pid; matchedName = pname; }
      if ((int)pid == matchedPid) hits.Add(hWnd);
    }
    return hits;
  }

  private static IntPtr PickWindow(List<IntPtr> wins, string windowId, int windowIndex, out int selectedIdx) {
    selectedIdx = 0;
    if (!string.IsNullOrEmpty(windowId)) {
      for (int i = 0; i < wins.Count; i++) {
        if (string.Equals("0x" + wins[i].ToInt64().ToString("x"), windowId, StringComparison.OrdinalIgnoreCase)
          || wins[i].ToInt64().ToString() == windowId) { selectedIdx = i; return wins[i]; }
      }
      return IntPtr.Zero;
    }
    if (windowIndex >= 0) {
      if (windowIndex >= wins.Count) return IntPtr.Zero;
      selectedIdx = windowIndex;
      return wins[windowIndex];
    }
    return wins[0];
  }

  public static Hashtable ListWindows(Hashtable p) {
    try {
      string selector = Str(p, "app", "");
      int pid; string name;
      List<IntPtr> wins = FindWindows(selector, out pid, out name);
      if (wins.Count == 0) return Fail("app_not_found", "Application not found: " + selector, null);
      IntPtr fg = GetForegroundWindow();
      Hashtable[] arr = new Hashtable[wins.Count];
      for (int i = 0; i < wins.Count; i++) arr[i] = WindowInfo(wins[i], i, pid, fg);
      return Ok(arr);
    } catch (InvalidOperationException ex) {
      if (ex.Message.StartsWith("SECURITY_PROMPT:")) return Fail("security_prompt_blocked", "Blocked security prompt: " + ex.Message.Substring(16), null);
      throw;
    }
  }

  private static CacheRequest MakeCacheRequest() {
    CacheRequest cr = new CacheRequest();
    cr.TreeScope = TreeScope.Element | TreeScope.Children;
    cr.AutomationElementMode = AutomationElementMode.Full;
    AutomationProperty[] props = new AutomationProperty[] {
      AutomationElement.NameProperty, AutomationElement.ControlTypeProperty, AutomationElement.AutomationIdProperty,
      AutomationElement.IsEnabledProperty, AutomationElement.IsPasswordProperty, AutomationElement.BoundingRectangleProperty,
      AutomationElement.ProcessIdProperty, ValuePattern.ValueProperty, TogglePattern.ToggleStateProperty,
      SelectionItemPattern.IsSelectedProperty, ExpandCollapsePattern.ExpandCollapseStateProperty
    };
    foreach (AutomationProperty prop in props) cr.Add(prop);
    AutomationPattern[] pats = new AutomationPattern[] {
      ValuePattern.Pattern, TogglePattern.Pattern, SelectionItemPattern.Pattern, ExpandCollapsePattern.Pattern
    };
    foreach (AutomationPattern pat in pats) cr.Add(pat);
    return cr;
  }

  private static string Clean(string raw) {
    if (string.IsNullOrEmpty(raw)) return "";
    string s = raw.Replace("\r", " ").Replace("\n", " ").Replace("\t", " ").Trim();
    return s.Length > 160 ? s.Substring(0, 160) : s;
  }

  private static void Walk(AutomationElement el, int depth, int maxEl, CacheRequest cr, List<AutomationElement> list, List<string> lines, ref bool truncated) {
    if (el == null || depth > MAX_DEPTH) return;
    if (list.Count >= maxEl) { truncated = true; return; }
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
        if (el.TryGetCachedPattern(ValuePattern.Pattern, out vpObj) && vpObj is ValuePattern) val = Clean(((ValuePattern)vpObj).Cached.Value);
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
    }
    lines.Add(sb.ToString());
    AutomationElementCollection kids = null;
    try { kids = el.CachedChildren; } catch { }
    if (kids == null || kids.Count == 0) {
      try { using (cr.Activate()) { kids = el.GetUpdatedCache(cr).CachedChildren; } } catch { kids = null; }
    }
    if (kids == null) return;
    for (int i = 0; i < kids.Count; i++) {
      if (list.Count >= maxEl) { truncated = true; break; }
      Walk(kids[i], depth + 1, maxEl, cr, list, lines, ref truncated);
    }
  }

  private static Hashtable CaptureShot(IntPtr hWnd, int maxEdge, string format) {
    string fmt = string.Equals(format, "jpeg", StringComparison.OrdinalIgnoreCase) ? "jpeg" : "png";
    RECT r = BoundsOf(hWnd);
    int w = Math.Max(1, r.Right - r.Left), h = Math.Max(1, r.Bottom - r.Top);
    try {
      using (Bitmap raw = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
        using (Graphics g = Graphics.FromImage(raw)) {
          IntPtr dst = g.GetHdc();
          if (!PrintWindow(hWnd, dst, 2)) {
            IntPtr src = GetDC(hWnd);
            if (src != IntPtr.Zero) { BitBlt(dst, 0, 0, w, h, src, 0, 0, 0x00CC0020); ReleaseDC(hWnd, src); }
          }
          g.ReleaseHdc(dst);
        }
        int edge = maxEdge > 0 ? maxEdge : DEFAULT_MAX_EDGE;
        double ratio = Math.Max(w, h) > edge ? (double)edge / Math.Max(w, h) : 1.0;
        int tw = Math.Max(1, (int)Math.Round(w * ratio)), th = Math.Max(1, (int)Math.Round(h * ratio));
        string outPath = Path.Combine(Path.GetTempPath(), "alook-computer-" + Guid.NewGuid().ToString("N") + (fmt == "jpeg" ? ".jpg" : ".png"));
        ImageFormat imgFmt = fmt == "jpeg" ? ImageFormat.Jpeg : ImageFormat.Png;
        if (tw != w || th != h) {
          using (Bitmap scaled = new Bitmap(tw, th, PixelFormat.Format32bppArgb)) {
            using (Graphics sg = Graphics.FromImage(scaled)) {
              sg.InterpolationMode = InterpolationMode.HighQualityBicubic;
              sg.DrawImage(raw, 0, 0, tw, th);
            }
            scaled.Save(outPath, imgFmt);
          }
        } else raw.Save(outPath, imgFmt);
        return Map("path", outPath, "format", fmt, "width", tw, "height", th);
      }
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

  private static Hashtable Snapshot(IntPtr hWnd, int winIdx, int pid, string appName, int maxEl, bool noShot, int maxEdge, string fmt, out List<AutomationElement> list) {
    list = new List<AutomationElement>();
    List<string> lines = new List<string>();
    bool truncated = false;
    CacheRequest cr = MakeCacheRequest();
    using (cr.Activate()) {
      AutomationElement root = AutomationElement.FromHandle(hWnd);
      if (root != null) Walk(root.GetUpdatedCache(cr), 0, maxEl > 0 ? maxEl : DEFAULT_MAX_ELEMENTS, cr, list, lines, ref truncated);
    }
    CacheElements(pid + ":0x" + hWnd.ToInt64().ToString("x"), list);
    IntPtr fg = GetForegroundWindow();
    uint fgPid = 0;
    if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out fgPid);
    string snapId = "win-" + Interlocked.Increment(ref _snapshotSeq);
    Hashtable shot = noShot ? null : CaptureShot(hWnd, maxEdge, fmt);
    if (shot != null) shot["captureId"] = snapId;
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

  public static Hashtable GetAppState(Hashtable p) {
    try {
      AssertNotSecurityForeground();
      string app = Str(p, "app", "");
      int pid; string name;
      List<IntPtr> wins = FindWindows(app, out pid, out name);
      if (wins.Count == 0) return Fail("app_not_found", "Application not found: " + app, null);
      int selIdx; IntPtr hWnd = PickWindow(wins, Str(p, "windowId", null), Int(p, "windowIndex", -1), out selIdx);
      if (hWnd == IntPtr.Zero) return Fail("window_not_found", "Window not found for " + name, null);
      bool noShot = Bool(p, "noScreenshot", false) || Bool(p, "textOnly", false);
      List<AutomationElement> list;
      return Ok(Snapshot(hWnd, selIdx, pid, name, Int(p, "maxElements", DEFAULT_MAX_ELEMENTS), noShot, Int(p, "screenshotMaxEdge", DEFAULT_MAX_EDGE), Str(p, "screenshotFormat", "png"), out list));
    } catch (InvalidOperationException ex) {
      if (ex.Message.StartsWith("SECURITY_PROMPT:")) return Fail("security_prompt_blocked", "Blocked security prompt: " + ex.Message.Substring(16), null);
      throw;
    }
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
      if (fgTid != 0 && fgTid != curTid) {
        attached = AttachThreadInput(curTid, fgTid, true);
      }
      if (IsIconic(hWnd)) ShowWindow(hWnd, 9);
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    } finally {
      if (attached) AttachThreadInput(curTid, fgTid, false);
    }
    Thread.Sleep(60);
    return GetForegroundWindow() == hWnd;
  }

  private static void SendClick(int x, int y, string btn, int clicks) {
    POINT saved;
    bool hasSaved = GetCursorPos(out saved);
    try {
      int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77);
      int vw = Math.Max(1, GetSystemMetrics(78)), vh = Math.Max(1, GetSystemMetrics(79));
      uint down = 0x0002, up = 0x0004;
      if (string.Equals(btn, "right", StringComparison.OrdinalIgnoreCase)) { down = 0x0008; up = 0x0010; }
      else if (string.Equals(btn, "middle", StringComparison.OrdinalIgnoreCase)) { down = 0x0020; up = 0x0040; }
      List<INPUT> seq = new List<INPUT>();
      INPUT mv = new INPUT();
      mv.type = 0;
      mv.u.mi.dx = (int)Math.Round(((x - vx) * 65535.0) / Math.Max(1, vw - 1));
      mv.u.mi.dy = (int)Math.Round(((y - vy) * 65535.0) / Math.Max(1, vh - 1));
      mv.u.mi.dwFlags = 0xC001;
      seq.Add(mv);
      for (int i = 0; i < Math.Max(1, clicks); i++) {
        INPUT d = new INPUT(); d.type = 0; d.u.mi.dwFlags = down; seq.Add(d);
        INPUT u = new INPUT(); u.type = 0; u.u.mi.dwFlags = up; seq.Add(u);
      }
      SendInput((uint)seq.Count, seq.ToArray(), Marshal.SizeOf(typeof(INPUT)));
    } finally {
      if (hasSaved) {
        Thread.Sleep(25);
        SetCursorPos(saved.X, saved.Y);
      }
    }
  }

  private static void SendWheel(int x, int y, string dir, int amount) {
    POINT saved;
    bool hasSaved = GetCursorPos(out saved);
    try {
      SetCursorPos(x, y);
      int delta = Math.Max(1, amount) * 120;
      INPUT inp = new INPUT();
      inp.type = 0;
      inp.u.mi.dwFlags = (dir == "left" || dir == "right") ? 0x01000u : 0x0800u;
      inp.u.mi.mouseData = unchecked((uint)((dir == "down" || dir == "left") ? -delta : delta));
      SendInput(1, new INPUT[] { inp }, Marshal.SizeOf(typeof(INPUT)));
    } finally {
      if (hasSaved) {
        Thread.Sleep(25);
        SetCursorPos(saved.X, saved.Y);
      }
    }
  }

  private static void SendText(string text) {
    List<INPUT> seq = new List<INPUT>();
    for (int i = 0; i < text.Length; i++) {
      INPUT d = new INPUT(); d.type = 1; d.u.ki.wScan = text[i]; d.u.ki.dwFlags = 0x0004; seq.Add(d);
      INPUT u = new INPUT(); u.type = 1; u.u.ki.wScan = text[i]; u.u.ki.dwFlags = 0x0006; seq.Add(u);
    }
    if (seq.Count > 0) SendInput((uint)seq.Count, seq.ToArray(), Marshal.SizeOf(typeof(INPUT)));
  }

  private static bool SendKeys(string combo) {
    string[] parts = combo.Split('+');
    List<ushort> vks = new List<ushort>();
    for (int i = 0; i < parts.Length; i++) {
      string t = parts[i].Trim();
      ushort vk = 0;
      int fn;
      if (!VK_MAP.TryGetValue(t, out vk)) {
        if (t.Length == 1) {
          char c = char.ToUpperInvariant(t[0]);
          if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) vk = (ushort)c;
        } else if (t.Length > 1 && (t[0] == 'f' || t[0] == 'F') && int.TryParse(t.Substring(1), out fn) && fn >= 1 && fn <= 24) {
          vk = (ushort)(0x6F + fn);
        }
      }
      if (vk == 0) return false;
      vks.Add(vk);
    }
    List<INPUT> seq = new List<INPUT>();
    for (int i = 0; i < vks.Count; i++) { INPUT d = new INPUT(); d.type = 1; d.u.ki.wVk = vks[i]; seq.Add(d); }
    for (int i = vks.Count - 1; i >= 0; i--) { INPUT u = new INPUT(); u.type = 1; u.u.ki.wVk = vks[i]; u.u.ki.dwFlags = 0x0002; seq.Add(u); }
    SendInput((uint)seq.Count, seq.ToArray(), Marshal.SizeOf(typeof(INPUT)));
    return true;
  }

  private static AutomationElement RequireElement(IntPtr hWnd, int winIdx, int pid, string appName, int idx, bool reqEnabled, out Hashtable err) {
    err = null;
    string key = pid + ":0x" + hWnd.ToInt64().ToString("x");
    List<AutomationElement> list;
    if (!_elements.TryGetValue(key, out list) || idx >= list.Count) {
      Snapshot(hWnd, winIdx, pid, appName, Math.Max(DEFAULT_MAX_ELEMENTS, idx + 1), true, DEFAULT_MAX_EDGE, "png", out list);
    }
    if (idx < 0 || idx >= list.Count) { err = Fail("element_not_found", "Element " + idx + " not found.", null); return null; }
    if (reqEnabled && !list[idx].Current.IsEnabled) { err = Fail("element_not_enabled", "Element " + idx + " is disabled.", null); return null; }
    return list[idx];
  }

  private static string ApplyValuePattern(AutomationElement el, ValuePattern vp, string desired, out string effect, out string evidence) {
    vp.SetValue(desired);
    bool isPwd = el.Current.IsPassword;
    string rb = isPwd ? desired : (vp.Current.Value ?? "");
    string committed = rb == desired ? "committed" : "not_committed";
    effect = committed == "committed" ? "confirmed" : "suspected_noop";
    evidence = isPwd ? "ValuePattern:[REDACTED]" : "ValuePattern:readback=" + (rb == desired);
    return committed;
  }

  public static Hashtable ExecuteAction(string kind, Hashtable p) {
    try {
      AssertNotSecurityForeground();
      string app = Str(p, "app", "");
      bool restore = Bool(p, "restoreWindow", false), noShot = Bool(p, "noScreenshot", false);
      int elIdx = Int(p, "elementIndex", -1);
      int pid; string appName;
      List<IntPtr> wins = FindWindows(app, out pid, out appName);
      if (wins.Count == 0) return Fail("app_not_found", "Application not found: " + app, null);
      int selIdx; IntPtr hWnd = PickWindow(wins, Str(p, "windowId", null), Int(p, "windowIndex", -1), out selIdx);
      if (hWnd == IntPtr.Zero) return Fail("window_not_found", "Window not found for " + appName, null);

      IntPtr fgBefore = GetForegroundWindow();
      string effect = "confirmed", route = "accessibility", evidence = "", committed = null, delivery = "background";
      bool isRight = string.Equals(Str(p, "button", "left"), "right", StringComparison.OrdinalIgnoreCase);
      Hashtable elErr;
      object pat;

      if (kind == "click" && elIdx >= 0 && !isRight) {
        AutomationElement el = RequireElement(hWnd, selIdx, pid, appName, elIdx, true, out elErr);
        if (elErr != null) return elErr;
        if (el.TryGetCurrentPattern(InvokePattern.Pattern, out pat)) {
          ((InvokePattern)pat).Invoke(); evidence = "InvokePattern.Invoke";
        } else if (el.TryGetCurrentPattern(TogglePattern.Pattern, out pat)) {
          TogglePattern tp = (TogglePattern)pat; ToggleState before = tp.Current.ToggleState; tp.Toggle();
          effect = before != tp.Current.ToggleState ? "confirmed" : "suspected_noop";
          evidence = "TogglePattern:" + before + "->" + tp.Current.ToggleState;
        } else if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat)) {
          SelectionItemPattern sp = (SelectionItemPattern)pat; sp.Select();
          evidence = "SelectionItemPattern.Select:" + sp.Current.IsSelected;
        } else if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat)) {
          ExpandCollapsePattern ep = (ExpandCollapsePattern)pat;
          if (ep.Current.ExpandCollapseState == ExpandCollapseState.Collapsed) ep.Expand(); else ep.Collapse();
          evidence = "ExpandCollapsePattern:" + ep.Current.ExpandCollapseState;
        } else {
          if (!EnsureForeground(hWnd, restore)) return Fail("background_unavailable", "Element lacks a UIA invoke pattern and window is not focused.", "Pass restoreWindow: true for foreground click.");
          Rect br = el.Current.BoundingRectangle;
          SendClick((int)(br.X + br.Width / 2), (int)(br.Y + br.Height / 2), "left", Int(p, "clicks", 1));
          route = "synthetic_events"; delivery = "foreground"; evidence = "SendInput:element_center";
        }
        if (route == "accessibility") delivery = DeliveryAfter(fgBefore, hWnd);
      } else if (kind == "setValue") {
        AutomationElement el = RequireElement(hWnd, selIdx, pid, appName, elIdx, true, out elErr);
        if (elErr != null) return elErr;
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
        AutomationElement el = RequireElement(hWnd, selIdx, pid, appName, elIdx, true, out elErr);
        if (elErr != null) return elErr;
        string text = Str(p, "text", "");
        if (el.TryGetCurrentPattern(ValuePattern.Pattern, out pat)) {
          ValuePattern vp = (ValuePattern)pat;
          if (vp.Current.IsReadOnly) return Fail("value_not_settable", "Element value is read-only.", null);
          string target = (el.Current.IsPassword ? "" : (vp.Current.Value ?? "")) + text;
          committed = ApplyValuePattern(el, vp, target, out effect, out evidence);
          route = "accessibility"; delivery = DeliveryAfter(fgBefore, hWnd);
        } else {
          if (!EnsureForeground(hWnd, restore)) return Fail("background_unavailable", "Element lacks ValuePattern for background typing.", "Pass restoreWindow: true to focus and type.");
          el.SetFocus(); SendText(text);
          route = "synthetic_events"; delivery = "foreground"; committed = "unproven"; effect = "unverifiable"; evidence = "SendInput:unicode";
        }
      } else if (kind == "scroll" && elIdx >= 0) {
        AutomationElement el = RequireElement(hWnd, selIdx, pid, appName, elIdx, false, out elErr);
        if (elErr != null) return elErr;
        string dir = Str(p, "direction", "down");
        if (el.TryGetCurrentPattern(ScrollPattern.Pattern, out pat)) {
          ScrollAmount ha = dir == "left" ? ScrollAmount.SmallDecrement : (dir == "right" ? ScrollAmount.SmallIncrement : ScrollAmount.NoAmount);
          ScrollAmount va = dir == "up" ? ScrollAmount.SmallDecrement : (dir == "down" ? ScrollAmount.SmallIncrement : ScrollAmount.NoAmount);
          ((ScrollPattern)pat).Scroll(ha, va);
          route = "accessibility"; evidence = "ScrollPattern:" + dir; delivery = DeliveryAfter(fgBefore, hWnd);
        } else {
          if (!EnsureForeground(hWnd, restore)) return Fail("window_not_focused", "Window is not focused for synthetic scroll.", "Pass restoreWindow: true.");
          Rect br = el.Current.BoundingRectangle;
          SendWheel((int)(br.X + br.Width / 2), (int)(br.Y + br.Height / 2), dir, Int(p, "amount", 3));
          route = "synthetic_events"; delivery = "foreground"; evidence = "SendInput:wheel:" + dir;
        }
      } else {
        if (!EnsureForeground(hWnd, restore)) return Fail("window_not_focused", "Target window is not focused for synthetic input.", "Pass restoreWindow: true to restore and focus.");
        route = "synthetic_events"; delivery = "foreground";
        RECT wr = BoundsOf(hWnd);
        int cx = Int(p, "x", wr.Left + (wr.Right - wr.Left) / 2), cy = Int(p, "y", wr.Top + (wr.Bottom - wr.Top) / 2);
        if (kind == "click") {
          string btn = Str(p, "button", "left");
          SendClick(cx, cy, btn, Int(p, "clicks", 1));
          evidence = "SendInput:click:" + btn;
        } else if (kind == "typeText") {
          SendText(Str(p, "text", "")); committed = "unproven"; effect = "unverifiable"; evidence = "SendInput:unicode";
        } else if (kind == "pressKey" || kind == "hotkey") {
          string key = Str(p, "key", "");
          if (!SendKeys(key)) return Fail("invalid_argument", "Unsupported Windows key token: " + key, null);
          effect = "unverifiable"; evidence = "SendInput:key:" + key;
        } else if (kind == "scroll") {
          string dir = Str(p, "direction", "down");
          SendWheel(cx, cy, dir, Int(p, "amount", 3));
          evidence = "SendInput:wheel:" + dir;
        } else return Fail("action_not_supported", "Unsupported action: " + kind, null);
      }

      List<AutomationElement> fresh;
      Hashtable snap = Snapshot(hWnd, selIdx, pid, appName, DEFAULT_MAX_ELEMENTS, noShot, DEFAULT_MAX_EDGE, "png", out fresh);
      return Ok(Map(
        "action", kind, "effect", effect, "delivery", delivery, "route", route,
        "evidence", evidence, "committed", committed, "verified", effect == "confirmed", "snapshot", snap
      ));
    } catch (InvalidOperationException ex) {
      if (ex.Message.StartsWith("SECURITY_PROMPT:")) return Fail("security_prompt_blocked", "Blocked security prompt: " + ex.Message.Substring(16), null);
      return Fail("accessibility_error", ex.Message, null);
    } catch (Exception ex) {
      return Fail("accessibility_error", ex.Message, null);
    }
  }
}
'@

Add-Type -TypeDefinition $csharpSource -ReferencedAssemblies @(
  "UIAutomationClient", "UIAutomationTypes", "WindowsBase", "System.Drawing", "System.Windows.Forms", "System.Core"
)

function Convert-ToMap($obj) {
  $ht = @{}
  if ($null -ne $obj) { foreach ($prop in $obj.PSObject.Properties) { $ht[$prop.Name] = $prop.Value } }
  return $ht
}

function Invoke-ComputerRequest($req) {
  $op = [string]$req.op
  $p = Convert-ToMap $req.params
  switch ($op) {
    "permissions" { return [AlookWinComputerHelper]::Permissions() }
    "listApps" { return [AlookWinComputerHelper]::ListApps() }
    "launchApp" { return [AlookWinComputerHelper]::LaunchApp($p) }
    "listWindows" { return [AlookWinComputerHelper]::ListWindows($p) }
    "getAppState" { return [AlookWinComputerHelper]::GetAppState($p) }
    "action" { return [AlookWinComputerHelper]::ExecuteAction([string]$req.kind, $p) }
    default { return @{ ok = $false; code = "invalid_argument"; error = "Unknown helper operation: $op" } }
  }
}

if (-not $Serve) { Write-Output '{"ok":true,"result":{"ready":true}}'; exit 0 }

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try { $resp = Invoke-ComputerRequest ($line | ConvertFrom-Json) }
  catch { $resp = @{ ok = $false; code = "accessibility_error"; error = $_.Exception.Message } }
  [Console]::Out.WriteLine(($resp | ConvertTo-Json -Depth 12 -Compress))
  [Console]::Out.Flush()
}

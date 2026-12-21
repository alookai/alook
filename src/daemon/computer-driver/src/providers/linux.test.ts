import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ComputerError } from "../contract.js";
import {
  buildLinuxHelperSpawnSpec,
  createLinuxComputerProvider,
  createLinuxComputerProviderWithHooks,
  isLinuxWaylandSession,
  linuxCapabilities,
  resolveLinuxHelperScriptPath,
  resolveLinuxPythonCommand,
} from "./linux.js";

const tempDirs: string[] = [];

const PY_ATSPI_STUB = [
  "class FakeState:",
  "  def __init__(self, states=()): self.states = set(states)",
  "  def contains(self, s): return s in self.states",
  "class FakeComp:",
  "  def __init__(self, bounds=None, grab_ok=True, log=None): self._bounds, self._grab_ok, self._log = bounds, grab_ok, log",
  "  def get_extents(self, _): return types.SimpleNamespace(x=self._bounds[0], y=self._bounds[1], width=self._bounds[2], height=self._bounds[3]) if self._bounds else None",
  "  def grab_focus(self):",
  "    if self._log is not None: self._log.append('grab_focus')",
  "    return self._grab_ok",
  "class FakeNode:",
  "  def __init__(self, name='', pid=0, states=(), bounds=None, children=(), role='push_button', boom=False, grab_ok=True, log=None):",
  "    self._name, self._pid, self._states, self._bounds, self._children, self._role, self._boom, self._grab_ok, self._log = name, pid, states, bounds, children, role, boom, grab_ok, log",
  "  def get_name(self):",
  "    if self._boom: raise RuntimeError('GLib.GError: hung app')",
  "    return self._name",
  "  def get_process_id(self): return self._pid",
  "  def get_state_set(self): return FakeState(self._states)",
  "  def get_component_iface(self): return FakeComp(self._bounds, self._grab_ok, self._log) if (self._bounds or self._log is not None) else None",
  "  def get_child_count(self): return len(self._children)",
  "  def get_child_at_index(self, i): return self._children[i]",
  "  def get_role(self): return self._role",
  "  def get_role_name(self): return str(self._role)",
  "  def get_text_iface(self): return None",
  "  def get_editable_text_iface(self): return None",
  "  def get_action_iface(self): return None",
];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeMockHelper(script: string): string {
  const dir = mkdtempSync(join(tmpdir(), "linux-provider-test-"));
  tempDirs.push(dir);
  const path = join(dir, "mock-linux-helper.mjs");
  writeFileSync(path, script, "utf8");
  return path;
}

describe("Linux native provider", () => {
  it("declares honest X11 vs Wayland capabilities and compiles assets/linux/runtime.py cleanly", () => {
    const x11Caps = linuxCapabilities({ DISPLAY: ":0" });
    expect(isLinuxWaylandSession({ DISPLAY: ":0" })).toBe(false);
    expect(x11Caps.platform).toBe("linux");
    expect(x11Caps.background).toEqual({ semanticActions: true, pointer: false, keyboard: false });
    expect(x11Caps.actions.pressKey).toBe(true);
    expect(x11Caps.actions.hotkey).toBe(true);
    expect(x11Caps.actions.scroll).toBe(true);

    const waylandCaps = linuxCapabilities({ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" });
    expect(isLinuxWaylandSession({ WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
    expect(waylandCaps.actions.click).toBe(true);
    expect(waylandCaps.actions.setValue).toBe(true);
    expect(waylandCaps.actions.typeTextElement).toBe(true);
    expect(waylandCaps.actions.typeText).toBe(false);
    expect(waylandCaps.actions.pressKey).toBe(false);
    expect(waylandCaps.actions.hotkey).toBe(false);
    expect(waylandCaps.actions.scroll).toBe(false);
    expect(waylandCaps.actions.hover).toBe(false);
    expect(waylandCaps.actions.drag).toBe(false);
    expect(waylandCaps.actions.windowAction).toBe(false);
    expect(waylandCaps.actions.clipboard).toBe(true);
    expect(waylandCaps.actions.secondaryAction).toBe(false);

    const scriptPath = resolveLinuxHelperScriptPath();
    expect(scriptPath.replaceAll("\\", "/")).toMatch(/assets\/linux\/runtime\.py$/);
    const source = `${readFileSync(scriptPath, "utf8")}\n${readFileSync(join(scriptPath, "..", "primitives.py"), "utf8")}`;
    expect(source).toContain("PASSWORD_TEXT");
    expect(source).toContain("[REDACTED]");
    expect(source).toContain("hyprpolkitagent");
    expect(source).toContain("BLOCKED_APPS");
    expect(source).toContain("WAYLAND_DISPLAY");
    expect(source).toContain("xdotool");
    expect(source).toContain("Atspi.init()");
    expect(source).toContain("Atspi.set_timeout(1500, 3000)");
    expect(source).toContain("WALK_DEADLINE_SECONDS = 8.0");
    expect(source).toContain("time.monotonic()");
    expect(source).toContain("MAX_CACHED_WINDOWS = 32");
    expect(source).toContain("collections.OrderedDict()");
    expect(source).toContain("time.sleep(0.025)");
    expect(source).toContain('"--onlyvisible"');
    expect(source).toContain('"--", key');
    expect(source).toContain('"--", str(cx), str(cy)');
    expect(source).toContain("assert_no_security_foreground");
    expect(source).toContain("_private_screenshot_dir");
    expect(source).toContain("computer-driver-shots-");
    expect(source).toContain("0o600");
    expect(source).not.toContain("alook-computer-");

    if (process.platform !== "win32") {
      const compileDir = mkdtempSync(join(tmpdir(), "linux-pycompile-"));
      tempDirs.push(compileDir);
      execFileSync(
        "python3",
        ["-B", "-c", "import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)", scriptPath, join(compileDir, "runtime.pyc")],
        { stdio: "pipe" },
      );

      // Verify KeySym translation, flag-injection rejection, GError resilience, element-targeted synthetic click/scroll, and 32-window LRU directly in Python.
      const out = execFileSync(
        "python3",
        [
          "-B",
          "-c",
          [
            "import importlib.util, json, sys, types",
            "spec = importlib.util.spec_from_file_location('alook_linux_runtime', sys.argv[1])",
            "mod = importlib.util.module_from_spec(spec)",
            "spec.loader.exec_module(mod)",
            "cases = ['enter', 'esc', 'ctrl+shift+tab', 'cmdorctrl+a', 'up', 'f12', 'meta+space', 'backspace', 'pageup', 'ctrl+-', 'ctrl++', '+']",
            "mapped = {k: mod.to_xdotool_key(k) for k in cases}",
            "rejected = {k: mod.to_xdotool_key(k) for k in ['--delay', '-x', 'ctrl+--delay', '+ctrl+q', 'ctrl++q', '++', 'unknownkey']}",
            "for i in range(40): mod.cache_window_nodes(f'w:{i}', [i])",
            // Fake AT-SPI2 desktop with 1 broken app (throws RuntimeError) + 1 healthy app with 1 button at (200, 300 40x20)
            ...PY_ATSPI_STUB,
            "mod.Atspi = types.SimpleNamespace(StateType=types.SimpleNamespace(ACTIVE=1, ENABLED=2, ICONIFIED=3), CoordType=types.SimpleNamespace(SCREEN=0), Role=types.SimpleNamespace(PASSWORD_TEXT=99), get_desktop=lambda _: desktop)",
            "btn = FakeNode('TargetBtn', states=(2,), bounds=(200, 300, 40, 20))",
            "win = FakeNode('MainWin', pid=777, states=(1, 2), bounds=(0, 0, 1000, 800), children=(btn,))",
            "hung = FakeNode('Hung', pid=666, boom=True)",
            "good = FakeNode('HealthyApp', pid=777, children=(win,))",
            "desktop = FakeNode('desktop', children=(hung, good))",
            "apps_res = mod.dispatch({'op': 'listApps'})",
            "seen_synth = []",
            "mod.run_x11_synthetic = lambda d, kind, params, pid, wm: (seen_synth.append((kind, params.get('x'), params.get('y'))) or ({'effect': 'unverifiable', 'delivery': 'foreground', 'route': 'synthetic_events', 'evidence': 'mock'}, None))",
            "mod.dispatch({'op': 'getAppState', 'params': {'app': 'HealthyApp', 'noScreenshot': True}})",
            "mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'HealthyApp', 'elementIndex': 1, 'button': 'right', 'noScreenshot': True}})",
            "mod.dispatch({'op': 'action', 'kind': 'scroll', 'params': {'app': 'HealthyApp', 'elementIndex': 1, 'direction': 'down', 'noScreenshot': True}})",
            "print(json.dumps({'mapped': mapped, 'rejected': rejected, 'cacheLen': len(mod.CACHED_NODES), 'apps': apps_res['result'], 'synth': seen_synth}))",
          ].join("\n"),
          scriptPath,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const parsed = JSON.parse(out.trim()) as {
        mapped: Record<string, string | null>;
        rejected: Record<string, string | null>;
        cacheLen: number;
        apps: Array<{ name: string; pid: number }>;
        synth: Array<[string, number, number]>;
      };
      expect(parsed.mapped).toEqual({
        enter: "Return",
        esc: "Escape",
        "ctrl+shift+tab": "ctrl+shift+Tab",
        "cmdorctrl+a": "ctrl+a",
        up: "Up",
        f12: "F12",
        "meta+space": "super+space",
        backspace: "BackSpace",
        pageup: "Page_Up",
        "ctrl+-": "ctrl+minus",
        "ctrl++": "ctrl+plus",
        "+": "plus",
      });
      expect(Object.values(parsed.rejected).every((v) => v === null)).toBe(true);
      expect(parsed.cacheLen).toBe(32);
      expect(parsed.apps).toEqual([{ id: "healthyapp:777", name: "HealthyApp", pid: 777, active: true }]);
      // Element right-click and scroll target element bounds center (200+40/2=220, 300+20/2=310), NOT window center (500, 400)!
      expect(parsed.synth).toEqual([
        ["click", 220, 310],
        ["scroll", 220, 310],
      ]);

      // Verify P1-2 (title escaping, -- separator, fail-closed focus, post-activation security recheck),
      // P1-3 (password/element typeText focus via grab_focus / click fallback / fail-closed), and el_bounds=None rejection.
      const synthOut = execFileSync(
        "python3",
        [
          "-B",
          "-c",
          [
            "import importlib.util, json, os, re, sys, types",
            "spec = importlib.util.spec_from_file_location('alook_linux_runtime', sys.argv[1])",
            "mod = importlib.util.module_from_spec(spec)",
            "spec.loader.exec_module(mod)",
            "os.environ['DISPLAY'] = ':0'",
            "os.environ.pop('WAYLAND_DISPLAY', None)",
            "mod.shutil.which = lambda name: '/usr/bin/xdotool' if name == 'xdotool' else None",
            ...PY_ATSPI_STUB,
            "mod.Atspi = types.SimpleNamespace(StateType=types.SimpleNamespace(ACTIVE=1, ENABLED=2, ICONIFIED=3), CoordType=types.SimpleNamespace(SCREEN=0), Role=types.SimpleNamespace(PASSWORD_TEXT=99), get_desktop=lambda _: desktop)",
            "evil_title = '- evil --all [C++]'",
            "pwd_grab_log = []",
            "pwd_grab = FakeNode('PwdGrab', states=(2,), bounds=(100, 120, 80, 20), role=99, grab_ok=True, log=pwd_grab_log)",
            "pwd_click = FakeNode('PwdClick', states=(2,), bounds=(300, 400, 40, 20), role=99, grab_ok=False, log=[])",
            "pwd_nobounds = FakeNode('PwdNone', states=(2,), bounds=None, role=99, grab_ok=False, log=[])",
            "no_bounds_btn = FakeNode('OffscreenBtn', states=(2,), bounds=None, role='push_button')",
            "win = FakeNode(evil_title, pid=777, states=(2,), bounds=(0, 0, 1000, 800), children=(pwd_grab, pwd_click, pwd_nobounds, no_bounds_btn))",
            "app = FakeNode('HealthyApp', pid=777, children=(win,))",
            "polkit_active = [False]",
            "polkit_win = FakeNode('Auth', pid=999, states=())",
            "polkit_app = FakeNode('polkit-gnome-authentication-agent', pid=999, children=(polkit_win,))",
            "desktop = FakeNode('desktop', children=(app, polkit_app))",
            "calls = []",
            "mode = {'search_rc': 0, 'search_out': '12345\\n', 'act_rc': 0, 'spawn_polkit': False}",
            "def fake_run(cmd, **kwargs):",
            "  calls.append(cmd)",
            "  if len(cmd) > 1 and cmd[1] == 'getmouselocation': return types.SimpleNamespace(returncode=0, stdout='X=10\\nY=20\\nWINDOW=12345\\n', stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'getwindowpid': return types.SimpleNamespace(returncode=0, stdout='777\\n', stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'getwindowname': return types.SimpleNamespace(returncode=0, stdout=evil_title + '\\n', stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'search': return types.SimpleNamespace(returncode=mode['search_rc'], stdout=mode['search_out'], stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'windowactivate':",
            "    if mode['spawn_polkit']: polkit_win._states = (1,)",
            "    return types.SimpleNamespace(returncode=mode['act_rc'], stdout='', stderr='failed' if mode['act_rc'] else '')",
            "  return types.SimpleNamespace(returncode=0, stdout='', stderr='')",
            "mod.subprocess.run = fake_run",
            "mod.time.sleep = lambda _: None",
            "mod.dispatch({'op': 'getAppState', 'params': {'app': 'HealthyApp', 'noScreenshot': True}})",
            // 1) Empty wids -> fail closed window_not_focused, no key/click sent
            "calls.clear(); mode.update({'search_rc': 0, 'search_out': '', 'act_rc': 0, 'spawn_polkit': False}); polkit_win._states = ()",
            "res_empty = mod.dispatch({'op': 'action', 'kind': 'pressKey', 'params': {'app': 'HealthyApp', 'key': 'enter', 'restoreWindow': True, 'noScreenshot': True}})",
            "search_cmd = next(c for c in calls if len(c) > 1 and c[1] == 'search')",
            "sent_on_empty = any(len(c) > 1 and c[1] in ('key', 'type', 'mousemove') for c in calls)",
            // 2) Failed windowactivate -> fail closed window_not_focused
            "calls.clear(); mode.update({'search_rc': 0, 'search_out': '12345\\n', 'act_rc': 1, 'spawn_polkit': False})",
            "res_act_fail = mod.dispatch({'op': 'action', 'kind': 'pressKey', 'params': {'app': 'HealthyApp', 'key': 'enter', 'restoreWindow': True, 'noScreenshot': True}})",
            "sent_on_act_fail = any(len(c) > 1 and c[1] in ('key', 'type', 'mousemove') for c in calls)",
            // 3) Security prompt steals focus during windowactivate -> security_prompt_blocked
            "calls.clear(); mode.update({'search_rc': 0, 'search_out': '12345\\n', 'act_rc': 0, 'spawn_polkit': True})",
            "res_sec = mod.dispatch({'op': 'action', 'kind': 'pressKey', 'params': {'app': 'HealthyApp', 'key': 'enter', 'restoreWindow': True, 'noScreenshot': True}})",
            "sent_on_sec = any(len(c) > 1 and c[1] in ('key', 'type', 'mousemove') for c in calls)",
            // 4) Password typeText with grab_focus()=True -> calls grab_focus BEFORE xdotool type
            "calls.clear(); pwd_grab_log.clear(); polkit_win._states = (); win._states = (1, 2); mode.update({'spawn_polkit': False})",
            "res_pwd_grab = mod.dispatch({'op': 'action', 'kind': 'typeText', 'params': {'app': 'HealthyApp', 'elementIndex': 1, 'text': 's3cr3t', 'noScreenshot': True}})",
            "grab_type_cmds = [c[1] for c in calls if len(c) > 1]",
            // 5) Password typeText with grab_focus()=False + bounds -> clicks (320, 410) BEFORE xdotool type and restores cursor
            "calls.clear()",
            "res_pwd_click = mod.dispatch({'op': 'action', 'kind': 'typeText', 'params': {'app': 'HealthyApp', 'elementIndex': 2, 'text': 's3cr3t', 'noScreenshot': True}})",
            "click_type_cmds = calls[:]",
            // 6) Password typeText with grab_focus()=False + no bounds -> fail closed element_not_clickable
            "calls.clear()",
            "res_pwd_nobounds = mod.dispatch({'op': 'action', 'kind': 'typeText', 'params': {'app': 'HealthyApp', 'elementIndex': 3, 'text': 's3cr3t', 'noScreenshot': True}})",
            "sent_on_nobounds_pwd = any(len(c) > 1 and c[1] == 'type' for c in calls)",
            // 7) Offscreen button right-click & scroll with el_bounds=None -> element_not_clickable (not window center!)
            "res_nobounds_click = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'HealthyApp', 'elementIndex': 4, 'button': 'right', 'noScreenshot': True}})",
            "res_nobounds_scroll = mod.dispatch({'op': 'action', 'kind': 'scroll', 'params': {'app': 'HealthyApp', 'elementIndex': 4, 'direction': 'down', 'noScreenshot': True}})",
            "print(json.dumps({'searchCmd': search_cmd, 'expectedEscaped': re.escape(evil_title), 'resEmpty': res_empty['code'], 'sentOnEmpty': sent_on_empty, 'resActFail': res_act_fail['code'], 'sentOnActFail': sent_on_act_fail, 'resSec': res_sec['code'], 'sentOnSec': sent_on_sec, 'pwdGrabOk': res_pwd_grab['ok'], 'pwdGrabLog': pwd_grab_log, 'grabTypeCmds': grab_type_cmds, 'pwdClickOk': res_pwd_click['ok'], 'clickTypeCmds': click_type_cmds, 'resPwdNoBounds': res_pwd_nobounds['code'], 'sentOnNoBoundsPwd': sent_on_nobounds_pwd, 'resNoBoundsClick': res_nobounds_click['code'], 'resNoBoundsScroll': res_nobounds_scroll['code']}))",
          ].join("\n"),
          scriptPath,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const sp = JSON.parse(synthOut.trim()) as {
        searchCmd: string[];
        expectedEscaped: string;
        resEmpty: string;
        sentOnEmpty: boolean;
        resActFail: string;
        sentOnActFail: boolean;
        resSec: string;
        sentOnSec: boolean;
        pwdGrabOk: boolean;
        pwdGrabLog: string[];
        grabTypeCmds: string[];
        pwdClickOk: boolean;
        clickTypeCmds: string[][];
        resPwdNoBounds: string;
        sentOnNoBoundsPwd: boolean;
        resNoBoundsClick: string;
        resNoBoundsScroll: string;
      };
      expect(sp.searchCmd).toEqual([
        "/usr/bin/xdotool",
        "search",
        "--onlyvisible",
        "--pid",
        "777",
        "--name",
        "--",
        sp.expectedEscaped,
      ]);
      expect(sp.resEmpty).toBe("window_not_focused");
      expect(sp.sentOnEmpty).toBe(false);
      expect(sp.resActFail).toBe("window_not_focused");
      expect(sp.sentOnActFail).toBe(false);
      expect(sp.resSec).toBe("security_prompt_blocked");
      expect(sp.sentOnSec).toBe(false);
      expect(sp.pwdGrabOk).toBe(true);
      expect(sp.pwdGrabLog).toEqual(["grab_focus"]);
      expect(sp.grabTypeCmds).toContain("type");
      expect(sp.pwdClickOk).toBe(true);
      const clickIdx = sp.clickTypeCmds.findIndex((c) => c[1] === "mousemove" && c.includes("320") && c.includes("410") && c.includes("click"));
      const typeIdx = sp.clickTypeCmds.findIndex((c) => c[1] === "type");
      const restoreIdx = sp.clickTypeCmds.findIndex((c) => c[1] === "mousemove" && c.includes("10") && c.includes("20"));
      expect(clickIdx).toBeGreaterThanOrEqual(0);
      expect(typeIdx).toBeGreaterThan(clickIdx);
      expect(restoreIdx).toBeGreaterThan(typeIdx);
      expect(sp.resPwdNoBounds).toBe("element_not_clickable");
      expect(sp.sentOnNoBoundsPwd).toBe(false);
      expect(sp.resNoBoundsClick).toBe("element_not_clickable");
      expect(sp.resNoBoundsScroll).toBe("element_not_clickable");

      // Verify UID-private screenshot directory (0o700), symlink rejection, standalone filename prefix, and 0o600 file perms.
      const shotSandbox = mkdtempSync(join(tmpdir(), "linux-shot-priv-"));
      tempDirs.push(shotSandbox);
      const shotOut = execFileSync(
        "python3",
        [
          "-B",
          "-c",
          [
            "import importlib.util, json, os, stat, sys, types",
            "spec = importlib.util.spec_from_file_location('alook_linux_runtime', sys.argv[1])",
            "mod = importlib.util.module_from_spec(spec)",
            "spec.loader.exec_module(mod)",
            "base = sys.argv[2]",
            "mod.tempfile.gettempdir = lambda: base",
            "d = mod._private_screenshot_dir()",
            "dir_mode = stat.S_IMODE(os.lstat(d).st_mode)",
            "os.environ['DISPLAY'] = ':0'",
            "os.environ.pop('WAYLAND_DISPLAY', None)",
            ...PY_ATSPI_STUB,
            "mod.Atspi = types.SimpleNamespace(StateType=types.SimpleNamespace(ACTIVE=1, ENABLED=2, ICONIFIED=3), CoordType=types.SimpleNamespace(SCREEN=0), Role=types.SimpleNamespace(PASSWORD_TEXT=99), get_desktop=lambda _: FakeNode())",
            "mod.shutil.which = lambda name: '/usr/bin/import' if name == 'import' else None",
            "def fake_shot_run(cmd, **kw):",
            "  out = cmd[-1]",
            "  with open(out, 'wb') as f: f.write(b'PNG')",
            "  os.chmod(out, 0o644)",
            "  return types.SimpleNamespace(returncode=0, stdout='', stderr='')",
            "mod.subprocess.run = fake_shot_run",
            "shot = mod.capture_screenshot({'x': 0, 'y': 0, 'width': 10, 'height': 10}, 'png', require_crop=True)",
            "file_mode = stat.S_IMODE(os.lstat(shot['path']).st_mode)",
            "os.unlink(shot['path'])",
            "os.rmdir(d)",
            "decoy = os.path.join(base, 'decoy')",
            "os.makedirs(decoy)",
            "os.symlink(decoy, d)",
            "symlink_rejected = False",
            "try:",
            "  mod._private_screenshot_dir()",
            "except PermissionError:",
            "  symlink_rejected = True",
            "print(json.dumps({'dir': d, 'dirMode': dir_mode, 'shotPath': shot['path'], 'fileMode': file_mode, 'symlinkRejected': symlink_rejected}))",
          ].join("\n"),
          scriptPath,
          shotSandbox,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const shotRes = JSON.parse(shotOut.trim()) as {
        dir: string;
        dirMode: number;
        shotPath: string;
        fileMode: number;
        symlinkRejected: boolean;
      };
      expect(shotRes.dir).toContain("computer-driver-shots-");
      expect(shotRes.dirMode).toBe(0o700);
      expect(shotRes.shotPath).toMatch(/computer-driver-[0-9a-f]+\.png$/);
      expect(shotRes.fileMode).toBe(0o600);
      expect(shotRes.symlinkRejected).toBe(true);

      // Verify new CUA primitives (hover, drag, windowAction, readClipboard/writeClipboard, captureDisplay),
      // Wayland spectacle/gnome-screenshot fallbacks, 0o600 perms, and PIL-missing fail-open annotation.
      const primOut = execFileSync(
        "python3",
        [
          "-B",
          "-c",
          [
            "import importlib.util, json, os, stat, sys, types",
            "spec = importlib.util.spec_from_file_location('alook_linux_runtime', sys.argv[1])",
            "mod = importlib.util.module_from_spec(spec)",
            "spec.loader.exec_module(mod)",
            ...PY_ATSPI_STUB,
            "btnA = FakeNode('BtnA', states=(2,), bounds=(10, 20, 40, 20))",
            "btnB = FakeNode('BtnB', states=(2,), bounds=(110, 120, 40, 20))",
            "win = FakeNode('WorkWin', pid=888, states=(1, 2), bounds=(0, 0, 800, 600), children=(btnA, btnB))",
            "app = FakeNode('Editor', pid=888, children=(win,))",
            "desktop = FakeNode('desktop', children=(app,))",
            "mod.Atspi = types.SimpleNamespace(StateType=types.SimpleNamespace(ACTIVE=1, ENABLED=2, ICONIFIED=3), CoordType=types.SimpleNamespace(SCREEN=0), Role=types.SimpleNamespace(PASSWORD_TEXT=99), get_desktop=lambda _: desktop)",
            "calls = []",
            "tools = {'xdotool': '/usr/bin/xdotool', 'wmctrl': '/usr/bin/wmctrl', 'xclip': '/usr/bin/xclip', 'import': '/usr/bin/import', 'xrandr': '/usr/bin/xrandr'}",
            "which_fn = lambda name: tools.get(name)",
            "mod.shutil.which = which_fn",
            "mod.PRIMS.shutil.which = which_fn",
            "mod.time.sleep = lambda _: None",
            "def fake_run(cmd, **kwargs):",
            "  calls.append((cmd, kwargs))",
            "  if len(cmd) > 1 and cmd[1] == 'getmouselocation': return types.SimpleNamespace(returncode=0, stdout='X=5\\nY=6\\nWINDOW=555\\n', stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'getwindowpid': return types.SimpleNamespace(returncode=0, stdout='888\\n', stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'getwindowname': return types.SimpleNamespace(returncode=0, stdout='WorkWin\\n', stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'getactivewindow': return types.SimpleNamespace(returncode=0, stdout='444\\n', stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'search':",
            "    if '--onlyvisible' in cmd and state.get('hiddenOnly'): return types.SimpleNamespace(returncode=1, stdout='', stderr='')",
            "    return types.SimpleNamespace(returncode=0, stdout='555\\n', stderr='')",
            "  if cmd[0].endswith('xclip') and '-t' in cmd and 'TARGETS' in cmd:",
            "    return types.SimpleNamespace(returncode=0, stdout='UTF8_STRING\\nx-kde-passwordManagerHint\\n' if state.get('x11Secret') else 'UTF8_STRING\\n', stderr='')",
            "  if cmd[0].endswith('xclip') and '-o' in cmd: return types.SimpleNamespace(returncode=0, stdout='clip-payload', stderr='')",
            "  if cmd[0].endswith('wl-paste') and '--list-types' in cmd:",
            "    return types.SimpleNamespace(returncode=0, stdout='text/plain\\nx-kde-passwordManagerHint\\n' if state.get('wlSecret') else 'text/plain\\n', stderr='')",
            "  if cmd[0].endswith('wl-paste'): return types.SimpleNamespace(returncode=0, stdout='wl-payload', stderr='')",
            "  if cmd[0].endswith('xrandr'): return types.SimpleNamespace(returncode=0, stdout='HDMI-1 connected primary 1920x1080+0+0\\n', stderr='')",
            "  if cmd[0].endswith('grim') and state.get('grimFail'): return types.SimpleNamespace(returncode=1, stdout='', stderr='compositor lacks screencopy')",
            "  if cmd[0].endswith(('import', 'spectacle', 'gnome-screenshot', 'grim')):",
            "    out_p = cmd[-1]",
            "    with open(out_p, 'wb') as f: f.write(b'PNG')",
            "    return types.SimpleNamespace(returncode=0, stdout='', stderr='')",
            "  return types.SimpleNamespace(returncode=0, stdout='', stderr='')",
            "state = {}",
            "mod.subprocess.run = fake_run",
            "mod.PRIMS.subprocess.run = fake_run",
            "os.environ['DISPLAY'] = ':0'; os.environ.pop('WAYLAND_DISPLAY', None)",
            "mod.dispatch({'op': 'getAppState', 'params': {'app': 'Editor', 'noScreenshot': True}})",
            "hov = mod.dispatch({'op': 'action', 'kind': 'hover', 'params': {'app': 'Editor', 'elementIndex': 1, 'waitMs': 50, 'restoreWindow': True, 'noScreenshot': True}})",
            "drg = mod.dispatch({'op': 'action', 'kind': 'drag', 'params': {'app': 'Editor', 'fromElementIndex': 1, 'toElementIndex': 2, 'steps': 3, 'durationMs': 60, 'restoreWindow': True, 'noScreenshot': True}})",
            "drg_bad = mod.dispatch({'op': 'action', 'kind': 'drag', 'params': {'app': 'Editor', 'noScreenshot': True}})",
            "wa_move = mod.dispatch({'op': 'action', 'kind': 'windowAction', 'params': {'app': 'Editor', 'action': 'move', 'x': 50, 'y': 60, 'noScreenshot': True}})",
            "wa_move_bad = mod.dispatch({'op': 'action', 'kind': 'windowAction', 'params': {'app': 'Editor', 'action': 'move', 'noScreenshot': True}})",
            "state['hiddenOnly'] = True",
            "wa_restore_hidden = mod.dispatch({'op': 'action', 'kind': 'windowAction', 'params': {'app': 'Editor', 'action': 'restore', 'noScreenshot': True}})",
            "state['hiddenOnly'] = False",
            "wa_close_denied = mod.dispatch({'op': 'action', 'kind': 'windowAction', 'params': {'app': 'Editor', 'action': 'close'}})",
            "wa_close_ok = mod.dispatch({'op': 'action', 'kind': 'windowAction', 'params': {'app': 'Editor', 'action': 'close', 'allowClose': True}})",
            "clip_r = mod.dispatch({'op': 'readClipboard', 'params': {'maxChars': 4}})",
            "state['x11Secret'] = True",
            "clip_x11_secret = mod.dispatch({'op': 'readClipboard', 'params': {}})",
            "state['x11Secret'] = False",
            "clip_w = mod.dispatch({'op': 'writeClipboard', 'params': {'text': 'hello'}})",
            "disp = mod.dispatch({'op': 'captureDisplay', 'params': {'displayIndex': 0}})",
            "disp_mode = oct(stat.S_IMODE(os.stat(disp['result']['screenshot']['path']).st_mode))",
            "os.unlink(disp['result']['screenshot']['path'])",
            "os.environ['WAYLAND_DISPLAY'] = 'wayland-0'",
            "tools.clear(); tools['grim'] = '/usr/bin/grim'; tools['spectacle'] = '/usr/bin/spectacle'; tools['wl-paste'] = '/usr/bin/wl-paste'",
            "state['grimFail'] = True",
            "wl_perms = mod.dispatch({'op': 'permissions'})",
            "wl_disp_spec = mod.dispatch({'op': 'captureDisplay', 'params': {'displayIndex': 0}})",
            "state['grimFail'] = False",
            "spec_mode = oct(stat.S_IMODE(os.stat(wl_disp_spec['result']['screenshot']['path']).st_mode))",
            "os.unlink(wl_disp_spec['result']['screenshot']['path'])",
            "state['wlSecret'] = True",
            "clip_wl_secret = mod.dispatch({'op': 'readClipboard', 'params': {}})",
            "state['wlSecret'] = False",
            "tools.clear(); tools['gnome-screenshot'] = '/usr/bin/gnome-screenshot'",
            "wl_disp_gnome = mod.dispatch({'op': 'captureDisplay', 'params': {'displayIndex': 0, 'format': 'jpeg'}})",
            "gnome_fmt = wl_disp_gnome['result']['screenshot']['format']",
            "os.unlink(wl_disp_gnome['result']['screenshot']['path'])",
            "wl_hov = mod.dispatch({'op': 'action', 'kind': 'hover', 'params': {'app': 'Editor', 'x': 1, 'y': 2}})",
            "wl_wa = mod.dispatch({'op': 'action', 'kind': 'windowAction', 'params': {'app': 'Editor', 'action': 'minimize'}})",
            "pw_win = FakeNode('Vault', pid=999, states=(1, 2)); pw_app = FakeNode('1Password', pid=999, children=(pw_win,))",
            "desktop._children = (app, pw_app)",
            "blocked_disp = mod.dispatch({'op': 'captureDisplay', 'params': {'displayIndex': 0}})",
            "blocked_clip = mod.dispatch({'op': 'readClipboard', 'params': {}})",
            "sys.modules['PIL'] = None",
            "ann_ok, ann_note = mod.PRIMS.annotate_screenshot_file(sys.argv[1], [{'index': 1, 'bounds': {'x': 0, 'y': 0, 'width': 10, 'height': 10}}], None)",
            "all_captured = all(kw.get('capture_output') or kw.get('stdout') == mod.subprocess.DEVNULL for _, kw in calls)",
            "print(json.dumps({'hovOk': hov['ok'], 'drgOk': drg['ok'], 'drgBad': drg_bad['code'], 'waMoveOk': wa_move['ok'], 'waMoveBad': wa_move_bad['code'], 'waRestoreHidden': wa_restore_hidden['ok'], 'waCloseDenied': wa_close_denied['code'], 'waCloseOk': wa_close_ok['ok'], 'clipR': clip_r['result'], 'clipX11Secret': clip_x11_secret['code'], 'clipWlSecret': clip_wl_secret['code'], 'clipW': clip_w['result'], 'dispMode': disp_mode, 'wlPermsShot': wl_perms['result'][1]['granted'], 'specOk': wl_disp_spec['ok'], 'specMode': spec_mode, 'gnomeOk': wl_disp_gnome['ok'], 'gnomeFmt': gnome_fmt, 'wlHov': wl_hov['code'], 'wlWa': wl_wa['code'], 'blockedDisp': blocked_disp['code'], 'blockedClip': blocked_clip['code'], 'annOk': ann_ok, 'annNote': ann_note, 'hadSpectacle': any(c[0].endswith('spectacle') for c, _ in calls), 'hadGnome': any(c[0].endswith('gnome-screenshot') for c, _ in calls), 'hadMouseUp': any(len(c) > 1 and c[1] == 'mouseup' for c, _ in calls), 'allCaptured': all_captured}))",
          ].join("\n"),
          scriptPath,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const pr = JSON.parse(primOut.trim()) as Record<string, unknown>;
      expect(pr).toEqual({
        hovOk: true,
        drgOk: true,
        drgBad: "invalid_argument",
        waMoveOk: true,
        waMoveBad: "invalid_argument",
        waRestoreHidden: true,
        waCloseDenied: "permission_denied",
        waCloseOk: true,
        clipR: { ok: true, text: "clip", length: 12, truncated: true, empty: false },
        clipX11Secret: "app_blocked",
        clipWlSecret: "app_blocked",
        clipW: { ok: true, length: 5 },
        dispMode: "0o600",
        wlPermsShot: true,
        specOk: true,
        specMode: "0o600",
        gnomeOk: true,
        gnomeFmt: "png",
        wlHov: "unsupported_capability",
        wlWa: "unsupported_capability",
        blockedDisp: "app_blocked",
        blockedClip: "app_blocked",
        annOk: false,
        annNote: "Pillow (PIL) is not installed; saved unannotated screenshot.",
        hadSpectacle: true,
        hadGnome: true,
        hadMouseUp: true,
        allCaptured: true,
      });

      // Track C isolation hardening: bounds containment, X11 topmost hit-test (_NET_CLIENT_LIST_STACKING & getmouselocation),
      // removal of scrot full-screen fallback, and blocked-window capture overlap + TOCTOU unlink.
      const secSandbox = mkdtempSync(join(tmpdir(), "linux-sec-iso-"));
      tempDirs.push(secSandbox);
      const isoOut = execFileSync(
        "python3",
        [
          "-B",
          "-c",
          [
            "import importlib.util, json, os, sys, types",
            "spec = importlib.util.spec_from_file_location('alook_linux_runtime', sys.argv[1])",
            "mod = importlib.util.module_from_spec(spec)",
            "spec.loader.exec_module(mod)",
            "mod.tempfile.gettempdir = lambda: sys.argv[2]",
            "mod.time.sleep = lambda _: None",
            ...PY_ATSPI_STUB,
            "win = FakeNode('EditorWin', pid=888, states=(1, 2, 4), bounds=(100, 200, 400, 300), children=())",
            "app = FakeNode('Editor', pid=888, children=(win,))",
            "desktop = FakeNode('desktop', children=(app,))",
            "mod.Atspi = types.SimpleNamespace(StateType=types.SimpleNamespace(ACTIVE=1, ENABLED=2, ICONIFIED=3, SHOWING=4), CoordType=types.SimpleNamespace(SCREEN=0), Role=types.SimpleNamespace(PASSWORD_TEXT=99), get_desktop=lambda _: desktop)",
            "os.environ['DISPLAY'] = ':0'; os.environ.pop('WAYLAND_DISPLAY', None)",
            "tools = {'xdotool': '/usr/bin/xdotool', 'xprop': '/usr/bin/xprop', 'import': '/usr/bin/import'}",
            "which_fn = lambda name: tools.get(name)",
            "mod.shutil.which = which_fn",
            "mod.PRIMS.shutil.which = which_fn",
            "calls = []",
            "stack_cfg = {'wids': '0x100, 0x200', 'cur_desk': '0', 'props': {}, 'geoms': {}, 'mouse_win': '256', 'win_pid': '888', 'win_class': 'Editor', 'win_name': 'EditorWin', 'toctou_popup': False, 'restore_bounds': None}",
            "created_shots = []",
            "def fake_run(cmd, **kw):",
            "  calls.append(cmd)",
            "  if cmd[0].endswith('xprop') and '-root' in cmd:",
            "    if '_NET_CURRENT_DESKTOP' in cmd: return types.SimpleNamespace(returncode=0, stdout=f'_NET_CURRENT_DESKTOP(CARDINAL) = {stack_cfg[\"cur_desk\"]}\\n', stderr='')",
            "    return types.SimpleNamespace(returncode=0, stdout=f'_NET_CLIENT_LIST_STACKING(WINDOW): window id # {stack_cfg[\"wids\"]}\\n', stderr='')",
            "  if cmd[0].endswith('xprop') and '-id' in cmd:",
            "    wid_key = cmd[2]",
            "    if wid_key.isdigit(): wid_key = hex(int(wid_key))",
            "    return types.SimpleNamespace(returncode=0, stdout=stack_cfg['props'].get(wid_key, ''), stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'getwindowgeometry':",
            "    return types.SimpleNamespace(returncode=0, stdout=stack_cfg['geoms'].get(cmd[-1], ''), stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'getmouselocation':",
            "    return types.SimpleNamespace(returncode=0, stdout=f'X=10\\nY=20\\nWINDOW={stack_cfg[\"mouse_win\"]}\\n', stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'getwindowpid':",
            "    return types.SimpleNamespace(returncode=0, stdout=stack_cfg['win_pid'] + '\\n', stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'getwindowclassname':",
            "    return types.SimpleNamespace(returncode=0, stdout=stack_cfg['win_class'] + '\\n', stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'getwindowname':",
            "    return types.SimpleNamespace(returncode=0, stdout=stack_cfg['win_name'] + '\\n', stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'search':",
            "    return types.SimpleNamespace(returncode=0, stdout='256\\n', stderr='')",
            "  if len(cmd) > 1 and cmd[1] == 'windowactivate':",
            "    if stack_cfg['restore_bounds']:",
            "      win._bounds = stack_cfg['restore_bounds']",
            "      win._states = (1, 2, 4)",
            "    return types.SimpleNamespace(returncode=0, stdout='', stderr='')",
            "  if cmd[0].endswith(('import', 'grim', 'scrot')):",
            "    out_p = cmd[-1]",
            "    with open(out_p, 'wb') as f: f.write(b'PNG')",
            "    created_shots.append((cmd, out_p))",
            "    if stack_cfg['toctou_popup']:",
            "      pw_w = FakeNode('Vault', pid=999, states=(2, 4), bounds=(150, 250, 100, 100))",
            "      desktop._children = (app, FakeNode('1Password', pid=999, children=(pw_w,)))",
            "    return types.SimpleNamespace(returncode=0, stdout='', stderr='')",
            "  return types.SimpleNamespace(returncode=0, stdout='', stderr='')",
            "mod.subprocess.run = fake_run",
            "mod.PRIMS.subprocess.run = fake_run",
            // 1) Bounds containment rejects OOB click/scroll/hover/drag without sending pointer events
            "calls.clear()",
            "oob_click = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 50, 'y': 250, 'noScreenshot': True}})",
            "oob_scroll = mod.dispatch({'op': 'action', 'kind': 'scroll', 'params': {'app': 'Editor', 'direction': 'down', 'x': 500, 'y': 250, 'noScreenshot': True}})",
            "oob_hover = mod.dispatch({'op': 'action', 'kind': 'hover', 'params': {'app': 'Editor', 'x': 200, 'y': 500, 'noScreenshot': True}})",
            "oob_drag_end = mod.dispatch({'op': 'action', 'kind': 'drag', 'params': {'app': 'Editor', 'fromX': 150, 'fromY': 250, 'toX': 600, 'toY': 300, 'noScreenshot': True}})",
            "oob_sent_pointer = any(len(c) > 1 and c[1] in ('mousemove', 'click', 'mousedown') for c in calls)",
            // 2) xprop _NET_CLIENT_LIST_STACKING hit-test: 0x200 on top of 0x100 (matching WM_CLASS, NOT title!)
            "stack_cfg['geoms'] = {'256': 'X=100\\nY=200\\nWIDTH=400\\nHEIGHT=300\\n', '512': 'X=150\\nY=250\\nWIDTH=200\\nHEIGHT=200\\n', '768': 'X=200\\nY=480\\nWIDTH=180\\nHEIGHT=120\\n'}",
            "stack_cfg['props'] = {'0x100': '_NET_WM_DESKTOP(CARDINAL) = 0\\n_NET_WM_PID(CARDINAL) = 888\\nWM_CLASS(STRING) = \"editor\", \"Editor\"\\n', '0x200': '_NET_WM_DESKTOP(CARDINAL) = 0\\n_NET_WM_PID(CARDINAL) = 999\\nWM_CLASS(STRING) = \"1password\", \"1Password\"\\n'}",
            "calls.clear()",
            "hit_1p = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 200, 'y': 300, 'noScreenshot': True}})",
            "stack_cfg['props']['0x200'] = '_NET_WM_DESKTOP(CARDINAL) = 0\\n_NET_WM_PID(CARDINAL) = 998\\nWM_CLASS(STRING) = \"polkit-gnome-authentication-agent\"\\n'",
            "hit_polkit = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 200, 'y': 300, 'noScreenshot': True}})",
            "stack_cfg['props']['0x200'] = '_NET_WM_DESKTOP(CARDINAL) = 0\\n_NET_WM_PID(CARDINAL) = 777\\nWM_CLASS(STRING) = \"terminal\", \"Terminal\"\\n'",
            "hit_foreign = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 200, 'y': 300, 'noScreenshot': True}})",
            "occluded_sent_click = any(len(c) > 1 and 'click' in c for c in calls)",
            // Hidden foreign window AND foreign window on OTHER virtual desktop are skipped; sticky desktop still checked
            "stack_cfg['props']['0x200'] = '_NET_WM_STATE(ATOM) = _NET_WM_STATE_HIDDEN\\n_NET_WM_PID(CARDINAL) = 777\\nWM_CLASS(STRING) = \"terminal\"\\n'",
            "hit_hidden_ok = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 200, 'y': 300, 'noScreenshot': True}})",
            "stack_cfg['props']['0x200'] = '_NET_WM_DESKTOP(CARDINAL) = 1\\n_NET_WM_PID(CARDINAL) = 777\\nWM_CLASS(STRING) = \"terminal\"\\n'",
            "hit_other_desktop_ok = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 200, 'y': 300, 'noScreenshot': True}})",
            "stack_cfg['props']['0x200'] = '_NET_WM_DESKTOP(CARDINAL) = 4294967295\\n_NET_WM_PID(CARDINAL) = 777\\nWM_CLASS(STRING) = \"terminal\"\\n'",
            "hit_sticky_blocked = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 200, 'y': 300, 'noScreenshot': True}})",
            // Browser tab titled '1Password docs' (WM_NAME only, WM_CLASS='chromium') is NOT false-positive blocked!
            "stack_cfg['wids'] = '0x100'",
            "stack_cfg['props']['0x100'] = '_NET_WM_DESKTOP(CARDINAL) = 0\\n_NET_WM_PID(CARDINAL) = 888\\nWM_NAME(STRING) = \"1Password docs - Chromium\"\\nWM_CLASS(STRING) = \"chromium\", \"Chromium\"\\n'",
            "stack_cfg['win_name'] = '1Password docs - Chromium'; stack_cfg['win_class'] = 'Chromium'; stack_cfg['win_pid'] = '888'; stack_cfg['mouse_win'] = '256'",
            "hit_title_1p_docs_ok = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 200, 'y': 300, 'noScreenshot': True}})",
            // Override-redirect 1Password Quick Access overlay (NOT in _NET_CLIENT_LIST_STACKING) caught by probe_cursor!
            "stack_cfg['mouse_win'] = '999'; stack_cfg['win_pid'] = '999'; stack_cfg['props']['0x3e7'] = 'WM_CLASS(STRING) = \"1password\", \"1Password\"\\n'",
            "calls.clear()",
            "hit_override_redirect = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 200, 'y': 300, 'noScreenshot': True}})",
            "override_redirect_clicked = any(len(c) > 1 and 'click' in c for c in calls)",
            // Same-PID popup/menu extending outside main window bounds (y=540 > 500) is ALLOWED!
            "stack_cfg['wids'] = '0x100, 0x300'; stack_cfg['props']['0x300'] = '_NET_WM_DESKTOP(CARDINAL) = 0\\n_NET_WM_PID(CARDINAL) = 888\\nWM_CLASS(STRING) = \"editor\", \"Editor\"\\n'",
            "stack_cfg['mouse_win'] = '768'; stack_cfg['win_pid'] = '888'; stack_cfg['win_class'] = 'Editor'",
            "hit_same_pid_popup_out = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 250, 'y': 540, 'noScreenshot': True}})",
            // 3) Fallback hit-test via getmouselocation + getwindowpid when xprop unavailable
            "del tools['xprop']",
            "stack_cfg['mouse_win'] = '512'; stack_cfg['win_pid'] = '777'; stack_cfg['win_class'] = 'Terminal'",
            "calls.clear()",
            "fb_foreign = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 200, 'y': 300, 'noScreenshot': True}})",
            "fb_foreign_clicked = any(len(c) > 1 and 'click' in c for c in calls)",
            "stack_cfg['mouse_win'] = '0'",
            "fb_missing_win = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 200, 'y': 300, 'noScreenshot': True}})",
            "stack_cfg['mouse_win'] = '512'; stack_cfg['win_pid'] = '999'; stack_cfg['win_class'] = 'KeePassXC'",
            "fb_blocked = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 200, 'y': 300, 'noScreenshot': True}})",
            // 4) scrot fallback completely removed
            "del tools['import']; tools['scrot'] = '/usr/bin/scrot'",
            "calls.clear()",
            "perms_scrot_only = mod.dispatch({'op': 'permissions'})",
            "shot_scrot_only = mod.capture_screenshot({'x': 100, 'y': 200, 'width': 400, 'height': 300}, 'png', desktop=desktop, require_crop=True)",
            "scrot_invoked = any(c[0].endswith('scrot') for c in calls)",
            // 5) Blocked-window capture: 0x0 tray, non-SHOWING, z-order behind target, overlapping above, disjoint, negative-origin clamp, TOCTOU, post-action receipt!
            "del tools['scrot']; tools['import'] = '/usr/bin/import'; tools['xprop'] = '/usr/bin/xprop'",
            "stack_cfg['wids'] = '0x100, 0x200'; stack_cfg['props'] = {'0x100': '_NET_WM_DESKTOP(CARDINAL) = 0\\n_NET_WM_PID(CARDINAL) = 888\\n', '0x200': '_NET_WM_DESKTOP(CARDINAL) = 0\\n_NET_WM_PID(CARDINAL) = 999\\n'}",
            "pw_overlap = FakeNode('Vault', pid=999, states=(2, 4), bounds=(300, 300, 200, 200))",
            "desktop._children = (app, FakeNode('1Password', pid=999, children=(pw_overlap,)))",
            "calls.clear()",
            "obs_overlap_1p = mod.dispatch({'op': 'getAppState', 'params': {'app': 'Editor'}})",
            "import_on_overlap = any(c[0].endswith('import') for c in calls)",
            // 1Password strictly BEHIND Editor in _NET_CLIENT_LIST_STACKING -> NOT false-positive blocked!
            "stack_cfg['wids'] = '0x200, 0x100'",
            "obs_behind_1p_ok = mod.dispatch({'op': 'getAppState', 'params': {'app': 'Editor'}})",
            "if obs_behind_1p_ok['ok'] and obs_behind_1p_ok['result']['screenshot'].get('path'): os.unlink(obs_behind_1p_ok['result']['screenshot']['path'])",
            // Multi-window interleave [Firefox A (0x100), 1Password (0x200), Firefox B (0x300)]: capturing A MUST block!
            "stack_cfg['wids'] = '0x100, 0x200, 0x300'",
            "stack_cfg['props'] = {'0x100': '_NET_WM_DESKTOP(CARDINAL) = 0\\n_NET_WM_PID(CARDINAL) = 888\\n', '0x200': '_NET_WM_DESKTOP(CARDINAL) = 0\\n_NET_WM_PID(CARDINAL) = 999\\n', '0x300': '_NET_WM_DESKTOP(CARDINAL) = 0\\n_NET_WM_PID(CARDINAL) = 888\\n'}",
            "obs_interleave_win_a = mod.dispatch({'op': 'getAppState', 'params': {'app': 'Editor'}})",
            "shot_interleave_no_wid = mod.capture_screenshot({'x': 100, 'y': 200, 'width': 400, 'height': 300}, 'png', desktop=desktop, require_crop=True, target_pid=888)",
            "shot_interleave_win_b = mod.capture_screenshot({'x': 100, 'y': 200, 'width': 400, 'height': 300}, 'png', desktop=desktop, require_crop=True, target_pid=888, target_wid='0x300')",
            "if shot_interleave_win_b.get('path'): os.unlink(shot_interleave_win_b['path'])",
            "shot_interleave_unknown_wid = mod.capture_screenshot({'x': 100, 'y': 200, 'width': 400, 'height': 300}, 'png', desktop=desktop, require_crop=True, target_pid=888, target_wid='0x999')",
            // 0x0 tray helper (bounds=None) and non-SHOWING blocked windows -> NOT false-positive blocked!
            "stack_cfg['wids'] = '0x100, 0x200'",
            "pw_tray = FakeNode('Tray', pid=999, states=(2, 4), bounds=None)",
            "pw_hidden_showing = FakeNode('HiddenVault', pid=999, states=(2,), bounds=(300, 300, 200, 200))",
            "desktop._children = (app, FakeNode('1Password', pid=999, children=(pw_tray, pw_hidden_showing)))",
            "obs_tray_hidden_ok = mod.dispatch({'op': 'getAppState', 'params': {'app': 'Editor'}})",
            "if obs_tray_hidden_ok['ok'] and obs_tray_hidden_ok['result']['screenshot'].get('path'): os.unlink(obs_tray_hidden_ok['result']['screenshot']['path'])",
            "pol_overlap = FakeNode('Auth', pid=998, states=(2, 4), bounds=(300, 300, 200, 200))",
            "desktop._children = (app, FakeNode('polkit', pid=998, children=(pol_overlap,)))",
            "obs_overlap_polkit = mod.dispatch({'op': 'getAppState', 'params': {'app': 'Editor'}})",
            "pw_disjoint = FakeNode('Vault', pid=999, states=(2, 4), bounds=(600, 600, 200, 200))",
            "desktop._children = (app, FakeNode('1Password', pid=999, children=(pw_disjoint,)))",
            "obs_disjoint_ok = mod.dispatch({'op': 'getAppState', 'params': {'app': 'Editor'}})",
            "if obs_disjoint_ok['ok'] and obs_disjoint_ok['result']['screenshot'].get('path'): os.unlink(obs_disjoint_ok['result']['screenshot']['path'])",
            // Negative-origin multi-monitor window clamped to (0, 0, 350x280)
            "desktop._children = (app,); created_shots.clear()",
            "neg_shot = mod.capture_screenshot({'x': -50, 'y': -20, 'width': 400, 'height': 300}, 'png', desktop=desktop, require_crop=True)",
            "neg_crop_arg = created_shots[-1][0][created_shots[-1][0].index('-crop') + 1] if created_shots else ''",
            "if neg_shot.get('path'): os.unlink(neg_shot['path'])",
            // TOCTOU race: 1Password pops up during direct observe -> file unlinked and app_blocked returned
            "desktop._children = (app,); created_shots.clear(); stack_cfg['toctou_popup'] = True",
            "obs_toctou = mod.dispatch({'op': 'getAppState', 'params': {'app': 'Editor'}})",
            "toctou_file_removed = len(created_shots) == 1 and not os.path.exists(created_shots[0][1])",
            // Post-action observe: click ALREADY delivered -> 1Password pops up during post-action capture -> receipt PRESERVED!
            "desktop._children = (app,); created_shots.clear(); stack_cfg['toctou_popup'] = True",
            "stack_cfg['wids'] = '0x100'; stack_cfg['props']['0x100'] = '_NET_WM_DESKTOP(CARDINAL) = 0\\n_NET_WM_PID(CARDINAL) = 888\\nWM_CLASS(STRING) = \"editor\"\\n'",
            "stack_cfg['mouse_win'] = '256'; stack_cfg['win_pid'] = '888'; stack_cfg['win_class'] = 'Editor'",
            "post_act_blocked = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 200, 'y': 300}})",
            "post_act_file_removed = len(created_shots) == 1 and not os.path.exists(created_shots[0][1])",
            // Minimized window + restoreWindow: True refreshes win_meta after windowactivate instead of failing pre-activation!
            "desktop._children = (app,); stack_cfg['toctou_popup'] = False",
            "win._bounds = None; win._states = (2, 3); stack_cfg['restore_bounds'] = (100, 200, 400, 300)",
            "minimized_restore_ok = mod.dispatch({'op': 'action', 'kind': 'click', 'params': {'app': 'Editor', 'x': 200, 'y': 300, 'restoreWindow': True, 'noScreenshot': True}})",
            "stack_cfg['restore_bounds'] = None",
            // Wayland require_crop=True & permissions aligned with grim!
            "os.environ['WAYLAND_DISPLAY'] = 'wayland-0'",
            "tools.clear(); tools['spectacle'] = '/usr/bin/spectacle'; tools['gnome-screenshot'] = '/usr/bin/gnome-screenshot'",
            "wl_perms_no_grim = mod.dispatch({'op': 'permissions'})",
            "wl_win_shot = mod.capture_screenshot({'x': 100, 'y': 200, 'width': 400, 'height': 300}, 'png', desktop=desktop, require_crop=True)",
            // P0-1: launch_app_safely hardening (symlink to keepassxc/pinentry, traversal, non-exec, post-spawn kill, valid exec)
            "bin_dir = os.path.join(sys.argv[2], 'bins'); os.makedirs(bin_dir, exist_ok=True)",
            "kp_bin = os.path.join(bin_dir, 'keepassxc'); open(kp_bin, 'w').write('#!/bin/sh\\nexit 0\\n'); os.chmod(kp_bin, 0o755)",
            "pin_bin = os.path.join(bin_dir, 'pinentry'); open(pin_bin, 'w').write('#!/bin/sh\\nexit 0\\n'); os.chmod(pin_bin, 0o755)",
            "safe_bin = os.path.join(bin_dir, 'safe-editor'); open(safe_bin, 'w').write('#!/bin/sh\\nexit 0\\n'); os.chmod(safe_bin, 0o755)",
            "noexec_file = os.path.join(bin_dir, 'plain.txt'); open(noexec_file, 'w').write('hi'); os.chmod(noexec_file, 0o644)",
            "sym_kp = os.path.join(bin_dir, 'calc'); os.symlink(kp_bin, sym_kp)",
            "sym_pin = os.path.join(bin_dir, 'ask'); os.symlink(pin_bin, sym_pin)",
            "popen_calls = []",
            "class FakeProc:",
            "  def __init__(self, pid): self.pid, self.killed = pid, False",
            "  def wait(self): return 0",
            "  def kill(self): self.killed = True",
            "last_proc = [None]",
            "def fake_popen(argv, **kw):",
            "  popen_calls.append(argv)",
            "  p = FakeProc(43210); last_proc[0] = p; return p",
            "mod.subprocess.Popen = fake_popen",
            "la_sym_kp = mod.dispatch({'op': 'launchApp', 'params': {'app': sym_kp}})",
            "la_sym_pin = mod.dispatch({'op': 'launchApp', 'params': {'app': sym_pin}})",
            "la_trav = mod.dispatch({'op': 'launchApp', 'params': {'app': '../evil'}})",
            "la_rel = mod.dispatch({'op': 'launchApp', 'params': {'app': './safe-editor'}})",
            "la_ctrl = mod.dispatch({'op': 'launchApp', 'params': {'app': 'safe\\u200beditor'}})",
            "la_noexec = mod.dispatch({'op': 'launchApp', 'params': {'app': noexec_file}})",
            "popen_before_safe = len(popen_calls)",
            // Post-spawn /proc/<pid>/comm -> keepassxc kills spawned process!
            "orig_comm = mod.PRIMS._read_proc_comm; orig_exe = mod.PRIMS._read_proc_exe",
            "mod.PRIMS._read_proc_comm = lambda pid: 'keepassxc' if pid == 43210 else ''",
            "mod.PRIMS._read_proc_exe = lambda pid: ''",
            "la_postspawn_blocked = mod.dispatch({'op': 'launchApp', 'params': {'app': safe_bin}})",
            "la_postspawn_killed = bool(last_proc[0] and last_proc[0].killed)",
            "mod.PRIMS._read_proc_comm = lambda pid: 'safe-editor' if pid == 43210 else ''",
            "mod.PRIMS._read_proc_exe = lambda pid: safe_bin if pid == 43210 else ''",
            "la_safe_ok = mod.dispatch({'op': 'launchApp', 'params': {'app': safe_bin}})",
            "mod.PRIMS._read_proc_comm = orig_comm; mod.PRIMS._read_proc_exe = orig_exe",
            "print(json.dumps({'oobClick': oob_click['code'], 'oobScroll': oob_scroll['code'], 'oobHover': oob_hover['code'], 'oobDragEnd': oob_drag_end['code'], 'oobSentPointer': oob_sent_pointer, 'hit1p': hit_1p['code'], 'hitPolkit': hit_polkit['code'], 'hitForeign': hit_foreign['code'], 'occludedSentClick': occluded_sent_click, 'hitHiddenOk': hit_hidden_ok['ok'], 'hitOtherDesktopOk': hit_other_desktop_ok['ok'], 'hitStickyBlocked': hit_sticky_blocked['code'], 'hitTitle1pDocsOk': hit_title_1p_docs_ok['ok'], 'hitOverrideRedirect': hit_override_redirect['code'], 'overrideRedirectClicked': override_redirect_clicked, 'hitSamePidPopupOut': hit_same_pid_popup_out['ok'], 'fbForeign': fb_foreign['code'], 'fbForeignClicked': fb_foreign_clicked, 'fbMissingWin': fb_missing_win['code'], 'fbBlocked': fb_blocked['code'], 'permsScrotShot': perms_scrot_only['result'][1]['granted'], 'shotScrotErr': bool(shot_scrot_only.get('error')), 'scrotInvoked': scrot_invoked, 'obsOverlap1p': obs_overlap_1p['code'], 'importOnOverlap': import_on_overlap, 'obsBehind1pOk': obs_behind_1p_ok['ok'], 'obsInterleaveWinA': obs_interleave_win_a['code'], 'shotInterleaveNoWid': shot_interleave_no_wid.get('code'), 'shotInterleaveWinBOk': not shot_interleave_win_b.get('error'), 'shotInterleaveUnknownWid': shot_interleave_unknown_wid.get('code'), 'obsTrayHiddenOk': obs_tray_hidden_ok['ok'], 'obsOverlapPolkit': obs_overlap_polkit['code'], 'obsDisjointOk': obs_disjoint_ok['ok'], 'negCropArg': neg_crop_arg, 'obsToctou': obs_toctou['code'], 'toctouFileRemoved': toctou_file_removed, 'postActOk': post_act_blocked['ok'], 'postActAction': post_act_blocked.get('result', {}).get('action'), 'postActShotCode': post_act_blocked.get('result', {}).get('snapshot', {}).get('screenshot', {}).get('code'), 'postActShotPath': post_act_blocked.get('result', {}).get('snapshot', {}).get('screenshot', {}).get('path'), 'postActFileRemoved': post_act_file_removed, 'minimizedRestoreOk': minimized_restore_ok['ok'], 'wlPermsNoGrim': wl_perms_no_grim['result'][1]['granted'], 'wlWinShotErr': bool(wl_win_shot.get('error')), 'laSymKp': la_sym_kp['code'], 'laSymPin': la_sym_pin['code'], 'laTrav': la_trav['code'], 'laRel': la_rel['code'], 'laCtrl': la_ctrl['code'], 'laNoexec': la_noexec['code'], 'popenBeforeSafe': popen_before_safe, 'laPostspawnBlocked': la_postspawn_blocked['code'], 'laPostspawnKilled': la_postspawn_killed, 'laSafeOk': la_safe_ok['ok']}))",
          ].join("\n"),
          scriptPath,
          secSandbox,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      expect(JSON.parse(isoOut.trim())).toEqual({
        oobClick: "invalid_argument",
        oobScroll: "invalid_argument",
        oobHover: "invalid_argument",
        oobDragEnd: "invalid_argument",
        oobSentPointer: false,
        hit1p: "app_blocked",
        hitPolkit: "security_prompt_blocked",
        hitForeign: "window_not_focused",
        occludedSentClick: false,
        hitHiddenOk: true,
        hitOtherDesktopOk: true,
        hitStickyBlocked: "window_not_focused",
        hitTitle1pDocsOk: true,
        hitOverrideRedirect: "app_blocked",
        overrideRedirectClicked: false,
        hitSamePidPopupOut: true,
        fbForeign: "window_not_focused",
        fbForeignClicked: false,
        fbMissingWin: "window_not_focused",
        fbBlocked: "app_blocked",
        permsScrotShot: false,
        shotScrotErr: true,
        scrotInvoked: false,
        obsOverlap1p: "app_blocked",
        importOnOverlap: false,
        obsBehind1pOk: true,
        obsInterleaveWinA: "app_blocked",
        shotInterleaveNoWid: "app_blocked",
        shotInterleaveWinBOk: true,
        shotInterleaveUnknownWid: "app_blocked",
        obsTrayHiddenOk: true,
        obsOverlapPolkit: "security_prompt_blocked",
        obsDisjointOk: true,
        negCropArg: "350x280+0+0",
        obsToctou: "app_blocked",
        toctouFileRemoved: true,
        postActOk: true,
        postActAction: "click",
        postActShotCode: "app_blocked",
        postActShotPath: "",
        postActFileRemoved: true,
        minimizedRestoreOk: true,
        wlPermsNoGrim: false,
        wlWinShotErr: true,
        laSymKp: "app_blocked",
        laSymPin: "security_prompt_blocked",
        laTrav: "invalid_argument",
        laRel: "invalid_argument",
        laCtrl: "invalid_argument",
        laNoexec: "permission_denied",
        popenBeforeSafe: 0,
        laPostspawnBlocked: "app_blocked",
        laPostspawnKilled: true,
        laSafeOk: true,
      });
    }
  });

  it("builds python3 -E -u --serve spawn spec with optional PYTHON3_PATH override", async () => {
    const spec = buildLinuxHelperSpawnSpec();
    expect(spec.command).toBe("python3");
    expect(spec.args.slice(0, 2)).toEqual(["-E", "-u"]);
    expect(spec.args[3]).toBe("--serve");
    expect(resolveLinuxPythonCommand({ PYTHON3_PATH: "/usr/bin/python3.12" })).toBe("/usr/bin/python3.12");

    let capturedArgs: readonly string[] = [];
    const provider = createLinuxComputerProviderWithHooks(
      { env: { DISPLAY: ":0" } },
      {
        hostFactory: (opts) => {
          capturedArgs = opts.args ?? [];
          return {
            call: async () => ({ ok: true, result: [] }),
            dispose: async () => undefined,
          } as never;
        },
      },
    );
    await provider.listApps();
    expect(capturedArgs.slice(0, 2)).toEqual(["-E", "-u"]);
    expect(capturedArgs[3]).toBe("--serve");
    await provider.dispose();
  });

  it("handles NDJSON protocol, Wayland refusal, read-only replay, and non-replay on mutation crash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "linux-provider-state-"));
    tempDirs.push(dir);
    const marker = join(dir, "crashed-once.flag");

    const helperScript = writeMockHelper(`
import { existsSync, writeFileSync } from "node:fs";
import readline from "node:readline";
const marker = ${JSON.stringify(marker)};
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.op === "permissions") {
    process.stdout.write(JSON.stringify({ ok: true, result: [
      { id: "accessibility", granted: true, status: "granted" },
      { id: "screenshots", granted: false, status: "denied", hint: "Install grim." },
    ] }) + "\\n");
    return;
  }
  if (req.op === "listApps") {
    if (!existsSync(marker)) {
      writeFileSync(marker, "1");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ ok: true, result: [
      { id: "gedit:202", name: "gedit", pid: 202, active: true },
    ] }) + "\\n");
    return;
  }
  if (req.op === "getAppState") {
    process.stdout.write(JSON.stringify({ ok: true, result: {
      id: "linux-1",
      app: { id: "gedit:202", name: "gedit", pid: 202, active: true },
      window: { id: "atspi:202:0", index: 0, title: "Document 1", appPid: 202, focused: true },
      treeText: '0 frame "Document 1"\\n\\t1 push_button "Save"',
      elementCount: 2,
      screenshot: { path: "", format: "png", error: "grim not installed" },
    } }) + "\\n");
    return;
  }
  if (req.op === "action" && req.kind === "pressKey") {
    process.stdout.write(JSON.stringify({
      ok: false,
      code: "unsupported_capability",
      error: "Synthetic pressKey is not supported on Wayland.",
      hint: "Use semantic element actions instead.",
    }) + "\\n");
    return;
  }
  if (req.op === "action" && req.kind === "click") {
    if (req.params?.elementIndex === 99) process.exit(2);
    process.stdout.write(JSON.stringify({ ok: true, result: {
      action: "click",
      effect: "confirmed",
      delivery: "background",
      route: "accessibility",
      evidence: "atspi_action:click",
      verified: true,
      snapshot: {
        id: "linux-2",
        app: { id: "gedit:202", name: "gedit", pid: 202, active: true },
        window: { id: "atspi:202:0", index: 0, title: "Document 1", appPid: 202, focused: true },
        treeText: '0 frame "Document 1"\\n\\t1 push_button "Save"',
        elementCount: 2,
      },
    } }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ ok: false, code: "invalid_argument", error: "unexpected" }) + "\\n");
});
`);

    const provider = createLinuxComputerProviderWithHooks(
      { env: { WAYLAND_DISPLAY: "wayland-0" }, idleTimeoutMs: 60_000 },
      { resolveSpawn: () => ({ command: process.execPath, args: [helperScript], helperPath: helperScript }) },
    );

    try {
      expect(provider.capabilities().actions.pressKey).toBe(false);
      const perms = await provider.permissions();
      expect(perms[0]?.granted).toBe(true);
      expect(perms[1]?.granted).toBe(false);

      // Read-only op replays cleanly across first helper crash.
      expect(await provider.listApps()).toEqual([{ id: "gedit:202", name: "gedit", pid: 202, active: true }]);

      // Screenshot unavailability still returns full accessibility tree.
      const snap = await provider.getAppState({ app: "gedit" });
      expect(snap.treeText).toContain('push_button "Save"');
      expect(snap.screenshot?.error).toBe("grim not installed");

      // Wayland synthetic action honestly fails with unsupported_capability.
      await expect(provider.action("pressKey", { app: "gedit", key: "Return" })).rejects.toMatchObject({
        code: "unsupported_capability",
        hint: "Use semantic element actions instead.",
      });

      // Semantic background click succeeds.
      const click = await provider.action("click", { app: "gedit", elementIndex: 1 });
      expect(click.delivery).toBe("background");
      expect(click.route).toBe("accessibility");
      expect(click.effect).toBe("confirmed");

      // Mutation NEVER replays on crash.
      await expect(provider.action("click", { app: "gedit", elementIndex: 99 })).rejects.toBeInstanceOf(ComputerError);
    } finally {
      await provider.dispose();
    }
  });

  it("reports permissions unavailable cleanly when configured helper path is missing", async () => {
    const provider = createLinuxComputerProvider({ helperPaths: { linux: "/nonexistent/runtime.py" } });
    expect(provider.helperPath?.()).toBeUndefined();
    const perms = await provider.permissions();
    expect(perms.every((p) => !p.granted && p.status === "unsupported")).toBe(true);
    await expect(provider.listApps()).rejects.toMatchObject({ code: "helper_unavailable" });
    await provider.dispose();
  });
});

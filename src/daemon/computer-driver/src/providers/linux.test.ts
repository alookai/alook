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
    expect(waylandCaps.actions.secondaryAction).toBe(false);

    const scriptPath = resolveLinuxHelperScriptPath();
    expect(scriptPath.replaceAll("\\", "/")).toMatch(/assets\/linux\/runtime\.py$/);
    const source = readFileSync(scriptPath, "utf8");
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
            "rejected = {k: mod.to_xdotool_key(k) for k in ['--delay', '-x', 'ctrl+--delay', '+ctrl+q', 'ctrl++q', 'unknownkey']}",
            "for i in range(40): mod.cache_window_nodes(f'w:{i}', [i])",
            // Fake AT-SPI2 desktop with 1 broken app (throws RuntimeError) + 1 healthy app with 1 button at (200, 300 40x20)
            "class FakeState:",
            "  def __init__(self, states): self.states = set(states)",
            "  def contains(self, s): return s in self.states",
            "class FakeComp:",
            "  def __init__(self, x, y, w, h): self.x, self.y, self.w, self.h = x, y, w, h",
            "  def get_extents(self, _): return types.SimpleNamespace(x=self.x, y=self.y, width=self.w, height=self.h)",
            "class FakeNode:",
            "  def __init__(self, name, pid=0, states=(), bounds=None, children=(), role='push_button', boom=False):",
            "    self._name, self._pid, self._states, self._bounds, self._children, self._role, self._boom = name, pid, states, bounds, children, role, boom",
            "  def get_name(self):",
            "    if self._boom: raise RuntimeError('GLib.GError: hung app')",
            "    return self._name",
            "  def get_process_id(self): return self._pid",
            "  def get_state_set(self): return FakeState(self._states)",
            "  def get_component_iface(self): return FakeComp(*self._bounds) if self._bounds else None",
            "  def get_child_count(self): return len(self._children)",
            "  def get_child_at_index(self, i): return self._children[i]",
            "  def get_role(self): return self._role",
            "  def get_role_name(self): return self._role",
            "  def get_text_iface(self): return None",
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

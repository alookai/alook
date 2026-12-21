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
    expect(source).toContain("polkit-gnome-authentication-agent");
    expect(source).toContain("WAYLAND_DISPLAY");
    expect(source).toContain("xdotool");
    expect(source).toContain("Atspi.init()");
    expect(source).toContain("Atspi.set_timeout(1500, 3000)");
    expect(source).toContain("WALK_DEADLINE_SECONDS = 8.0");
    expect(source).toContain("time.monotonic()");
    expect(source).toContain("MAX_CACHED_WINDOWS = 32");
    expect(source).toContain("collections.OrderedDict()");
    expect(source).toContain("time.sleep(0.025)");
    expect(source).toMatch(/kind == "scroll"[\s\S]*?mousemove/);

    if (process.platform !== "win32") {
      const compileDir = mkdtempSync(join(tmpdir(), "linux-pycompile-"));
      tempDirs.push(compileDir);
      execFileSync(
        "python3",
        ["-B", "-c", "import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)", scriptPath, join(compileDir, "runtime.pyc")],
        { stdio: "pipe" },
      );

      // Verify X11 KeySym translation and 32-window LRU eviction directly in Python.
      const out = execFileSync(
        "python3",
        [
          "-B",
          "-c",
          [
            "import importlib.util, json, sys",
            "spec = importlib.util.spec_from_file_location('alook_linux_runtime', sys.argv[1])",
            "mod = importlib.util.module_from_spec(spec)",
            "spec.loader.exec_module(mod)",
            "cases = ['enter', 'esc', 'ctrl+shift+tab', 'cmdorctrl+a', 'up', 'f12', 'meta+space', 'backspace', 'pageup']",
            "mapped = {k: mod.to_xdotool_key(k) for k in cases}",
            "for i in range(40): mod.cache_window_nodes(f'w:{i}', [i])",
            "print(json.dumps({'mapped': mapped, 'cacheLen': len(mod.CACHED_NODES), 'oldestKept': next(iter(mod.CACHED_NODES))}))",
          ].join("\n"),
          scriptPath,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const parsed = JSON.parse(out.trim()) as {
        mapped: Record<string, string>;
        cacheLen: number;
        oldestKept: string;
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
      });
      expect(parsed.cacheLen).toBe(32);
      expect(parsed.oldestKept).toBe("w:8");
    }
  });

  it("builds python3 -u --serve spawn spec with optional PYTHON3_PATH override", () => {
    const spec = buildLinuxHelperSpawnSpec();
    expect(spec.command).toBe("python3");
    expect(spec.args[0]).toBe("-u");
    expect(spec.args[2]).toBe("--serve");
    expect(resolveLinuxPythonCommand({ PYTHON3_PATH: "/usr/bin/python3.12" })).toBe("/usr/bin/python3.12");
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

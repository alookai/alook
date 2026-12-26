import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ComputerError } from "../contract.js";
import {
  buildWindowsHelperSpawnSpec,
  createWindowsComputerProvider,
  createWindowsComputerProviderWithHooks,
  resolveWindowsHelperScriptPath,
  resolveWindowsPowerShellCommand,
  windowsCapabilities,
} from "./windows.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeMockHelper(script: string): string {
  const dir = mkdtempSync(join(tmpdir(), "win-provider-test-"));
  tempDirs.push(dir);
  const path = join(dir, "mock-win-helper.mjs");
  writeFileSync(path, script, "utf8");
  return path;
}

describe("Windows native provider", () => {
  it("declares truthful capabilities and resolves bundled runtime.ps1 with CacheRequest and IsPassword redaction", () => {
    const caps = windowsCapabilities();
    expect(caps.platform).toBe("windows");
    expect(caps.observation).toEqual({
      accessibilityTree: true,
      treeDiff: true,
      screenshots: true,
      disabledState: true,
    });
    expect(caps.background).toEqual({
      semanticActions: true,
      pointer: false,
      keyboard: false,
    });
    expect(caps.actions.click).toBe(true);
    expect(caps.actions.typeTextElement).toBe(true);

    const scriptPath = resolveWindowsHelperScriptPath();
    expect(scriptPath.replaceAll("\\", "/")).toMatch(/assets\/windows\/runtime\.ps1$/);
    const source = readFileSync(scriptPath, "utf8");
    const primSource = readFileSync(join(scriptPath, "..", "primitives.cs"), "utf8");
    const combinedSource = `${source}\n${primSource}`;
    const requiredSnippets = [
      "CacheRequest", "IsPassword", "[REDACTED]", "credentialuibroker", "BLOCKED_APP_TOKENS",
      "PrintWindow", "IsLikelyBlank", '"computer-driver-"', "GetWindowDC", "IsIconic(hWnd)",
      "g.ReleaseHdc(dst)", "GetCursorPos", "SetCursorPos", "Thread.Sleep(25)",
      "SetProcessDpiAwarenessContext", "SetProcessDPIAware", "AttachThreadInput", "GetCurrentThreadId",
      "BringWindowToTop", "MAX_CACHED_WINDOWS = 32", "WALK_DEADLINE_MS = 8000", "_elementOrder",
      "StreamReader([Console]::OpenStandardInput()", "StreamWriter([Console]::OpenStandardOutput()",
      "ExcludeClipboardContentFromMonitorProcessing", "CanIncludeInClipboardHistory",
      "CanUploadToCloudClipboard", "Clipboard Viewer Ignore", "GlobalSize", "IsZeroClipboardFlag",
      "SaveScaledBitmap", "BitBlt failed capturing display", "TryInt", "EnumDisplayMonitors",
      "DrawSomBoxes", "SetWindowPos", "SendDrag", "WindowFromPoint", "GetAncestor",
      "GetAncestor(hit, 3u)", "IsAllowedSamePidPointerHit", "#32768", "ComboLBox", "IsWindowCloaked",
      "GetFinalPathNameByHandleW", "CanonicalizeWindowsPath", "IsPolicyException", "PolicyDetails",
      "AssertPointerTargetAllowed", "AssertNoBlockedWindowOverlapsRect", "LaunchAppSafely",
      "ValidateWindowsLaunchTarget", "UseShellExecute = false", '{ "cmdorctrl", 0x11 }',
      '{ "forwarddelete", 0x2E }', '{ "-", 0xBD }', "IsExtendedVk", "SplitCombo", "TryRectCenter",
      "if (kids == null)", 'bool semanticOk = string.Equals(btn, "left"', "UipiFail()",
      "Password field requires foreground typing", 'route = "accessibility"',
    ];
    for (const snippet of requiredSnippets) expect(combinedSource).toContain(snippet);
    const forbiddenSnippets = [
      '"alook-computer-"', "[Console]::InputEncoding", "[Console]::OutputEncoding",
      "System.Windows.Forms", "UseShellExecute = true", "kids.Count == 0) {",
      '"uia_pattern"', '"uia_value"', '"uia_scroll"',
    ];
    for (const snippet of forbiddenSnippets) expect(combinedSource).not.toContain(snippet);

    expect(primSource).toContain("if (rootHwnd == targetHwnd) return rootPid == targetPid && insideMainBounds;");
    const hitProcIdx = primSource.indexOf("AssertProcAllowed(hitProc)");
    const rootProcIdx = primSource.indexOf("AssertProcAllowed(rootProc)");
    const allowedHitCallIdx = primSource.indexOf("if (IsAllowedSamePidPointerHit(");
    expect(hitProcIdx).toBeGreaterThan(-1);
    expect(rootProcIdx).toBeGreaterThan(hitProcIdx);
    expect(allowedHitCallIdx).toBeGreaterThan(rootProcIdx);
    expect(source).toContain("param(");
    expect(source).toContain("[switch]$Serve");

    // Verify balanced braces in PowerShell + inline C# + primitives.cs source.
    for (const text of [source, primSource]) {
      let braceBalance = 0;
      for (const ch of text) {
        if (ch === "{") braceBalance += 1;
        else if (ch === "}") braceBalance -= 1;
      }
      expect(braceBalance).toBe(0);
    }
  });

  it("builds PowerShell spawn arguments with optional pwsh override", () => {
    const spec = buildWindowsHelperSpawnSpec();
    expect(spec.command).toBe("powershell.exe");
    expect(spec.args.slice(0, 5)).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
    ]);
    expect(spec.args[6]).toBe("-Serve");
    expect(resolveWindowsPowerShellCommand({ PWSH_PATH: "/usr/local/bin/pwsh" })).toBe("/usr/local/bin/pwsh");
    expect(resolveWindowsPowerShellCommand({ POWERSHELL_PATH: "C:\\pwsh.exe" })).toBe("C:\\pwsh.exe");
  });

  it("handles NDJSON protocol, error mapping, read-only replay, and strict non-replay on mutations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "win-provider-state-"));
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
      { id: "screenshots", granted: true, status: "granted" },
    ] }) + "\\n");
    return;
  }
  if (req.op === "listApps") {
    if (!existsSync(marker)) {
      writeFileSync(marker, "1");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ ok: true, result: [
      { id: "notepad:101", name: "Notepad", pid: 101, active: true },
    ] }) + "\\n");
    return;
  }
  if (req.op === "listWindows") {
    process.stdout.write(JSON.stringify({ ok: true, result: [
      { id: "0x100", index: 0, title: "Untitled - Notepad", appPid: 101, focused: true },
    ] }) + "\\n");
    return;
  }
  if (req.op === "getAppState") {
    if (req.params?.app === "MissingApp") {
      process.stdout.write(JSON.stringify({
        ok: false,
        code: "app_not_found",
        error: "Application not found: MissingApp",
        hint: "Launch it first.",
        details: { app: "MissingApp" },
      }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({ ok: true, result: {
      id: "win-1",
      app: { id: "notepad:101", name: "Notepad", pid: 101, active: true },
      window: { id: "0x100", index: 0, title: "Untitled - Notepad", appPid: 101, focused: true },
      treeText: '0 Window "Untitled - Notepad"\\n\\t1 Edit "Text" val="hello"',
      elementCount: 2,
    } }) + "\\n");
    return;
  }
  if (req.op === "action" && req.kind === "setValue") {
    if (req.params?.value === "CRASH_NOW") {
      process.exit(2);
    }
    process.stdout.write(JSON.stringify({ ok: true, result: {
      action: "setValue",
      effect: "confirmed",
      delivery: "background",
      route: "accessibility",
      evidence: "ValuePattern.SetValue:readback_match=true",
      committed: "committed",
      verified: true,
      snapshot: {
        id: "win-2",
        app: { id: "notepad:101", name: "Notepad", pid: 101, active: true },
        window: { id: "0x100", index: 0, title: "Untitled - Notepad", appPid: 101, focused: true },
        treeText: '0 Window "Untitled - Notepad"\\n\\t1 Edit "Text" val="updated"',
        elementCount: 2,
      },
    } }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ ok: false, code: "invalid_argument", error: "unexpected op" }) + "\\n");
});
`);

    const provider = createWindowsComputerProviderWithHooks(
      { idleTimeoutMs: 60_000 },
      { resolveSpawn: () => ({ command: process.execPath, args: [helperScript], helperPath: helperScript }) },
    );

    try {
      expect(provider.helperPath?.()).toBe(helperScript);
      const perms = await provider.permissions();
      expect(perms).toEqual([
        { id: "accessibility", granted: true, status: "granted" },
        { id: "screenshots", granted: true, status: "granted" },
      ]);

      // Read-only op replays cleanly across first helper crash.
      const apps = await provider.listApps();
      expect(apps).toEqual([{ id: "notepad:101", name: "Notepad", pid: 101, active: true }]);

      const windows = await provider.listWindows({ app: "Notepad" });
      expect(windows[0]?.id).toBe("0x100");

      // Preserves ComputerError code, hint, and details.
      await expect(provider.getAppState({ app: "MissingApp" })).rejects.toMatchObject({
        name: "ComputerError",
        code: "app_not_found",
        hint: "Launch it first.",
        details: { app: "MissingApp" },
      });

      const action = await provider.action("setValue", { app: "Notepad", elementIndex: 1, value: "updated" });
      expect(action.effect).toBe("confirmed");
      expect(action.delivery).toBe("background");
      expect(action.committed).toBe("committed");
      expect(action.route).toBe("accessibility");

      // Mutation NEVER replays on crash.
      await expect(
        provider.action("setValue", { app: "Notepad", elementIndex: 1, value: "CRASH_NOW" }),
      ).rejects.toBeInstanceOf(ComputerError);
    } finally {
      await provider.dispose();
    }
  });

  it("reports permissions unavailable cleanly when configured helper path is missing", async () => {
    const provider = createWindowsComputerProvider({ helperPaths: { windows: "/nonexistent/runtime.ps1" } });
    expect(provider.helperPath?.()).toBeUndefined();
    const perms = await provider.permissions();
    expect(perms.every((p) => !p.granted && p.status === "unsupported")).toBe(true);
    await expect(provider.listApps()).rejects.toMatchObject({ code: "helper_unavailable" });
    await provider.dispose();
  });
});

if (process.platform === "win32") {
  describe("Windows live PowerShell runtime behavior", () => {
    it("runs runtime.ps1 over console-less piped UTF-8 stdio and validates SplitCombo, security/blocklist, and TryRectCenter", { timeout: 60_000 }, () => {
      const scriptPath = resolveWindowsHelperScriptPath();
      const psCmd = resolveWindowsPowerShellCommand();

      // 1) Console-less piped UTF-8 NDJSON I/O against runtime.ps1 -Serve
      const requests = [
        JSON.stringify({ op: "permissions" }),
        JSON.stringify({ op: "listWindows", params: { app: ".exe" } }),
        JSON.stringify({ op: "listWindows", params: { app: "1Password" } }),
        JSON.stringify({ op: "listWindows", params: { app: "C:\\Windows\\System32\\ConsentUI.exe" } }),
        JSON.stringify({ op: "writeClipboard", params: { text: "alook-win-clip-test" } }),
        JSON.stringify({ op: "readClipboard", params: { maxChars: 10 } }),
        JSON.stringify({ op: "launchApp", params: { app: "evil.lnk" } }),
        JSON.stringify({ op: "launchApp", params: { app: "ms-settings:privacy" } }),
        JSON.stringify({ op: "launchApp", params: { app: "1Password" } }),
      ].join("\n") + "\n";

      const serveOut = execFileSync(
        psCmd,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Serve"],
        { input: requests, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
      );
      const responses = serveOut
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as { ok: boolean; code?: string; result?: unknown });

      expect(responses).toHaveLength(9);
      expect(responses[0]?.ok).toBe(true);
      expect(responses[1]).toMatchObject({ ok: false, code: "app_not_found" });
      expect(responses[2]).toMatchObject({ ok: false, code: "app_blocked" });
      expect(responses[3]).toMatchObject({ ok: false, code: "security_prompt_blocked" });
      expect(responses[4]).toMatchObject({ ok: true, result: { ok: true, length: 19 } });
      expect(responses[5]).toMatchObject({
        ok: true,
        result: { ok: true, text: "alook-win-", length: 19, truncated: true, empty: false },
      });
      expect(responses[6]).toMatchObject({ ok: false, code: "invalid_argument" });
      expect(responses[7]).toMatchObject({ ok: false, code: "invalid_argument" });
      expect(responses[8]).toMatchObject({ ok: false, code: "app_blocked" });

      // 2) Direct behavioral checks on compiled AlookWinComputerHelper static helpers
      const probeScript = [
        `& ${JSON.stringify(scriptPath)} | Out-Null`,
        "$cx = 0; $cy = 0",
        "$emptyOk = [AlookWinComputerHelper]::TryRectCenter([System.Windows.Rect]::Empty, [ref]$cx, [ref]$cy)",
        "$zeroOk = [AlookWinComputerHelper]::TryRectCenter((New-Object System.Windows.Rect(10, 20, 0, 50)), [ref]$cx, [ref]$cy)",
        "$validOk = [AlookWinComputerHelper]::TryRectCenter((New-Object System.Windows.Rect(100, 200, 40, 20)), [ref]$cx, [ref]$cy)",
        "$blackBmp = New-Object System.Drawing.Bitmap(16, 16)",
        "$blankBlack = [AlookWinComputerHelper]::IsLikelyBlank($blackBmp)",
        "$blackBmp.SetPixel(8, 8, [System.Drawing.Color]::FromArgb(255, 10, 20, 30))",
        "$nonBlankFalse = [AlookWinComputerHelper]::IsLikelyBlank($blackBmp)",
        "$blackBmp.Dispose()",
        "$res = @{",
        "  splitMinus = @([AlookWinComputerHelper]::SplitCombo('ctrl+-'))",
        "  splitPlus = @([AlookWinComputerHelper]::SplitCombo('ctrl++'))",
        "  splitBarePlus = @([AlookWinComputerHelper]::SplitCombo('+'))",
        "  splitDoublePlus = ($null -eq [AlookWinComputerHelper]::SplitCombo('++'))",
        "  splitMalformed = ($null -eq [AlookWinComputerHelper]::SplitCombo('+ctrl+q'))",
        "  blockedFullPath = [AlookWinComputerHelper]::IsBlockedAppName('C:\\Program Files\\1Password\\1Password.exe')",
        "  secFullPath = [AlookWinComputerHelper]::IsSecurityProc('C:\\Windows\\System32\\ConsentUI.exe')",
        "  normalAllowed = (-not [AlookWinComputerHelper]::IsBlockedAppName('notepad.exe')) -and (-not [AlookWinComputerHelper]::IsSecurityProc('notepad.exe'))",
        "  emptyRectRejected = (-not $emptyOk)",
        "  zeroRectRejected = (-not $zeroOk)",
        "  validRectOk = $validOk",
        "  validCenter = @($cx, $cy)",
        "  blankBlack = $blankBlack",
        "  nonBlankFalse = $nonBlankFalse",
        "  inRectTrue = [AlookWinComputerHelper]::IsPointInsideRect(150, 250, 100, 200, 500, 400)",
        "  inRectEdgeFalse = [AlookWinComputerHelper]::IsPointInsideRect(500, 250, 100, 200, 500, 400)",
        "  overlapTrue = [AlookWinComputerHelper]::RectsIntersect(0, 0, 100, 100, 50, 50, 150, 150)",
        "  overlapFalse = [AlookWinComputerHelper]::RectsIntersect(0, 0, 100, 100, 100, 100, 200, 200)",
        "  launchExeOk = ($null -eq [AlookWinComputerHelper]::ValidateWindowsLaunchTarget('notepad.exe'))",
        "  launchLnkBad = ($null -ne [AlookWinComputerHelper]::ValidateWindowsLaunchTarget('C:\\Users\\alice\\evil.lnk'))",
        "  launchUrlBad = ($null -ne [AlookWinComputerHelper]::ValidateWindowsLaunchTarget('evil.url'))",
        "  launchProtoBad = ($null -ne [AlookWinComputerHelper]::ValidateWindowsLaunchTarget('https://evil.example'))",
        "  launchMsSettingsBad = ($null -ne [AlookWinComputerHelper]::ValidateWindowsLaunchTarget('ms-settings:privacy'))",
        "  launchUncBad = ($null -ne [AlookWinComputerHelper]::ValidateWindowsLaunchTarget('\\\\attacker\\share\\x.exe'))",
        "  launchTraversalBad = ($null -ne [AlookWinComputerHelper]::ValidateWindowsLaunchTarget('..\\evil.exe'))",
        "  samePidMainInside = [AlookWinComputerHelper]::IsAllowedSamePidPointerHit(100, 100, 100, 500, 500, 500, 'MainWin', 'MainWin', $true)",
        "  samePidMainOutside = [AlookWinComputerHelper]::IsAllowedSamePidPointerHit(100, 100, 100, 500, 500, 500, 'MainWin', 'MainWin', $false)",
        "  crossProcChildInside = [AlookWinComputerHelper]::IsAllowedSamePidPointerHit(100, 100, 100, 500, 888, 500, 'MainWin', 'Chrome_RenderWidgetHostHWND', $true)",
        "  crossProcChildOutside = [AlookWinComputerHelper]::IsAllowedSamePidPointerHit(100, 100, 100, 500, 888, 500, 'MainWin', 'Chrome_RenderWidgetHostHWND', $false)",
        "  staleRootPidRejected = [AlookWinComputerHelper]::IsAllowedSamePidPointerHit(100, 100, 100, 500, 500, 999, 'MainWin', 'MainWin', $true)",
        "  samePidOwnedPopupOut = [AlookWinComputerHelper]::IsAllowedSamePidPointerHit(100, 200, 100, 500, 500, 500, 'Popup', 'Popup', $false)",
        "  samePidMenuOut = [AlookWinComputerHelper]::IsAllowedSamePidPointerHit(100, 300, 300, 500, 500, 500, '#32768', '#32768', $false)",
        "  samePidComboOut = [AlookWinComputerHelper]::IsAllowedSamePidPointerHit(100, 301, 301, 500, 500, 500, 'ComboLBox', 'ComboLBox', $false)",
        "  samePidSiblingRejected = [AlookWinComputerHelper]::IsAllowedSamePidPointerHit(100, 400, 400, 500, 500, 500, 'OtherWin', 'OtherWin', $true)",
        "  foreignPidRejected = [AlookWinComputerHelper]::IsAllowedSamePidPointerHit(100, 200, 100, 500, 999, 999, '#32768', '#32768', $true)",
        "}",
        "$res | ConvertTo-Json -Compress",
      ].join("\n");

      const probeOut = execFileSync(
        psCmd,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", probeScript],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const probeLines = probeOut
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0);
      expect(JSON.parse(probeLines[0]!)).toEqual({ ok: true, result: { ready: true } });
      const parsed = JSON.parse(probeLines[probeLines.length - 1]!) as Record<string, unknown>;
      expect(parsed).toEqual({
        splitMinus: ["ctrl", "-"],
        splitPlus: ["ctrl", "+"],
        splitBarePlus: ["+"],
        splitDoublePlus: true,
        splitMalformed: true,
        blockedFullPath: true,
        secFullPath: true,
        normalAllowed: true,
        emptyRectRejected: true,
        zeroRectRejected: true,
        validRectOk: true,
        validCenter: [120, 210],
        blankBlack: true,
        nonBlankFalse: false,
        inRectTrue: true,
        inRectEdgeFalse: false,
        overlapTrue: true,
        overlapFalse: false,
        launchExeOk: true,
        launchLnkBad: true,
        launchUrlBad: true,
        launchProtoBad: true,
        launchMsSettingsBad: true,
        launchUncBad: true,
        launchTraversalBad: true,
        samePidMainInside: true,
        samePidMainOutside: false,
        crossProcChildInside: true,
        crossProcChildOutside: false,
        staleRootPidRejected: false,
        samePidOwnedPopupOut: true,
        samePidMenuOut: true,
        samePidComboOut: true,
        samePidSiblingRejected: false,
        foreignPidRejected: false,
      });
    });
  });
}

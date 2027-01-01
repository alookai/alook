import { execFile, execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { ComputerError, isComputerErrorCode } from "../contract.js";
import {
  buildWindowsHelperSpawnSpec,
  createWindowsComputerProvider,
  createWindowsComputerProviderWithHooks,
  resolveDefaultWindowsCacheRoot,
  resolveWindowsHelperCacheDllPath,
  resolveWindowsHelperScriptPath,
  resolveWindowsPowerShellCommand,
  windowsCapabilities,
} from "./windows.js";

const execFileAsync = promisify(execFile);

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
    const root = mkdtempSync(join(tmpdir(), "win-spawn-spec-"));
    tempDirs.push(root);
    const spec = buildWindowsHelperSpawnSpec({ cacheDir: join(root, "spawn-spec-cache") });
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

  it("computes SHA-256 DLL cache path, enforces private dir/no-symlink checks, and falls back gracefully", () => {
    expect(isComputerErrorCode("screen_locked")).toBe(true);
    const root = mkdtempSync(join(tmpdir(), "win-dll-cache-"));
    tempDirs.push(root);
    const srcDir = join(root, "assets");
    const cacheDir = join(root, "cache");
    mkdirSync(srcDir, { recursive: true });
    const scriptPath = join(srcDir, "runtime.ps1");
    const primPath = join(srcDir, "primitives.cs");
    writeFileSync(scriptPath, "# v1\n", "utf8");
    writeFileSync(primPath, "// prim v1\n", "utf8");

    const dll1 = resolveWindowsHelperCacheDllPath(scriptPath, { cacheDir });
    const expectedPrefix = `alook-win-driver-${process.arch}-powershell-`;
    expect(dll1).toMatch(new RegExp(`[/\\\\]windows[/\\\\]${expectedPrefix}[0-9a-f]{16}\\.dll$`));
    if (process.platform !== "win32") {
      expect(statSync(join(cacheDir, "windows")).mode & 0o777).toBe(0o700);
    }

    // PowerShell edition / executable basename isolates cache files and sanitizes untrusted chars.
    const pwshDll = resolveWindowsHelperCacheDllPath(scriptPath, { cacheDir, env: { PWSH_PATH: "/usr/bin/pwsh" } });
    expect(pwshDll).toMatch(new RegExp(`alook-win-driver-${process.arch}-pwsh-[0-9a-f]{16}\\.dll$`));
    expect(pwshDll).not.toBe(dll1);
    const customDll = resolveWindowsHelperCacheDllPath(scriptPath, {
      cacheDir,
      env: { POWERSHELL_PATH: "C:\\Custom PS\\my pwsh!.exe" },
    });
    expect(customDll).toMatch(new RegExp(`alook-win-driver-${process.arch}-my-pwsh-[0-9a-f]{16}\\.dll$`));
    const fallbackTagDll = resolveWindowsHelperCacheDllPath(scriptPath, {
      cacheDir,
      env: { POWERSHELL_PATH: "!!!" },
    });
    expect(fallbackTagDll).toBe(dll1);

    const spec = buildWindowsHelperSpawnSpec({ cacheDir, helperPaths: { windows: scriptPath } });
    expect(spec.args.slice(-2)).toEqual(["-CacheDllPath", dll1]);

    // Changing primitives.cs changes the content hash.
    writeFileSync(primPath, "// prim v2\n", "utf8");
    const dll2 = resolveWindowsHelperCacheDllPath(scriptPath, { cacheDir });
    expect(dll2).toBeDefined();
    expect(dll2).not.toBe(dll1);

    // Missing primitives.cs is allowed (hashes script only), while directory primitives.cs fails gracefully.
    rmSync(primPath);
    const dllNoPrim = resolveWindowsHelperCacheDllPath(scriptPath, { cacheDir });
    expect(dllNoPrim).toMatch(new RegExp(`${expectedPrefix}[0-9a-f]{16}\\.dll$`));
    mkdirSync(primPath);
    expect(resolveWindowsHelperCacheDllPath(scriptPath, { cacheDir })).toBeUndefined();
    rmSync(primPath, { recursive: true });

    // Missing scriptPath or non-directory cacheDir falls back gracefully to in-memory Add-Type.
    expect(resolveWindowsHelperCacheDllPath(join(srcDir, "missing.ps1"), { cacheDir })).toBeUndefined();
    const fileAsCacheDir = join(root, "not-a-dir");
    writeFileSync(fileAsCacheDir, "x", "utf8");
    expect(resolveWindowsHelperCacheDllPath(scriptPath, { cacheDir: fileAsCacheDir })).toBeUndefined();

    // Symlinked windows cache subdirectory is rejected safely (buildWindowsHelperSpawnSpec omits -CacheDllPath).
    const symCacheRoot = join(root, "sym-cache");
    mkdirSync(symCacheRoot, { recursive: true });
    const realWinDir = join(root, "real-win");
    mkdirSync(realWinDir, { recursive: true });
    symlinkSync(realWinDir, join(symCacheRoot, "windows"), process.platform === "win32" ? "junction" : "dir");
    expect(resolveWindowsHelperCacheDllPath(scriptPath, { cacheDir: symCacheRoot })).toBeUndefined();
    const specNoCache = buildWindowsHelperSpawnSpec({ cacheDir: symCacheRoot, helperPaths: { windows: scriptPath } });
    expect(specNoCache.args).not.toContain("-CacheDllPath");

    // Safe relative cacheDir resolves cleanly; traversal, control chars, and UNC paths are rejected.
    const localRelDir = mkdtempSync(join(process.cwd(), ".tmp-win-cache-"));
    tempDirs.push(localRelDir);
    const localRelName = basename(localRelDir);
    const relDll = resolveWindowsHelperCacheDllPath(scriptPath, { cacheDir: localRelName });
    expect(relDll).toBe(join(resolve(localRelName), "windows", basename(relDll!)));
    for (const unsafeDir of [
      "\\\\server\\share\\cache",
      "//server/share/cache",
      `${root}/../escape`,
      "../escape",
      `${cacheDir}\0bad`,
      `${cacheDir}\nbad`,
      `${cacheDir}\tbad`,
    ]) {
      expect(resolveWindowsHelperCacheDllPath(scriptPath, { cacheDir: unsafeDir }), unsafeDir).toBeUndefined();
    }

    // Default Windows cache root prefers LOCALAPPDATA, then USERPROFILE\AppData\Local, else tmpdir fallback.
    expect(resolveDefaultWindowsCacheRoot({ LocalAppData: "C:\\Users\\alice\\AppData\\Local" }, "win32")).toBe(
      "C:\\Users\\alice\\AppData\\Local\\computer-driver-cache",
    );
    expect(resolveDefaultWindowsCacheRoot({ UserProfile: "C:\\Users\\alice" }, "win32")).toBe(
      "C:\\Users\\alice\\AppData\\Local\\computer-driver-cache",
    );
    expect(resolveDefaultWindowsCacheRoot({ LOCALAPPDATA: "\\\\unc\\bad", USERPROFILE: "relative" }, "win32"))
      .toContain("computer-driver-cache-");
    expect(resolveDefaultWindowsCacheRoot({}, "darwin")).toContain("computer-driver-cache-");
    expect(resolveDefaultWindowsCacheRoot()).toContain("computer-driver-cache");

    // Isolated default-root / whitespace-cacheDir lookup never touches host LOCALAPPDATA or /tmp.
    const isolatedOpts = process.platform === "win32"
      ? { cacheDir: "   ", env: { LOCALAPPDATA: join(root, "localappdata") } }
      : { cacheDir: `  ${join(root, "isolated-default")}  ` };
    if (process.platform === "win32") mkdirSync(join(root, "localappdata"), { recursive: true });
    expect(resolveWindowsHelperCacheDllPath(scriptPath, isolatedOpts))
      .toMatch(new RegExp(`${expectedPrefix}[0-9a-f]{16}\\.dll$`));
    let capturedArgs: readonly string[] | undefined;
    const prov = createWindowsComputerProviderWithHooks(
      { cacheDir, helperPaths: { windows: scriptPath } },
      {
        hostFactory: (opts) => {
          capturedArgs = opts.args;
          return {
            isRunning: true,
            pid: 1,
            call: async () => ({ ok: true, result: [] }),
            dispose: async () => {},
          } as never;
        },
      },
    );
    return prov.listApps().then(async () => {
      expect(capturedArgs).toContain("-CacheDllPath");
      await prov.dispose();
    });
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
    const psQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;
    let cachedClrMajor: string | undefined;
    const getLiveContext = async () => {
      const scriptPath = resolveWindowsHelperScriptPath();
      const psCmd = resolveWindowsPowerShellCommand();
      if (!cachedClrMajor) {
        const res = await execFileAsync(
          psCmd,
          ["-NoProfile", "-NonInteractive", "-Command", "[Environment]::Version.Major"],
          { encoding: "utf8" },
        );
        cachedClrMajor = res.stdout.trim();
      }
      const clrMajor = cachedClrMajor;
      const versionedDll = (basePath: string) => basePath.replace(/\.dll$/i, `-net${clrMajor}.dll`);
      const runReadyAsync = async (dllArg: string) => {
        const res = await execFileAsync(
          psCmd,
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-CacheDllPath", dllArg],
          { encoding: "utf8" },
        );
        return JSON.parse(res.stdout.trim()) as { ok: boolean; result?: { ready?: boolean } };
      };
      return { scriptPath, psCmd, versionedDll, runReadyAsync };
    };

    it(
      "warms the DLL cache, serves piped UTF-8 NDJSON, checks C# helpers via cached DLL, and recovers corrupt cache",
      { timeout: 180_000 },
      async () => {
      const { scriptPath, psCmd, versionedDll, runReadyAsync } = await getLiveContext();
      const liveCacheRoot = mkdtempSync(join(tmpdir(), "win-live-dll-cache-"));
      tempDirs.push(liveCacheRoot);
      const cachedDll = resolveWindowsHelperCacheDllPath(scriptPath, { cacheDir: liveCacheRoot })!;
      const actualDll = versionedDll(cachedDll);

      // 1) Warm DLL cache once, then reuse the cached byte-loaded assembly for Serve + C# helper probes.
      expect(await runReadyAsync(cachedDll)).toEqual({ ok: true, result: { ready: true } });
      expect(existsSync(actualDll)).toBe(true);
      expect(statSync(actualDll).size).toBeGreaterThan(1024);
      const cachedMtimeMs = statSync(actualDll).mtimeMs;

      // 2) Console-less piped UTF-8 NDJSON I/O against runtime.ps1 -Serve using the cached DLL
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
        [
          "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
          "-File", scriptPath, "-Serve", "-CacheDllPath", cachedDll,
        ],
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
      expect(statSync(actualDll).mtimeMs).toBe(cachedMtimeMs);

      // 3) Direct behavioral checks on cached byte-loaded AlookWinComputerHelper static helpers & UIA exceptions
      const probeScript = [
        `& ${psQuote(scriptPath)} -CacheDllPath ${psQuote(cachedDll)} | Out-Null`,
        "Add-Type -AssemblyName WindowsBase, System.Drawing, UIAutomationTypes",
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
        "  errNotAvail = ([AlookWinComputerHelper]::MapDispatchException(",
        "    [System.Windows.Automation.ElementNotAvailableException]::new('stale')))['code']",
        "  errNotEnabled = ([AlookWinComputerHelper]::MapDispatchException(",
        "    [System.Windows.Automation.ElementNotEnabledException]::new('disabled')))['code']",
        "  errUnauth = ([AlookWinComputerHelper]::MapDispatchException(",
        "    [System.UnauthorizedAccessException]::new('uipi')))['code']",
        "  errOtherInv = ([AlookWinComputerHelper]::MapDispatchException(",
        "    [System.InvalidOperationException]::new('other')))['code']",
        "}",
        "$res | ConvertTo-Json -Compress",
      ].join("\n");

      const { stdout: probeOut } = await execFileAsync(
        psCmd,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", probeScript],
        { encoding: "utf8" },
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
        errNotAvail: "window_stale",
        errNotEnabled: "element_not_enabled",
        errUnauth: "permission_denied",
        errOtherInv: "accessibility_error",
      });
      expect(statSync(actualDll).mtimeMs).toBe(cachedMtimeMs);

      // 4) Corrupt DLL is cleanly replaced via .stale rename without locking or double-compile failure
      writeFileSync(actualDll, "corrupt-not-a-pe-dll", "utf8");
      expect(await runReadyAsync(cachedDll)).toEqual({ ok: true, result: { ready: true } });
      expect(statSync(actualDll).size).toBeGreaterThan(1024);
    });

    it(
      "rejects junction and untrusted ACL caches without modifying target paths",
      { timeout: 180_000 },
      async () => {
      const { scriptPath, psCmd, versionedDll, runReadyAsync } = await getLiveContext();
      const liveCacheRoot = mkdtempSync(join(tmpdir(), "win-live-dll-sec-"));
      tempDirs.push(liveCacheRoot);

      // Prepare junction cache dir + 3 untrusted write-ACE targets (parent dir, cache dir, cache DLL)
      const junctionTarget = join(liveCacheRoot, "junction-target");
      const junctionWin = join(liveCacheRoot, "junction-cache", "windows");
      mkdirSync(junctionTarget, { recursive: true });
      mkdirSync(join(liveCacheRoot, "junction-cache"), { recursive: true });
      symlinkSync(junctionTarget, junctionWin, "junction");
      const junctionDll = join(junctionWin, "planted.dll");

      const untrustedParent = join(liveCacheRoot, "untrusted-parent");
      const untrustedDirRoot = join(liveCacheRoot, "untrusted-dir");
      const untrustedFileRoot = join(liveCacheRoot, "untrusted-file");
      try {
        mkdirSync(untrustedParent, { recursive: true });
        const underBadParentRoot = join(untrustedParent, "cache-root");
        const underBadParentDll = resolveWindowsHelperCacheDllPath(scriptPath, { cacheDir: underBadParentRoot })!;
        const untrustedDirDll = resolveWindowsHelperCacheDllPath(scriptPath, { cacheDir: untrustedDirRoot })!;
        const untrustedFileDll = resolveWindowsHelperCacheDllPath(scriptPath, { cacheDir: untrustedFileRoot })!;
        const actualUntrustedFile = versionedDll(untrustedFileDll);
        writeFileSync(actualUntrustedFile, "tampered-dll-bytes", "utf8");

        // Batch all 3 BUILTIN\Users (S-1-5-32-545) write-ACE grants into 1 PowerShell spawn
        const aclTargets = [untrustedParent, join(untrustedDirRoot, "windows"), actualUntrustedFile];
        const aclScript = [
          "$ErrorActionPreference = 'Stop'",
          "$sid = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')",
          "$rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'Write', 'Allow')",
          `foreach ($p in @(${aclTargets.map(psQuote).join(", ")})) {`,
          "  $acl = Get-Acl -LiteralPath $p",
          "  $acl.AddAccessRule($rule)",
          "  Set-Acl -LiteralPath $p -AclObject $acl",
          "}",
        ].join("\n");
        await execFileAsync(psCmd, ["-NoProfile", "-NonInteractive", "-Command", aclScript], { encoding: "utf8" });

        // Run all 4 independent fallback checks concurrently
        const [jRes, pRes, dRes, fRes] = await Promise.all([
          runReadyAsync(junctionDll),
          runReadyAsync(underBadParentDll),
          runReadyAsync(untrustedDirDll),
          runReadyAsync(untrustedFileDll),
        ]);
        const readyOk = { ok: true, result: { ready: true } };
        expect(jRes).toEqual(readyOk);
        expect(existsSync(versionedDll(join(junctionTarget, "planted.dll")))).toBe(false);
        expect(pRes).toEqual(readyOk);
        expect(existsSync(versionedDll(underBadParentDll))).toBe(false);
        expect(dRes).toEqual(readyOk);
        expect(existsSync(versionedDll(untrustedDirDll))).toBe(false);
        expect(fRes).toEqual(readyOk);
        expect(readFileSync(actualUntrustedFile, "utf8")).toBe("tampered-dll-bytes");
      } finally {
        for (const p of [untrustedParent, untrustedDirRoot, untrustedFileRoot]) {
          rmSync(p, { recursive: true, force: true });
        }
      }
    });

    it(
      "handles concurrent cold-start compile races cleanly with zero leftovers",
      { timeout: 180_000 },
      async () => {
      const { scriptPath, versionedDll, runReadyAsync } = await getLiveContext();
      const liveCacheRoot = mkdtempSync(join(tmpdir(), "win-live-dll-race-"));
      tempDirs.push(liveCacheRoot);
      const raceRoot = join(liveCacheRoot, "race-cache");
      const raceDll = resolveWindowsHelperCacheDllPath(scriptPath, { cacheDir: raceRoot })!;
      const actualRaceDll = versionedDll(raceDll);
      const [r1, r2] = await Promise.all([runReadyAsync(raceDll), runReadyAsync(raceDll)]);
      expect(r1).toEqual({ ok: true, result: { ready: true } });
      expect(r2).toEqual({ ok: true, result: { ready: true } });
      expect(existsSync(actualRaceDll)).toBe(true);
      expect(statSync(actualRaceDll).size).toBeGreaterThan(1024);
      expect(readdirSync(join(raceRoot, "windows"))).toEqual([basename(actualRaceDll)]);
      expect(await runReadyAsync(raceDll)).toEqual({ ok: true, result: { ready: true } });
    });
  });
}

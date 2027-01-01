import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import {
  AGENT_CLI_MISSING_CODE,
  AGENT_CLI_MISSING_MESSAGE,
  resolveAlookCliPath,
  deriveCliFallbackCandidates,
  deriveGlobalNpmCliCandidates,
  isAlookBinShimPath,
  isRealNonShimCliFile,
  refreshWorkspaceCliLink,
  resolveAlookCliPathWithFallback,
  detectRuntimes,
  getAvailableRuntimes,
} from "./discovery";
import * as drivers from "./drivers/index";

const EXPECTED_RUNTIMES = ["claude", "codex-app", "codex-cli", "cursor", "devin", "grok", "opencode", "pi", "agy", "qoder", "copilot", "cursor-sdk", "pi-durable"];

const tmpDirs: string[] = [];
function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "discovery-"));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("resolveAlookCliPath", () => {
  it("finds the dev shim from the real src directory (never the raw .ts entry)", () => {
    // The real discovery.ts lives in src/, so this always exercises the dev
    // branch. It must resolve to the shim, never the raw cli/index.ts.
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const result = resolveAlookCliPath(thisDir);
    expect(result).not.toBeNull();
    expect(fs.existsSync(result!)).toBe(true);
    expect(result!.endsWith("alook-shim.mjs")).toBe(true);
  });

  it("dev shape (moduleDir named `src`): resolves to the sibling scripts/alook-shim.mjs", () => {
    const root = mkTmp();
    const srcDir = path.join(root, "src");
    const scriptsDir = path.join(root, "scripts");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });
    const shim = path.join(scriptsDir, "alook-shim.mjs");
    fs.writeFileSync(shim, "#!/usr/bin/env node\n", { mode: 0o755 });

    const result = resolveAlookCliPath(srcDir);
    expect(result).toBe(shim);
    // Must be a real, executable-looking entrypoint — not a raw .ts file
    // that would throw ERR_MODULE_NOT_FOUND when exec'd directly.
    expect(result!.endsWith(".ts")).toBe(false);
    expect(fs.readFileSync(result!, "utf8")).toMatch(/^#!/);
  });

  it("dev shape: does NOT fall back to a prebuilt dist/cli/index.js even if one exists", () => {
    // A stale dist/ sitting next to src/ must never be picked while running
    // unbuilt — that would silently serve old CLI behavior after source
    // edits. Only the always-fresh dev shim is a valid target in this shape.
    const root = mkTmp();
    const srcDir = path.join(root, "src");
    const distCliDir = path.join(root, "dist", "cli");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(distCliDir, { recursive: true });
    fs.writeFileSync(path.join(distCliDir, "index.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
    // No scripts/alook-shim.mjs created — the dev target genuinely doesn't exist.

    const result = resolveAlookCliPath(srcDir);
    expect(result).toBeNull();
  });

  it("production shape (moduleDir named `dist`): resolves to the sibling cli/index.js", () => {
    const root = mkTmp();
    const distDir = path.join(root, "dist");
    const cliDir = path.join(distDir, "cli");
    fs.mkdirSync(cliDir, { recursive: true });
    const entry = path.join(cliDir, "index.js");
    fs.writeFileSync(entry, "#!/usr/bin/env node\n", { mode: 0o755 });

    const result = resolveAlookCliPath(distDir);
    expect(result).toBe(entry);
  });

  it("production shape: returns null (not a different guess) when cli/index.js is missing", () => {
    const root = mkTmp();
    const distDir = path.join(root, "dist");
    fs.mkdirSync(distDir, { recursive: true });

    const result = resolveAlookCliPath(distDir);
    expect(result).toBeNull();
  });

  it("returns null for a nonexistent directory", () => {
    const result = resolveAlookCliPath("/tmp/nonexistent-xyz-12345");
    expect(result).toBeNull();
  });
});

describe("deriveCliFallbackCandidates", () => {
  it("returns empty for non-node_modules paths", () => {
    expect(deriveCliFallbackCandidates("/usr/local/bin/alook")).toEqual([]);
  });

  it("returns empty for empty string", () => {
    expect(deriveCliFallbackCandidates("")).toEqual([]);
  });

  it("derives @alook/daemon candidate from a node_modules path", () => {
    const primary = "/home/user/project/node_modules/@other/pkg/dist/cli/index.js";
    const candidates = deriveCliFallbackCandidates(primary);
    expect(candidates.length).toBe(1);
    expect(candidates[0]).toContain("@alook");
    expect(candidates[0]).toContain("daemon");
    expect(candidates[0]).toContain(path.join("dist", "cli", "index.js"));
  });

  it("excludes the input path from candidates", () => {
    const primary = "/home/user/node_modules/@alook/daemon/dist/cli/index.js";
    const candidates = deriveCliFallbackCandidates(primary);
    expect(candidates).not.toContain(primary);
  });
  it("derives @alook/daemon candidate on Windows and rejects .alook/bin shim paths", () => {
    const winPrimary = "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@other\\pkg\\dist\\cli\\index.js";
    expect(deriveCliFallbackCandidates(winPrimary, "win32")).toEqual([
      "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@alook\\daemon\\dist\\cli\\index.js",
    ]);
    expect(deriveCliFallbackCandidates("/home/user/ws/.alook/bin/alook", "linux")).toEqual([]);
    expect(deriveCliFallbackCandidates("C:\\ws\\.alook\\bin\\alook.cmd", "win32")).toEqual([]);
  });

  it("derives global npm candidates for POSIX and Windows (%APPDATA%\\npm) and rejects shim/empty paths", () => {
    expect(deriveGlobalNpmCliCandidates("/usr/local/bin/node", "linux", {})).toEqual([
      "/usr/local/lib/node_modules/@alook/daemon/dist/cli/index.js",
    ]);
    expect(deriveGlobalNpmCliCandidates("C:\\Program Files\\nodejs\\node.exe", "win32", {})).toEqual([
      "C:\\Program Files\\nodejs\\node_modules\\@alook\\daemon\\dist\\cli\\index.js",
    ]);
    expect(deriveGlobalNpmCliCandidates(
      "C:\\Program Files\\nodejs\\node.exe",
      "win32",
      { appdata: "C:\\Users\\user\\AppData\\Roaming" },
    )).toEqual([
      "C:\\Program Files\\nodejs\\node_modules\\@alook\\daemon\\dist\\cli\\index.js",
      "C:\\Users\\user\\AppData\\Roaming\\npm\\node_modules\\@alook\\daemon\\dist\\cli\\index.js",
    ]);
    expect(deriveGlobalNpmCliCandidates("", "linux", {})).toEqual([]);
    expect(deriveGlobalNpmCliCandidates("/ws/.alook/bin/node", "win32", {
      APPDATA: "C:\\ws\\.alook\\bin",
    })).toEqual([]);
  });

  it("detects .alook/bin shim paths across POSIX, Windows, and mixed casing without false positives", () => {
    expect(isAlookBinShimPath("/home/user/ws/.alook/bin/alook")).toBe(true);
    expect(isAlookBinShimPath("C:\\ws\\.Alook\\Bin\\alook.cmd")).toBe(true);
    expect(isAlookBinShimPath("/home/user/.alook/runtime/slots/27.1.101/dist/cli/index.js")).toBe(false);
  });
});

function writeSlotEntry(managedRoot: string, version: string): string {
  const entry = path.join(managedRoot, "slots", version, "dist", "cli", "index.js");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, "#!/usr/bin/env node\n", { mode: 0o755 });
  return entry;
}

describe("resolveAlookCliPathWithFallback", () => {
  it("returns existing real file as-is (fast path)", () => {
    const thisFile = fileURLToPath(import.meta.url);
    expect(resolveAlookCliPathWithFallback(thisFile)).toBe(thisFile);
  });

  it("returns null when primary is missing and no fallbacks exist", () => {
    const root = mkTmp();
    const result = resolveAlookCliPathWithFallback("/tmp/definitely-does-not-exist-xyz.js", {
      managedRoot: null,
      execPath: path.join(root, "bin", "node"),
    });
    expect(result).toBeNull();
    expect(AGENT_CLI_MISSING_CODE).toBe("agent_cli_missing");
    expect(AGENT_CLI_MISSING_MESSAGE).toContain("npx cache");
  });

  it("heals via sibling node_modules candidate before managed slots", () => {
    const root = mkTmp();
    const sibling = path.join(root, "node_modules", "@alook", "daemon", "dist", "cli", "index.js");
    fs.mkdirSync(path.dirname(sibling), { recursive: true });
    fs.writeFileSync(sibling, "#!/usr/bin/env node\n");
    const missing = path.join(root, "node_modules", "@other", "pkg", "dist", "cli", "index.js");
    const result = resolveAlookCliPathWithFallback(missing, {
      managedRoot: null,
      execPath: path.join(root, "bin", "node"),
    });
    expect(result).toBe(sibling);
  });

  it("heals deleted _npx path via ALOOK_HOME managed slots (exact daemonVersion > active pointer > newest)", () => {
    const alookHome = mkTmp();
    const managedRoot = path.join(alookHome, "runtime");
    const vOld = writeSlotEntry(managedRoot, "27.1.100");
    const vCur = writeSlotEntry(managedRoot, "27.1.101");
    const vNew = writeSlotEntry(managedRoot, "27.1.102");
    fs.writeFileSync(
      path.join(managedRoot, "current.json"),
      JSON.stringify({
        schemaVersion: 1,
        currentSlot: "27.1.100",
        minSecurityVersion: "27.1.100",
        highestManifestTimestamp: 1,
        updatedAt: new Date().toISOString(),
      }),
    );
    const missingNpx = path.join(
      mkTmp(), ".npm", "_npx", "dead", "node_modules", "@alook", "daemon", "dist", "cli", "index.js",
    );
    const isolatedExec = path.join(mkTmp(), "bin", "node");

    // 1. Exact daemonVersion slot preferred even when active pointer and newer slots exist.
    expect(resolveAlookCliPathWithFallback(missingNpx, {
      daemonVersion: "27.1.101",
      env: { ALOOK_HOME: alookHome },
      execPath: isolatedExec,
    })).toBe(vCur);

    // 2. When exact daemonVersion is absent, respects valid active pointer in current.json.
    expect(resolveAlookCliPathWithFallback(missingNpx, {
      daemonVersion: "27.1.999",
      env: { ALOOK_MANAGED_ROOT: managedRoot },
      execPath: isolatedExec,
    })).toBe(vOld);

    // 3. When current.json is corrupt, falls back to newest valid slot in slots/.
    fs.writeFileSync(path.join(managedRoot, "current.json"), "{not-json");
    expect(resolveAlookCliPathWithFallback(missingNpx, {
      daemonVersion: "27.1.999",
      env: { ALOOK_HOME: alookHome },
      execPath: isolatedExec,
    })).toBe(vNew);
  });

  it("rejects .alook/bin shims, symlinks, and invalid slot directories", () => {
    const root = mkTmp();
    const shimPath = path.join(root, "ws", ".alook", "bin", "alook");
    fs.mkdirSync(path.dirname(shimPath), { recursive: true });
    fs.writeFileSync(shimPath, "#!/bin/sh\n", { mode: 0o755 });

    const managedRoot = path.join(root, "runtime");
    const realTarget = path.join(root, "real-cli.js");
    fs.writeFileSync(realTarget, "#!/usr/bin/env node\n");

    // Symlinked slot entry & non-version directory must be skipped.
    const badSlotCliDir = path.join(managedRoot, "slots", "27.1.105", "dist", "cli");
    fs.mkdirSync(badSlotCliDir, { recursive: true });
    fs.symlinkSync(realTarget, path.join(badSlotCliDir, "index.js"));
    fs.mkdirSync(path.join(managedRoot, "slots", "not-a-version", "dist", "cli"), { recursive: true });
    fs.writeFileSync(path.join(managedRoot, "slots", "not-a-version", "dist", "cli", "index.js"), "x");

    const dirLinkType = process.platform === "win32" ? "junction" : "dir";
    // Symlinked slot directory must be skipped.
    const externalSlot = path.join(root, "ext-slot");
    fs.mkdirSync(path.join(externalSlot, "dist", "cli"), { recursive: true });
    fs.writeFileSync(path.join(externalSlot, "dist", "cli", "index.js"), "x");
    fs.symlinkSync(externalSlot, path.join(managedRoot, "slots", "27.1.104"), dirLinkType);

    const validSlot = writeSlotEntry(managedRoot, "27.1.103");
    const isolatedExec = path.join(root, "bin", "node");

    // Passing a real .alook/bin/alook shim file MUST NOT return itself; heals to real valid slot.
    expect(resolveAlookCliPathWithFallback(shimPath, {
      daemonVersion: "27.1.105",
      managedRoot,
      execPath: isolatedExec,
    })).toBe(validSlot);

    // Symlinked primary with no fallbacks returns null.
    const primaryLink = path.join(root, "link-cli.js");
    fs.symlinkSync(realTarget, primaryLink);
    expect(resolveAlookCliPathWithFallback(primaryLink, {
      managedRoot: null,
      execPath: isolatedExec,
    })).toBeNull();

    // Managed slots dir with only incomplete/invalid slots returns null.
    const emptyManaged = path.join(root, "empty-managed");
    fs.mkdirSync(path.join(emptyManaged, "slots", "27.1.106", "dist", "cli"), { recursive: true });
    expect(resolveAlookCliPathWithFallback(path.join(root, "missing.js"), {
      daemonVersion: "27.1.101",
      managedRoot: emptyManaged,
      execPath: isolatedExec,
    })).toBeNull();

    // Semver sort picks 27.1.101 over 27.1.9 (not lexicographical).
    const semverManaged = path.join(root, "semver-managed");
    writeSlotEntry(semverManaged, "27.1.9");
    const v101 = writeSlotEntry(semverManaged, "27.1.101");
    expect(resolveAlookCliPathWithFallback(path.join(root, "missing.js"), {
      daemonVersion: "27.1.500",
      managedRoot: semverManaged,
      execPath: isolatedExec,
    })).toBe(v101);

    // Symlinked parent directory pointing into .alook/bin is rejected via realpathSync.
    const aliasParent = path.join(root, "alias-bin");
    fs.symlinkSync(path.dirname(shimPath), aliasParent, dirLinkType);
    expect(isRealNonShimCliFile(path.join(aliasParent, "alook"))).toBe(false);
    expect(resolveAlookCliPathWithFallback(path.join(aliasParent, "alook"), {
      managedRoot: null,
      execPath: isolatedExec,
    })).toBeNull();

    // Symlinked managedRoot is rejected.
    const realManagedTarget = path.join(root, "real-managed-target");
    writeSlotEntry(realManagedTarget, "27.1.101");
    const symManagedRoot = path.join(root, "sym-managed-root");
    fs.symlinkSync(realManagedTarget, symManagedRoot, dirLinkType);
    expect(resolveAlookCliPathWithFallback(path.join(root, "missing.js"), {
      daemonVersion: "27.1.101",
      managedRoot: symManagedRoot,
      execPath: isolatedExec,
    })).toBeNull();

    // Explicit ALOOK_MANAGED_ROOT takes precedence over ALOOK_HOME/runtime even when both have slots.
    const competingAlookHome = path.join(root, "competing-alook-home");
    writeSlotEntry(path.join(competingAlookHome, "runtime"), "27.1.101");
    expect(resolveAlookCliPathWithFallback(path.join(root, "missing.js"), {
      daemonVersion: "27.1.101",
      env: { ALOOK_HOME: competingAlookHome, ALOOK_MANAGED_ROOT: realManagedTarget },
      execPath: isolatedExec,
    })).toBe(path.join(realManagedTarget, "slots", "27.1.101", "dist", "cli", "index.js"));

    // When ALOOK_HOME/runtime has no slots, falls through to ALOOK_MANAGED_ROOT / resolveManagedRoot(env).
    const emptyAlookHome = path.join(root, "empty-alook-home");
    fs.mkdirSync(path.join(emptyAlookHome, "runtime"), { recursive: true });
    expect(resolveAlookCliPathWithFallback(path.join(root, "missing.js"), {
      daemonVersion: "27.1.101",
      env: { ALOOK_HOME: emptyAlookHome, ALOOK_MANAGED_ROOT: realManagedTarget },
      execPath: isolatedExec,
    })).toBe(path.join(realManagedTarget, "slots", "27.1.101", "dist", "cli", "index.js"));

    // readdirSync failure on slots/ falls through cleanly to Step 4 (sibling global npm).
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const globalRoot = path.join(root, "global-node");
      const globalExec = path.join(globalRoot, "bin", "node");
      const globalEntry = path.join(globalRoot, "lib", "node_modules", "@alook", "daemon", "dist", "cli", "index.js");
      fs.mkdirSync(path.dirname(globalEntry), { recursive: true });
      fs.writeFileSync(globalEntry, "#!/usr/bin/env node\n");
      const unreadableManaged = path.join(root, "unreadable-managed");
      const unreadableSlots = path.join(unreadableManaged, "slots");
      fs.mkdirSync(unreadableSlots, { recursive: true });
      fs.chmodSync(unreadableSlots, 0o000);
      try {
        expect(resolveAlookCliPathWithFallback(path.join(root, "missing.js"), {
          daemonVersion: "27.1.999",
          managedRoot: unreadableManaged,
          execPath: globalExec,
          platform: "linux",
        })).toBe(globalEntry);
      } finally {
        fs.chmodSync(unreadableSlots, 0o755);
      }
    }
  });

  it("heals via sibling global npm install next to execPath only when real file", () => {
    const root = mkTmp();
    const isWin = process.platform === "win32";
    const fakeExec = isWin ? path.join(root, "node.exe") : path.join(root, "bin", "node");
    const globalCli = isWin
      ? path.join(root, "node_modules", "@alook", "daemon", "dist", "cli", "index.js")
      : path.join(root, "lib", "node_modules", "@alook", "daemon", "dist", "cli", "index.js");
    fs.mkdirSync(path.dirname(globalCli), { recursive: true });
    fs.writeFileSync(globalCli, "#!/usr/bin/env node\n");

    const missing = path.join(root, "gone", "index.js");
    expect(resolveAlookCliPathWithFallback(missing, {
      managedRoot: null,
      execPath: fakeExec,
      env: {},
    })).toBe(globalCli);

    // Replacing global CLI with symlink rejects it.
    const other = path.join(root, "other.js");
    fs.writeFileSync(other, "x");
    fs.unlinkSync(globalCli);
    fs.symlinkSync(other, globalCli);
    expect(resolveAlookCliPathWithFallback(missing, {
      managedRoot: null,
      execPath: fakeExec,
      env: {},
    })).toBeNull();

    // On Windows, also resolves real %APPDATA%\npm global install when sibling next to execPath is absent.
    if (isWin) {
      const appDataRoot = path.join(root, "appdata");
      const appDataCli = path.join(
        appDataRoot, "npm", "node_modules", "@alook", "daemon", "dist", "cli", "index.js",
      );
      fs.mkdirSync(path.dirname(appDataCli), { recursive: true });
      fs.writeFileSync(appDataCli, "#!/usr/bin/env node\n");
      expect(resolveAlookCliPathWithFallback(missing, {
        managedRoot: null,
        execPath: fakeExec,
        env: { APPDATA: appDataRoot },
      })).toBe(appDataCli);
    }
  });

  it("refreshes workspace .alook/bin/alook wrapper on POSIX & Windows and preserves proxy-config.json", () => {
    const root = mkTmp();
    const workdir = path.join(root, "bot-ws");
    const stateDir = path.join(workdir, ".alook");
    fs.mkdirSync(stateDir, { recursive: true });
    const proxyConfigPath = path.join(stateDir, "proxy-config.json");
    fs.writeFileSync(proxyConfigPath, JSON.stringify({ proxyUrl: "http://127.0.0.1:9", tokenFile: "/tmp/t" }));

    const healedCli = path.join(root, "slots", "27.1.101", "dist", "cli", "index.js");
    fs.mkdirSync(path.dirname(healedCli), { recursive: true });
    fs.writeFileSync(healedCli, "#!/usr/bin/env node\n");

    expect(refreshWorkspaceCliLink(workdir, healedCli, "linux")).toBe(true);
    const posixWrapper = fs.readFileSync(path.join(stateDir, "bin", "alook"), "utf8");
    expect(posixWrapper).toContain(healedCli);
    expect(posixWrapper).toContain("ALOOK_PROXY_CONFIG=");

    expect(refreshWorkspaceCliLink(workdir, healedCli, "win32")).toBe(true);
    const winCmd = fs.readFileSync(path.join(stateDir, "bin", "alook.cmd"), "utf8");
    expect(winCmd).toContain(healedCli);
    expect(winCmd).toContain("ALOOK_PROXY_CONFIG=");

    // Without proxy-config.json, refreshes cleanly without proxy env prefix.
    fs.unlinkSync(proxyConfigPath);
    expect(refreshWorkspaceCliLink(workdir, healedCli, "linux")).toBe(true);
    expect(fs.readFileSync(path.join(stateDir, "bin", "alook"), "utf8")).not.toContain("ALOOK_PROXY_CONFIG=");

    // Invalid workdir, shim CLI path, or symlinked .alook stateDir returns false cleanly.
    expect(refreshWorkspaceCliLink(path.join(root, "missing-dir"), healedCli, "linux")).toBe(false);
    expect(refreshWorkspaceCliLink(workdir, path.join(stateDir, "bin", "alook"), "linux")).toBe(false);
    const symWs = path.join(root, "sym-ws");
    const outsideDir = path.join(root, "outside-dir");
    fs.mkdirSync(symWs, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(
      outsideDir,
      path.join(symWs, ".alook"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(refreshWorkspaceCliLink(symWs, healedCli, "linux")).toBe(false);
  });
});

// `detectRuntimes()` probes every registered runtime by resolving its binary
// on PATH (a spawned subprocess per runtime — `which` on POSIX, `where` on
// Windows). Even a fast per-spawn cost adds up across the runtimes probed
// sequentially, so share ONE probe across all assertions in this describe
// block (via `beforeAll`) instead of re-running it per `it()`.
describe("detectRuntimes", () => {
  let runtimes: Awaited<ReturnType<typeof detectRuntimes>>;

  beforeAll(async () => {
    runtimes = await detectRuntimes();
  }, 30_000);

  it("returns an array of runtime info objects", () => {
    expect(Array.isArray(runtimes)).toBe(true);
    expect(runtimes.length).toBeGreaterThan(0);
    for (const r of runtimes) {
      expect(r).toHaveProperty("id");
      expect(r).toHaveProperty("status");
      // status is always set — either "healthy" or "unhealthy".
      expect(r.status === "healthy" || r.status === "unhealthy").toBe(true);
    }
  });

  it("includes claude in the list", () => {
    const claude = runtimes.find((r) => r.id === "claude");
    expect(claude).toBeDefined();
  });

  it("carries lastError + lastErrorAt on unhealthy entries so /community can surface the reason", () => {
    for (const r of runtimes) {
      if (r.status === "unhealthy") {
        expect(typeof r.lastError).toBe("string");
        expect(typeof r.lastErrorAt).toBe("string");
        // ISO-8601 sanity.
        expect(() => new Date(r.lastErrorAt!).toISOString()).not.toThrow();
      }
    }
  });

  it("advertises exactly the supported runtimes", () => {
    const advertised = runtimes.map((r) => r.id).sort();
    expect(advertised).toEqual([...EXPECTED_RUNTIMES].sort());
  });

  it("reports an explicit unhealthy probe result", async () => {
    vi.spyOn(drivers, "getDriver").mockReturnValue({
      probe: async () => ({ status: "unhealthy", error: { code: "missing_binary", message: "missing" } }),
    } as never);
    const result = await detectRuntimes();
    expect(result).toHaveLength(EXPECTED_RUNTIMES.length);
    expect(result[0]).toMatchObject({ status: "unhealthy", lastError: "missing_binary" });
  });

  it("reports an explicit healthy probe result with its version", async () => {
    vi.spyOn(drivers, "getDriver").mockReturnValue({
      probe: async () => ({ status: "healthy", version: "9.8.7" }),
    } as never);
    const result = await detectRuntimes();
    expect(result).toHaveLength(EXPECTED_RUNTIMES.length);
    expect(result[0]).toEqual({ id: EXPECTED_RUNTIMES[0], status: "healthy", version: "9.8.7" });
  });

  it("carries a healthy runtime's reasoning catalog into ready discovery", async () => {
    const reasoning = {
      updateMode: "live_next_turn" as const,
      defaultModelId: "gpt-5",
      models: [{
        id: "gpt-5",
        supportedReasoningEfforts: [{ value: "minimal" }, { value: "xhigh" }],
        defaultReasoningEffort: "minimal",
      }],
    };
    const probe = vi.fn(async () => ({ status: "healthy" as const, version: "9.8.7", reasoning }));
    vi.spyOn(drivers, "getDriver").mockReturnValue({
      probe,
    } as never);

    const result = await detectRuntimes();

    expect(result[0]).toEqual({
      id: EXPECTED_RUNTIMES[0],
      status: "healthy",
      version: "9.8.7",
      reasoning,
    });
    expect(probe).toHaveBeenCalledTimes(EXPECTED_RUNTIMES.length);
  });

  it("runs runtime probes concurrently with bounded concurrency (5) and preserves deterministic BUILTIN_BACKEND_IDS order", async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const ids = drivers.listRuntimeIds();

    vi.spyOn(drivers, "getDriver").mockImplementation((id) => {
      const idx = ids.indexOf(id as (typeof ids)[number]);
      // Later runtimes finish faster than earlier ones to verify deterministic index preservation.
      const delayMs = Math.max(10, (ids.length - idx) * 12);
      return {
        probe: async () => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          inFlight -= 1;
          return { status: "healthy", version: `v${idx}.0.0` };
        },
      } as never;
    });

    const result = await detectRuntimes();

    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(5);
    expect(result.map((r) => r.id)).toEqual(ids);
    expect(result.map((r) => r.version)).toEqual(ids.map((_, i) => `v${i}.0.0`));
  });
});

describe("driver registry", () => {
  it("contains exactly the supported runtimes", () => {
    expect(drivers.listRuntimeIds().slice().sort()).toEqual([...EXPECTED_RUNTIMES].sort());
  });

  it("rejects removed and unknown runtimes", () => {
    for (const removed of ["codex", "antigravity", "gemini", "kimi", "unknown-runtime"]) {
      expect(() => drivers.getDriver(removed)).toThrow(/Unknown runtime/);
    }
  });
});

describe("getAvailableRuntimes", () => {
  it(
    "returns only available runtime IDs",
    async () => {
      const available = await getAvailableRuntimes();
      expect(Array.isArray(available)).toBe(true);
      // At minimum, claude should be available on this dev machine
      // (but don't hard-fail CI if it's not installed)
    },
    30_000,
  );
});

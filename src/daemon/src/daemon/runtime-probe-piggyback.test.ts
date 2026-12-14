import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BackendCapabilities, BackendProbe, BuiltinBackendId } from "@alook/agent-driver";
import {
  probeBuiltinBackendLightweightAsync as probeRuntimeLightweightAsync,
  resolveBuiltinBackendExecutableNoSubprocess as resolveRuntimeBinaryNoSubprocess,
} from "@alook/agent-driver/host";
import type { HostControlChannel, HostReadyRuntime } from "@alook/shared/community-cli-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRouter } from "../manager/agent-router.js";
import type { AgentProcessManager } from "../manager/index.js";
import { LocalMachineService } from "./local-machine-service.js";
import { RuntimeProbePiggyback } from "./runtime-probe-piggyback.js";

const STUB_CAPS: BackendCapabilities = {
  modelSelection: "launchable",
  providerConfiguration: false,
  reasoningEffort: true,
  fastMode: false,
  disallowedTools: false,
  commandOverride: true,
  resume: "by_id",
  sessionLifetime: "persistent",
  midTurnDelivery: "steer",
  interrupt: true,
};

function healthyProbe(
  version: string,
  installMethod: "npm" | "native" = "npm",
  updateCapability: "supported" | "manual" = "supported",
): BackendProbe<BackendCapabilities> {
  return {
    status: "healthy",
    version,
    capabilities: STUB_CAPS,
    installMethod,
    updateCapability,
  };
}

function makeRouter(initial: HostReadyRuntime[]) {
  const sendReady = vi.fn();
  const channel = {
    sendReady,
    onCommand: () => () => {},
    sendAck: () => {},
    reportSession: () => {},
    reportActivity: () => {},
    reportDiagnostics: () => {},
    reportToolApproval: () => {},
    reportRuntimeUpdateStatus: () => {},
  } as unknown as HostControlChannel;
  const manager = {
    snapshot: () => ({ agents: {} }),
  } as unknown as AgentProcessManager;
  const machineService = new LocalMachineService({ runtimeReport: initial });
  const router = new AgentRouter({
    manager,
    channel,
    machineService,
    runtimeReport: initial,
  });
  return { router, machineService, sendReady };
}

const tempDirs: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-piggyback-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("RuntimeProbePiggyback (pure event-driven piggyback, zero timers)", () => {
  it("runs zero subprocess probes and emits zero ready frames when binary realpath + mtimeMs + size are unchanged on session launch", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    try {
      const { router, machineService, sendReady } = makeRouter([
        { id: "claude", status: "healthy", version: "2.1.0", installMethod: "npm", updateCapability: "supported" },
      ]);
      const probeRuntime = vi.fn(async () => healthyProbe("2.1.1"));

      const piggyback = new RuntimeProbePiggyback({
        listRuntimeIds: () => machineService.listRuntimeIds(),
        applyRuntimeProbe: (runtime) => router.applyRuntimeProbe(runtime),
        probeRuntime,
        resolveBinaryPath: () => "/usr/local/bin/claude",
        fs: {
          realpathSync: () => "/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js",
          statSync: () => ({ isFile: () => true, mtimeMs: 1_700_000_000_000, size: 42_000 }),
        },
      });

      piggyback.seedBaselines();
      await piggyback.onSessionLaunch("claude");
      await piggyback.onSessionLaunch("claude");

      expect(probeRuntime).not.toHaveBeenCalled();
      expect(sendReady).not.toHaveBeenCalled();
      expect(setIntervalSpy).not.toHaveBeenCalled();
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("defers probes off the synchronous caller stack, enforces cooldown, and emits ready diff-only", async () => {
    let nowMs = 100_000;
    let realPath = "/home/u/.local/share/claude/versions/2.1.0";
    let mtimeMs = 1_700_000_000_000;
    let nextProbeVersion = "2.1.0";

    const { router, machineService, sendReady } = makeRouter([
      { id: "claude", status: "healthy", version: "2.1.0", installMethod: "native", updateCapability: "supported" },
    ]);
    const probeRuntime = vi.fn(async () => healthyProbe(nextProbeVersion, "native", "supported"));

    const piggyback = new RuntimeProbePiggyback({
      listRuntimeIds: () => machineService.listRuntimeIds(),
      applyRuntimeProbe: (runtime) => router.applyRuntimeProbe(runtime),
      probeRuntime,
      resolveBinaryPath: () => "/home/u/.local/bin/claude",
      fs: {
        realpathSync: () => realPath,
        statSync: () => ({ isFile: () => true, mtimeMs, size: 50_000 }),
      },
      now: () => nowMs,
      launchCooldownMs: 60_000,
    });

    piggyback.seedBaselines();

    // 1. mtimeMs changed, but version stayed 2.1.0 -> deferred off sync stack, runs once, 0 ready frames.
    mtimeMs += 5_000;
    const p1 = piggyback.onSessionLaunch("claude");
    expect(probeRuntime).toHaveBeenCalledTimes(0);
    await p1;
    await Promise.resolve();
    expect(probeRuntime).toHaveBeenCalledTimes(1);
    expect(sendReady).toHaveBeenCalledTimes(0);

    // 2. Binary changes again within 60s cooldown -> skipped (no duplicate probe).
    nowMs += 10_000;
    realPath = "/home/u/.local/share/claude/versions/2.1.1";
    nextProbeVersion = "2.1.1";
    await piggyback.onSessionLaunch("claude");
    expect(probeRuntime).toHaveBeenCalledTimes(1);

    // 3. After cooldown expires, session launch detects new realPath -> probes and emits 1 ready frame with 2.1.1.
    nowMs += 60_000;
    await piggyback.onSessionLaunch("claude");
    await vi.waitFor(() => expect(sendReady).toHaveBeenCalledTimes(1));
    expect(probeRuntime).toHaveBeenCalledTimes(2);
    expect(router.buildReady().runtimeReport).toContainEqual(
      expect.objectContaining({ id: "claude", version: "2.1.1", installMethod: "native", updateCapability: "supported" }),
    );
  });

  it("commits pre-probe fingerprint only on success so concurrent upgrades and transient probe errors are never dropped", async () => {
    let nowMs = 100_000;
    let mtimeMs = 1_000;
    let attempt = 0;

    const { router, machineService, sendReady } = makeRouter([
      { id: "claude", status: "healthy", version: "2.1.0", installMethod: "npm", updateCapability: "supported" },
    ]);

    let releaseFirstProbe!: () => void;
    const firstProbeGate = new Promise<void>((resolve) => {
      releaseFirstProbe = resolve;
    });

    const probeRuntime = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        await firstProbeGate;
        return healthyProbe("2.1.0", "npm", "supported");
      }
      if (attempt === 2) {
        throw new Error("ETXTBSY");
      }
      return healthyProbe("2.1.2", "npm", "supported");
    });

    const piggyback = new RuntimeProbePiggyback({
      listRuntimeIds: () => machineService.listRuntimeIds(),
      applyRuntimeProbe: (runtime) => router.applyRuntimeProbe(runtime),
      probeRuntime,
      resolveBinaryPath: () => "/usr/local/bin/claude",
      fs: {
        realpathSync: (p) => p,
        statSync: () => ({ isFile: () => true, mtimeMs, size: 100 }),
      },
      now: () => nowMs,
      launchCooldownMs: 60_000,
    });

    piggyback.seedBaselines();

    const reconnectPromise = piggyback.onReconnect();
    await vi.waitFor(() => expect(probeRuntime).toHaveBeenCalledTimes(1));

    mtimeMs = 2_000;
    const coalesced = piggyback.onSessionLaunch("claude");
    releaseFirstProbe();
    await Promise.all([reconnectPromise, coalesced]);
    expect(machineService.getRuntime("claude")?.version).toBe("2.1.0");

    nowMs += 60_000;
    await piggyback.onSessionLaunch("claude");
    expect(probeRuntime).toHaveBeenCalledTimes(2);

    nowMs += 60_000;
    await piggyback.onSessionLaunch("claude");
    await vi.waitFor(() => expect(sendReady).toHaveBeenCalledTimes(1));
    expect(probeRuntime).toHaveBeenCalledTimes(3);
    expect(machineService.getRuntime("claude")?.version).toBe("2.1.2");
  });

  it("detects Windows .cmd shim target script changes without re-reading the shim on hot-path launches", async () => {
    const npmDir = "C:\\Users\\alice\\AppData\\Roaming\\npm";
    const cmdPath = `${npmDir}\\codex.cmd`;
    const targetPath = `${npmDir}\\node_modules\\@openai\\codex\\bin\\codex.js`;

    let targetMtime = 1_000;
    let readCount = 0;

    const { router, machineService, sendReady } = makeRouter([
      { id: "codex-cli", status: "healthy", version: "0.98.0", installMethod: "npm", updateCapability: "supported" },
    ]);
    const probeRuntime = vi.fn(async () => healthyProbe("0.99.0", "npm", "supported"));

    const piggyback = new RuntimeProbePiggyback({
      platform: "win32",
      listRuntimeIds: () => machineService.listRuntimeIds(),
      applyRuntimeProbe: (runtime) => router.applyRuntimeProbe(runtime),
      probeRuntime,
      resolveBinaryPath: () => cmdPath,
      fs: {
        existsSync: (p) => p === cmdPath || p === targetPath,
        readFileSync: (p) => {
          readCount += 1;
          return p === cmdPath
            ? `@ECHO off\r\n"%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`
            : "";
        },
        realpathSync: (p) => p,
        statSync: (p) => ({
          isFile: () => true,
          mtimeMs: p === targetPath ? targetMtime : 500,
          size: 120,
        }),
      },
    });

    piggyback.seedBaselines();
    const readsAfterSeed = readCount;

    await piggyback.onSessionLaunch("codex");
    expect(readCount).toBe(readsAfterSeed);
    expect(probeRuntime).not.toHaveBeenCalled();

    targetMtime = 2_000;
    await piggyback.onSessionLaunch("codex");
    await vi.waitFor(() => expect(sendReady).toHaveBeenCalledTimes(1));
    expect(probeRuntime).toHaveBeenCalledWith("codex-cli");
    expect(machineService.getRuntime("codex-cli")?.version).toBe("0.99.0");
  });

  it("piggybacks lightweight re-probe on discover_models (5-min cooldown), WS reconnect, missing->installed transition, and respects isStopping", async () => {
    let nowMs = 1_000_000;
    let codexVersion = "0.98.0";
    let stopping = false;
    let binaryPresent = false;

    const { router, machineService, sendReady } = makeRouter([
      { id: "codex-cli", status: "healthy", version: "0.98.0", installMethod: "npm", updateCapability: "supported" },
    ]);
    const probeRuntime = vi.fn(async (_id: BuiltinBackendId) => healthyProbe(codexVersion, "npm", "supported"));

    const piggyback = new RuntimeProbePiggyback({
      listRuntimeIds: () => machineService.listRuntimeIds(),
      applyRuntimeProbe: (runtime) => router.applyRuntimeProbe(runtime),
      probeRuntime,
      resolveBinaryPath: () => (binaryPresent ? "/opt/homebrew/bin/codex" : null),
      fs: {
        realpathSync: (p) => p,
        statSync: () => ({ isFile: () => true, mtimeMs: 1_000, size: 100 }),
      },
      now: () => nowMs,
      isStopping: () => stopping,
      machineRefreshCooldownMs: 5 * 60_000,
      reconnectCooldownMs: 10_000,
      launchCooldownMs: 60_000,
    });

    piggyback.seedBaselines();

    binaryPresent = true;
    codexVersion = "0.99.0";
    await piggyback.onSessionLaunch("codex-cli");
    await vi.waitFor(() => expect(sendReady).toHaveBeenCalledTimes(1));
    expect(machineService.getRuntime("codex-cli")?.version).toBe("0.99.0");

    await piggyback.onDiscoverModels();
    expect(probeRuntime).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    expect(sendReady).toHaveBeenCalledTimes(1);

    nowMs += 60_000;
    codexVersion = "1.0.0";
    await piggyback.onDiscoverModels();
    expect(probeRuntime).toHaveBeenCalledTimes(2);

    await piggyback.onReconnect();
    await vi.waitFor(() => expect(sendReady).toHaveBeenCalledTimes(2));
    expect(probeRuntime).toHaveBeenCalledTimes(3);
    expect(machineService.getRuntime("codex-cli")?.version).toBe("1.0.0");

    stopping = true;
    nowMs += 10 * 60_000;
    await piggyback.onDiscoverModels();
    await piggyback.onReconnect();
    await piggyback.onSessionLaunch("codex-cli");
    expect(probeRuntime).toHaveBeenCalledTimes(3);
  });

  it("skips piggyback probing for a runtime currently undergoing one-click update", async () => {
    const { router, machineService, sendReady } = makeRouter([
      { id: "claude", status: "healthy", version: "2.1.0", installMethod: "npm", updateCapability: "supported" },
    ]);
    const probeRuntime = vi.fn(async () => healthyProbe("2.1.5"));
    let updating = true;
    let mtimeMs = 1_000;

    const piggyback = new RuntimeProbePiggyback({
      listRuntimeIds: () => machineService.listRuntimeIds(),
      applyRuntimeProbe: (runtime) => router.applyRuntimeProbe(runtime),
      isRuntimeUpdating: (id) => id === "claude" && updating,
      probeRuntime,
      resolveBinaryPath: () => "/usr/local/bin/claude",
      fs: {
        realpathSync: (p) => p,
        statSync: () => ({ isFile: () => true, mtimeMs, size: 100 }),
      },
    });

    piggyback.seedBaselines();
    mtimeMs = 2_000;
    await piggyback.onSessionLaunch("claude");
    await piggyback.onDiscoverModels();
    expect(probeRuntime).not.toHaveBeenCalled();
    expect(sendReady).not.toHaveBeenCalled();

    updating = false;
    piggyback.recordRuntimeUpdated("claude");
    await piggyback.onSessionLaunch("claude");
    expect(probeRuntime).not.toHaveBeenCalled();
  });

  it("resolves executable binaries from PATH (honoring X_OK, PATHEXT, cursor-agent) and user-local fallbacks without spawning subprocesses", () => {
    const virtualNonExec = "/tmp/alook-non-exec";
    const virtualBin = "/tmp/alook-bin";
    const virtualHome = "/Users/alice";
    const virtualFiles = new Set([
      `${virtualNonExec}/codex`,
      `${virtualBin}/codex`,
      `${virtualBin}/agent`,
      `${virtualHome}/.local/bin/claude`,
      `${virtualHome}/.local/bin/cursor-agent`,
    ]);
    const virtualFs = {
      existsSync: (p: string) => virtualFiles.has(p),
      statSync: () => ({ isFile: () => true, mtimeMs: 1, size: 1 }),
      accessSync: (p: string) => {
        if (p === `${virtualNonExec}/codex`) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      },
    };

    expect(
      resolveRuntimeBinaryNoSubprocess("codex-cli", {
        platform: "darwin",
        env: { PATH: `${virtualNonExec}:${virtualBin}` },
        homeDir: virtualHome,
        fs: virtualFs,
      }),
    ).toBe(`${virtualBin}/codex`);

    expect(
      resolveRuntimeBinaryNoSubprocess("claude", {
        platform: "darwin",
        env: { PATH: "" },
        homeDir: virtualHome,
        fs: virtualFs,
      }),
    ).toBe(`${virtualHome}/.local/bin/claude`);

    expect(
      resolveRuntimeBinaryNoSubprocess("cursor", {
        platform: "darwin",
        env: { PATH: virtualBin },
        homeDir: virtualHome,
        fs: virtualFs,
      }),
    ).toBe(`${virtualHome}/.local/bin/cursor-agent`);

    if (process.platform !== "win32") {
      const dir = mkTmp();
      const nonExecDir = path.join(dir, "non-exec");
      const binDir = path.join(dir, "bin");
      fs.mkdirSync(nonExecDir, { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });

      fs.writeFileSync(path.join(nonExecDir, "codex"), "not executable", { mode: 0o644 });
      const codexBin = path.join(binDir, "codex");
      fs.writeFileSync(codexBin, "#!/bin/sh\n", { mode: 0o755 });

      const localBin = path.join(dir, ".local", "bin");
      fs.mkdirSync(localBin, { recursive: true });
      const claudeBin = path.join(localBin, "claude");
      const cursorBin = path.join(localBin, "cursor-agent");
      fs.writeFileSync(claudeBin, "#!/bin/sh\n", { mode: 0o755 });
      fs.writeFileSync(cursorBin, "#!/bin/sh\n", { mode: 0o755 });
      fs.writeFileSync(path.join(binDir, "agent"), "#!/bin/sh\n", { mode: 0o755 });

      expect(
        resolveRuntimeBinaryNoSubprocess("codex-cli", {
          platform: process.platform,
          env: { PATH: `${nonExecDir}:${binDir}` },
          homeDir: dir,
        }),
      ).toBe(codexBin);

      expect(
        resolveRuntimeBinaryNoSubprocess("claude", {
          platform: process.platform,
          env: { PATH: "" },
          homeDir: dir,
        }),
      ).toBe(claudeBin);

      expect(
        resolveRuntimeBinaryNoSubprocess("cursor", {
          platform: process.platform,
          env: { PATH: binDir },
          homeDir: dir,
        }),
      ).toBe(cursorBin);
    } else {
      const dir = mkTmp();
      const binDir = path.join(dir, "bin");
      const localBin = path.join(dir, ".local", "bin");
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(localBin, { recursive: true });
      const codexCmd = path.join(binDir, "codex.cmd");
      const claudeExe = path.join(localBin, "claude.exe");
      fs.writeFileSync(codexCmd, "@ECHO off\r\n");
      fs.writeFileSync(claudeExe, "binary");

      expect(
        resolveRuntimeBinaryNoSubprocess("codex-cli", {
          platform: "win32",
          env: { Path: binDir, PATHEXT: ".EXE;.CMD;.BAT" },
          homeDir: dir,
        }),
      ).toBe(codexCmd);

      expect(
        resolveRuntimeBinaryNoSubprocess("claude", {
          platform: "win32",
          env: { Path: "" },
          homeDir: dir,
        }),
      ).toBe(claudeExe);
    }

    const winCmd = "C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.cmd";
    expect(
      resolveRuntimeBinaryNoSubprocess("codex-cli", {
        platform: "win32",
        env: { Path: "C:\\Users\\alice\\AppData\\Roaming\\npm", pathext: "" },
        homeDir: "C:\\Users\\alice",
        fs: {
          existsSync: (p) => p === winCmd,
          statSync: () => ({ isFile: () => true, mtimeMs: 1, size: 1 }),
        },
      }),
    ).toBe(winCmd);

    const claudeApp = "/Applications/Claude Code URL Handler.app/Contents/MacOS/claude";
    expect(
      resolveRuntimeBinaryNoSubprocess("claude", {
        platform: "darwin",
        env: { PATH: "" },
        homeDir: "/Users/alice",
        fs: {
          existsSync: (p) => p === claudeApp,
          statSync: () => ({ isFile: () => true, mtimeMs: 1, size: 1 }),
          accessSync: () => {},
        },
      }),
    ).toBe(claudeApp);

    const winAgy = "C:\\Users\\alice\\AppData\\Local\\agy\\bin\\agy.exe";
    expect(
      resolveRuntimeBinaryNoSubprocess("agy", {
        platform: "win32",
        env: { Path: "", LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
        homeDir: "C:\\Users\\alice",
        fs: {
          existsSync: (p) => p === winAgy,
          statSync: () => ({ isFile: () => true, mtimeMs: 1, size: 1 }),
        },
      }),
    ).toBe(winAgy);

    // Windows agy fallback still resolves when LOCALAPPDATA is unset (falls back to home\AppData\Local).
    expect(
      resolveRuntimeBinaryNoSubprocess("agy", {
        platform: "win32",
        env: { Path: "" },
        homeDir: "C:\\Users\\alice",
        fs: {
          existsSync: (p) => p === winAgy,
          statSync: () => ({ isFile: () => true, mtimeMs: 1, size: 1 }),
        },
      }),
    ).toBe(winAgy);
  });

  it("never downgrades healthy runtimes or commits fingerprints on transient non-throwing unhealthy probes (ETXTBSY/timeout), never promotes ACP-gated runtimes, and emits 0 ready frames for missing->missing", async () => {
    let nowMs = 100_000;
    let mtimeMs = 1_000;
    let claudeCalls = 0;

    const { router, machineService, sendReady } = makeRouter([
      { id: "claude", status: "healthy", version: "2.1.0", installMethod: "npm", updateCapability: "supported" },
      { id: "agy", status: "unhealthy", lastError: "agy_acp_incompatible" },
      { id: "opencode", status: "unhealthy", lastError: "not_on_path" },
    ]);

    const probeRuntime = vi.fn(async (id: BuiltinBackendId): Promise<BackendProbe<BackendCapabilities>> => {
      if (id === "claude") {
        claudeCalls += 1;
        if (claudeCalls === 1) {
          return {
            status: "unhealthy",
            error: { category: "runtime_unavailable", code: "ETXTBSY", message: "text file busy", retryable: true },
            capabilities: STUB_CAPS,
          };
        }
        if (claudeCalls === 2) {
          return {
            status: "unhealthy",
            error: { category: "runtime_unavailable", code: "probe_timeout", message: "timed out", retryable: true },
            capabilities: STUB_CAPS,
          };
        }
        return healthyProbe("2.1.5", "npm", "supported");
      }
      if (id === "agy") {
        return healthyProbe("1.6.0", "npm", "manual");
      }
      return {
        status: "unhealthy",
        error: { category: "runtime_unavailable", code: "not_found", message: "missing", retryable: true },
        capabilities: STUB_CAPS,
      };
    });

    const piggyback = new RuntimeProbePiggyback({
      listRuntimeIds: () => machineService.listRuntimeIds(),
      getKnownRuntime: (id) => machineService.getRuntime(id),
      applyRuntimeProbe: (runtime) => router.applyRuntimeProbe(runtime),
      probeRuntime,
      resolveBinaryPath: (id) => (id === "opencode" ? null : `/usr/local/bin/${id}`),
      fs: {
        realpathSync: (p) => p,
        statSync: () => ({ isFile: () => true, mtimeMs, size: 100 }),
      },
      now: () => nowMs,
      launchCooldownMs: 60_000,
    });

    piggyback.seedBaselines();

    mtimeMs = 2_000;
    await piggyback.onReconnect();
    await Promise.resolve();
    expect(machineService.getRuntime("claude")?.status).toBe("healthy");
    expect(machineService.getRuntime("claude")?.version).toBe("2.1.0");
    expect(machineService.getRuntime("agy")?.status).toBe("unhealthy");
    expect(machineService.getRuntime("agy")?.lastError).toBe("agy_acp_incompatible");
    expect(machineService.getRuntime("opencode")?.lastError).toBe("not_on_path");
    expect(sendReady).toHaveBeenCalledTimes(0);

    await piggyback.onSessionLaunch("claude");
    await Promise.resolve();
    expect(claudeCalls).toBe(2);
    expect(machineService.getRuntime("claude")?.status).toBe("healthy");
    expect(sendReady).toHaveBeenCalledTimes(0);

    nowMs += 60_000;
    await piggyback.onSessionLaunch("claude");
    await vi.waitFor(() => expect(sendReady).toHaveBeenCalledTimes(1));
    expect(claudeCalls).toBe(3);
    expect(machineService.getRuntime("claude")?.version).toBe("2.1.5");
  });

  it.skipIf(process.platform === "win32")(
    "probeRuntimeLightweightAsync runs async execFile with CI=1, verifies pi sibling package.json, and definitively rejects unsupported opencode v3",
    async () => {
    const dir = mkTmp();
    const okScript = path.join(dir, "opencode-v2");
    fs.writeFileSync(
      okScript,
      `#!/bin/sh\nif [ "$CI" != "1" ]; then exit 2; fi\necho "opencode 2.4.1"\n`,
      { mode: 0o755 },
    );
    const okProbe = await probeRuntimeLightweightAsync("opencode", {
      execPath: okScript,
      shimTargetPath: null,
      platform: "darwin",
      env: { PATH: process.env.PATH },
      homeDir: dir,
    });
    expect(okProbe.status).toBe("healthy");
    if (okProbe.status === "healthy") {
      expect(okProbe.version).toBe("opencode 2.4.1");
    }

    const badScript = path.join(dir, "opencode-v3");
    fs.writeFileSync(
      badScript,
      `#!/bin/sh\necho "opencode 3.0.0"\n`,
      { mode: 0o755 },
    );
    const badProbe = await probeRuntimeLightweightAsync("opencode", {
      execPath: badScript,
      shimTargetPath: null,
      platform: "darwin",
      env: { PATH: process.env.PATH },
      homeDir: dir,
    });
    expect(badProbe.status).toBe("unhealthy");
    if (badProbe.status === "unhealthy") {
      expect(badProbe.error.code).toBe("unsupported_opencode_cli_version");
    }

    let nowMs = 100_000;
    const opencodeLink = path.join(dir, "opencode");
    fs.symlinkSync(okScript, opencodeLink);
    const { router, machineService, sendReady } = makeRouter([
      { id: "opencode", status: "healthy", version: "opencode 2.4.1", installMethod: "native", updateCapability: "supported" },
    ]);
    const piggyback = new RuntimeProbePiggyback({
      listRuntimeIds: () => machineService.listRuntimeIds(),
      getKnownRuntime: (id) => machineService.getRuntime(id),
      applyRuntimeProbe: (runtime) => router.applyRuntimeProbe(runtime),
      resolveBinaryPath: () => opencodeLink,
      platform: "darwin",
      env: { PATH: process.env.PATH },
      homeDir: dir,
      now: () => nowMs,
      launchCooldownMs: 60_000,
    });
    piggyback.seedBaselines();

    // Retarget symlink from v2 to unsupported v3 -> onSessionLaunch detects realpath change and definitively downgrades.
    fs.unlinkSync(opencodeLink);
    fs.symlinkSync(badScript, opencodeLink);
    await piggyback.onSessionLaunch("opencode");
    await vi.waitFor(() => expect(sendReady).toHaveBeenCalledTimes(1));
    expect(machineService.getRuntime("opencode")).toMatchObject({
      status: "unhealthy",
      lastError: "unsupported_opencode_cli_version",
    });

    // Fingerprint was committed for badScript -> launching again after cooldown does NOT re-probe or re-emit.
    nowMs += 60_000;
    await piggyback.onSessionLaunch("opencode");
    await Promise.resolve();
    expect(sendReady).toHaveBeenCalledTimes(1);

    // Pure-JS `pi` probe finds sibling node_modules/@earendil-works/pi-coding-agent/package.json (no subprocess).
    const piRoot = path.join(dir, "pi-prefix");
    const piBinDir = path.join(piRoot, "bin");
    const piPkgDir = path.join(piRoot, "node_modules", "@earendil-works", "pi-coding-agent");
    fs.mkdirSync(piBinDir, { recursive: true });
    fs.mkdirSync(piPkgDir, { recursive: true });
    const piBin = path.join(piBinDir, "pi");
    fs.writeFileSync(piBin, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    fs.writeFileSync(path.join(piPkgDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.92.0" }));

    const piProbe = await probeRuntimeLightweightAsync("pi", {
      execPath: piBin,
      shimTargetPath: null,
      platform: "darwin",
      env: {},
      homeDir: dir,
    });
    expect(piProbe.status).toBe("healthy");
    if (piProbe.status === "healthy") {
      expect(piProbe.version).toBe("0.92.0");
    }
  });
});

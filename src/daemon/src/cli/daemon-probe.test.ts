import { describe, it, expect, vi, afterEach } from "vitest";
import type { BackendCapabilities, BackendProbe } from "@alook/agent-driver";
import { daemonProbe, UnknownBackendError } from "./daemon-probe.js";
import { main } from "./index.js";

const DUMMY_CAPS = {} as BackendCapabilities;

describe("daemonProbe", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("probes all backends in login shell env and restores process.env afterwards", async () => {
    const previousMarker = process.env.ALOOK_PROBE_TEMP_TEST;
    delete process.env.ALOOK_PROBE_TEMP_TEST;

    const observedEnvValues: Array<string | undefined> = [];
    const report = await daemonProbe({
      listIds: () => ["claude", "cursor", "codex-cli"],
      readEnvironment: async () => ({
        ...process.env,
        ALOOK_PROBE_TEMP_TEST: "from-login-shell",
      }),
      probeBackend: async (id): Promise<BackendProbe<BackendCapabilities>> => {
        observedEnvValues.push(process.env.ALOOK_PROBE_TEMP_TEST);
        if (id === "claude") {
          return { status: "healthy", version: "1.2.3", capabilities: DUMMY_CAPS };
        }
        if (id === "cursor") {
          return {
            status: "unhealthy",
            capabilities: DUMMY_CAPS,
            error: {
              category: "runtime_unavailable",
              code: "cli_missing",
              message: "cursor CLI not found on PATH",
              retryable: false,
            },
          };
        }
        throw Object.assign(new Error("spawn failed"), { code: "ENOENT" });
      },
    });

    expect(observedEnvValues).toEqual([
      "from-login-shell",
      "from-login-shell",
      "from-login-shell",
    ]);
    expect(process.env.ALOOK_PROBE_TEMP_TEST).toBe(previousMarker);
    expect(report).toEqual({
      envSource: "login_shell",
      backends: [
        { id: "claude", status: "healthy", version: "1.2.3" },
        {
          id: "cursor",
          status: "unhealthy",
          error: { code: "cli_missing", message: "cursor CLI not found on PATH" },
        },
        {
          id: "codex-cli",
          status: "unhealthy",
          error: { code: "ENOENT", message: "spawn failed" },
        },
      ],
    });
  });

  it("probes a single requested backend and omits version when undefined", async () => {
    const probeBackend = vi.fn(async (): Promise<BackendProbe<BackendCapabilities>> => ({
      status: "healthy",
      capabilities: DUMMY_CAPS,
    }));

    const report = await daemonProbe({
      backend: "agy",
      currentEnv: true,
      listIds: () => ["claude", "agy"],
      probeBackend,
    });

    expect(probeBackend).toHaveBeenCalledTimes(1);
    expect(probeBackend).toHaveBeenCalledWith("agy");
    expect(report).toEqual({
      envSource: "current_process",
      backends: [{ id: "agy", status: "healthy" }],
    });
  });

  it("falls back to current_process when login shell env cannot be loaded", async () => {
    const report = await daemonProbe({
      backend: "claude",
      listIds: () => ["claude"],
      readEnvironment: async () => {
        throw new Error("environment_unavailable");
      },
      probeBackend: async () => ({
        status: "healthy",
        version: "2.0.0",
        capabilities: DUMMY_CAPS,
      }),
    });

    expect(report).toEqual({
      envSource: "current_process",
      envFallbackReason: "login_shell_unavailable",
      backends: [{ id: "claude", status: "healthy", version: "2.0.0" }],
    });
  });

  it("throws UnknownBackendError for an unsupported backend id", async () => {
    await expect(
      daemonProbe({
        backend: "not-a-backend",
        listIds: () => ["claude", "cursor"],
      }),
    ).rejects.toThrow(UnknownBackendError);

    try {
      await daemonProbe({
        backend: "not-a-backend",
        listIds: () => ["claude", "cursor"],
      });
    } catch (err) {
      expect(err).toBeInstanceOf(UnknownBackendError);
      expect((err as UnknownBackendError).available).toEqual(["claude", "cursor"]);
    }
  });

  it("CLI `daemon probe --backend unknown` returns a structured error envelope with hint", async () => {
    let stdout = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });

    await main(["daemon", "probe", "--backend", "nonexistent-backend", "--current-env"]);

    const parsed = JSON.parse(stdout.trim()) as { error?: string; hint?: string };
    expect(parsed.error).toContain('unknown backend "nonexistent-backend"');
    expect(parsed.hint).toContain("available backends:");
    expect(parsed.hint).toContain("claude");
    expect(parsed.hint).toContain("codex-app");
    expect(parsed.hint).toContain("codex-cli");
    expect(parsed.hint).not.toMatch(/\bcodex\b(?!-)/);
  });

  it("rejects the retired legacy `codex` backend id via `daemon probe --backend codex`", async () => {
    let stdout = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });

    await main(["daemon", "probe", "--backend", "codex", "--current-env"]);

    const parsed = JSON.parse(stdout.trim()) as { error?: string; hint?: string };
    expect(parsed.error).toContain('unknown backend "codex"');
    expect(parsed.hint).toContain("codex-app");
    expect(parsed.hint).toContain("codex-cli");
  });

  it("surfaces claude_root_not_allowed code and actionable remediation message from daemonProbe", async () => {
    const remediation =
      "Claude Code cannot run as root (uid=0) with --dangerously-skip-permissions. "
      + "Run the Alook daemon as a non-root user, or set IS_SANDBOX=1 inside an isolated container or sandbox.";
    const report = await daemonProbe({
      backend: "claude",
      currentEnv: true,
      listIds: () => ["claude"],
      probeBackend: async () => ({
        status: "unhealthy",
        capabilities: DUMMY_CAPS,
        error: {
          category: "runtime_unavailable",
          code: "claude_root_not_allowed",
          message: remediation,
          retryable: true,
        },
      }),
    });
    expect(report.backends).toEqual([
      {
        id: "claude",
        status: "unhealthy",
        error: {
          code: "claude_root_not_allowed",
          message: remediation,
        },
      },
    ]);
  });
});

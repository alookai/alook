import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

const mockRunPreparedDaemon = vi.hoisted(() => vi.fn());

vi.mock("./daemon-runner", async (importOriginal) => ({
  ...await importOriginal<typeof import("./daemon-runner")>(),
  runPreparedDaemon: mockRunPreparedDaemon,
}));

vi.mock("../discovery", async (importOriginal) => ({
  ...await importOriginal<typeof import("../discovery")>(),
  detectRuntimes: vi.fn(async () => []),
  resolveAlookCliPathWithFallback: vi.fn(() => undefined),
}));

import { daemonStart, daemonStartById, daemonStatus } from "./daemon-start";
import { credentialFilePathByMachineId, savedDaemonMachineIds } from "./daemon-state";
import { readDaemonVersion } from "../version";

describe("daemonStart — credentialFilePath by machineId", () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-daemon-test-"));
  });

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it("enumerates saved machine names without parsing credential contents", () => {
    expect(savedDaemonMachineIds({ baseDir })).toEqual([]);
    const directory = path.join(baseDir, "daemons");
    fs.mkdirSync(directory);
    for (const name of ["cm_zzzzzzzz.credential.json", "cm_abcdefgh.credential.json", "cm_x.credential.json", "notes.txt"]) {
      fs.writeFileSync(path.join(directory, name), "not JSON");
    }
    expect(savedDaemonMachineIds({ baseDir })).toEqual(["cm_abcdefgh", "cm_zzzzzzzz"]);
  });

  it("does not hide an unreadable saved-machine directory as an empty list", () => {
    fs.writeFileSync(path.join(baseDir, "daemons"), "not a directory");
    expect(() => savedDaemonMachineIds({ baseDir })).toThrow();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("reports permission failure while traversing the saved-machine directory", () => {
    const directory = path.join(baseDir, "daemons");
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "cm_abcdefgh.credential.json"), "not JSON");
    expect(savedDaemonMachineIds({ baseDir })).toEqual(["cm_abcdefgh"]);
    const mode = fs.statSync(baseDir).mode & 0o777;
    try {
      fs.chmodSync(baseDir, 0);
      expect(() => savedDaemonMachineIds({ baseDir })).toThrow(expect.objectContaining({ code: "EACCES" }));
    } finally { fs.chmodSync(baseDir, mode); }
  });

  it("derives path from machineId, not from the CLI arg", () => {
    const machineId = "cm_abc12345";
    const p1 = credentialFilePathByMachineId(baseDir, machineId);
    const p2 = credentialFilePathByMachineId(baseDir, machineId);
    expect(p1).toBe(p2);
    expect(p1).toContain(`${machineId}.credential.json`);
  });

  it.each([
    "../outside",
    "/tmp/outside",
    "cm_bad\\segment",
    `cm_${"a".repeat(65)}`,
  ])("rejects an unsafe machine id inside the exported path builder: %s", (machineId) => {
    expect(() => credentialFilePathByMachineId(baseDir, machineId)).toThrow(
      "invalid machine identity returned by server",
    );
  });
});

describe("daemonStatus — reads snapshot + always flags freshness (batch E2)", () => {
  let baseDir: string;
  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-status-test-"));
  });
  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  // Per-key layout (C0): status lives at daemons/<id>/status.json.
  const ID = "cm_status_test_123";
  const daemonSubdir = () => path.join(baseDir, "daemons", ID);
  const writeSnap = (writtenAt: number, agentSummary?: { total: number | null; running: number }) => {
    const dir = daemonSubdir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "status.json"),
      JSON.stringify({
        writtenAt,
        ...(agentSummary ? { agentSummary } : {}),
        agents: [
          { agentId: "a1", status: "running", derivedActivity: "idle", turnActive: false, inbox: 0, sinceProgressMs: 10, stoppingSince: null },
        ],
      }),
    );
  };

  it("missing file → freshness 'missing', found false, no throw", () => {
    const r = daemonStatus({ id: ID, baseDir, now: () => 1000 });
    expect(r.found).toBe(false);
    expect(r.freshness).toBe("missing");
    expect(r.agents).toEqual([]);
  });

  it("recent snapshot → 'fresh' with the agent projection + age", () => {
    writeSnap(1000, { total: 4, running: 2 });
    const r = daemonStatus({ id: ID, baseDir, now: () => 3000 }); // 2s old
    expect(r.found).toBe(true);
    expect(r.freshness).toBe("fresh");
    expect(r.ageMs).toBe(2000);
    expect(r.agentSummary).toEqual({ total: 4, running: 2 });
    expect(r.agents[0]?.agentId).toBe("a1");
    expect(r.agents[0]?.derivedActivity).toBe("idle");
  });

  it("keeps an unknown authoritative total distinct from zero", () => {
    writeSnap(1000, { total: null, running: 0 });
    const r = daemonStatus({ id: ID, baseDir, now: () => 1000 });

    expect(r.agentSummary).toEqual({ total: null, running: 0 });
  });

  it("recent snapshot resolvable WITHOUT an id when only one daemon exists (auto-pick)", () => {
    writeSnap(1000);
    const r = daemonStatus({ baseDir, now: () => 3000 });
    expect(r.found).toBe(true);
    expect(r.agents[0]?.agentId).toBe("a1");
  });

  it("old snapshot → 'stale' (never mistaken for live truth)", () => {
    writeSnap(1000);
    const r = daemonStatus({ id: ID, baseDir, now: () => 1000 + 60_000 }); // 60s old
    expect(r.freshness).toBe("stale");
    expect(r.ageMs).toBe(60_000);
    expect(r.found).toBe(true); // still returns the last-known frame
  });

  it("corrupt/half-written file → treated as missing, no throw", () => {
    const dir = daemonSubdir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "status.json"), "{ not valid json");
    const r = daemonStatus({ id: ID, baseDir, now: () => 1000 });
    expect(r.found).toBe(false);
    expect(r.freshness).toBe("missing");
  });

  it("multiple daemons + no id → ambiguous (per-daemon status can't guess which)", () => {
    // Two daemons each with their own status.json subdir.
    for (const id of ["aaaaaaaaaaaa", "bbbbbbbbbbbb"]) {
      const dir = path.join(baseDir, "daemons", id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ writtenAt: 1000, agents: [] }));
    }
    const r = daemonStatus({ baseDir, now: () => 1000 });
    expect(r.found).toBe(false);
    expect(r.ambiguous).toBe(true);
    expect(r.availableIds?.sort()).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
  });

  it.each([
    "../outside",
    "/tmp/outside",
    "cm_bad\\segment",
    `cm_${"a".repeat(65)}`,
  ])("rejects an unsafe explicit id before status-file access: %s", (id) => {
    expect(() => daemonStatus({ id, baseDir, now: () => 1000 })).toThrow("invalid daemon id");
  });

  it("ignores unsafe directory names when auto-selecting status", () => {
    writeSnap(1000);
    const unsafeDir = path.join(baseDir, "daemons", "not-a-daemon-id");
    fs.mkdirSync(unsafeDir, { recursive: true });
    fs.writeFileSync(path.join(unsafeDir, "status.json"), JSON.stringify({ writtenAt: 1000, agents: [] }));
    const r = daemonStatus({ baseDir, now: () => 1000 });
    expect(r.found).toBe(true);
    expect(r.ambiguous).toBeUndefined();
    expect(r.agents[0]?.agentId).toBe("a1");
  });
});

describe("daemonStart — best-effort ownerUserId backfill for legacy saved machines", () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-backfill-test-"));
    mockRunPreparedDaemon.mockReset();
    mockRunPreparedDaemon.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  function writeLegacyCredential(machineId: string, credential: string): string {
    const credPath = credentialFilePathByMachineId(baseDir, machineId);
    fs.mkdirSync(path.dirname(credPath), { recursive: true });
    fs.writeFileSync(credPath, JSON.stringify({
      schemaVersion: 1,
      credential,
      machineId,
      serverUrl: "http://server.local",
      wsUrl: "ws://server.local",
      daemonVersion: readDaemonVersion(),
    }), { mode: 0o600 });
    return credPath;
  }

  it("backfills ownerUserId from /api/community/daemon/identity and persists it for already-paired machines", async () => {
    const machineId = "cm_legacy_pair_1";
    const credPath = writeLegacyCredential(machineId, "cmk_legacy_secret_1");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(
      JSON.stringify({ machineId, ownerUserId: "u_owner_backfilled" }),
      { status: 200, headers: { "content-type": "application/json" } },
    ));

    await daemonStart({
      machineKey: "cmk_legacy_secret_1",
      serverUrl: "http://server.local",
      wsUrl: "ws://server.local",
      baseDir,
      foreground: true,
    });

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0]?.[0]).toBe("http://server.local/api/community/daemon/identity");
    expect(mockRunPreparedDaemon).toHaveBeenCalledWith(
      expect.objectContaining({ machineId, ownerUserId: "u_owner_backfilled" }),
      expect.any(Object),
    );
    const persisted = JSON.parse(fs.readFileSync(credPath, "utf8")) as Record<string, unknown>;
    expect(persisted.machineId).toBe(machineId);
    expect(persisted.ownerUserId).toBe("u_owner_backfilled");
  });

  it("never blocks daemon startup when best-effort /identity backfill fails offline", async () => {
    const machineId = "cm_legacy_pair_2";
    const credPath = writeLegacyCredential(machineId, "cmk_legacy_secret_2");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNREFUSED offline"));

    await daemonStart({
      machineKey: "cmk_legacy_secret_2",
      serverUrl: "http://server.local",
      wsUrl: "ws://server.local",
      baseDir,
      foreground: true,
    });

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(mockRunPreparedDaemon).toHaveBeenCalledOnce();
    const preparedArg = mockRunPreparedDaemon.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(preparedArg.machineId).toBe(machineId);
    expect(preparedArg.ownerUserId).toBeUndefined();
    const persisted = JSON.parse(fs.readFileSync(credPath, "utf8")) as Record<string, unknown>;
    expect(persisted.machineId).toBe(machineId);
    expect(persisted.ownerUserId).toBeUndefined();
  });

  it("scrubs sensitive daemon env vars before runPreparedDaemon in foreground mode (RedTeam P2-14)", async () => {
    const machineId = "cm_fg_scrub_1";
    writeLegacyCredential(machineId, "cmk_fg_secret_1");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(
      JSON.stringify({ machineId, ownerUserId: "u_owner_1" }),
      { status: 200, headers: { "content-type": "application/json" } },
    ));
    const secrets = [
      "ALOOK_MACHINE_KEY",
      "ALOOK_ACCESS_CODE",
      "ALOOK_LOCAL_BRIDGE_TOKEN",
      "ALOOK_LOCAL_BRIDGE_TOKEN_PATH",
      "ALOOK_PAGE_SERVICE_KEY",
      "ALOOK_PROXY_TOKEN",
      "npm_config_package",
    ];
    for (const key of secrets) vi.stubEnv(key, `secret_${key}`);
    let envDuringRun: Record<string, string | undefined> | undefined;
    mockRunPreparedDaemon.mockImplementationOnce(async () => {
      envDuringRun = { ...process.env };
    });

    try {
      await daemonStart({
        machineKey: "cmk_fg_secret_1",
        serverUrl: "http://server.local",
        wsUrl: "ws://server.local",
        baseDir,
        foreground: true,
      });
      expect(envDuringRun).toBeDefined();
      for (const key of secrets) expect(envDuringRun).not.toHaveProperty(key);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("persists and clears autoUpdate opt-in on headless launch and never persists it on Desktop", async () => {
    const machineId = "cm_auto_optin_1";
    const credPath = writeLegacyCredential(machineId, "cmk_auto_secret_1");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(
      JSON.stringify({ machineId, ownerUserId: "u_owner_1" }),
      { status: 200, headers: { "content-type": "application/json" } },
    ));

    // 1. Explicit autoUpdate: true persists on launch record and forwards to PreparedDaemon.
    await daemonStart({
      machineKey: "cmk_auto_secret_1",
      serverUrl: "http://server.local",
      wsUrl: "ws://server.local",
      baseDir,
      foreground: true,
      autoUpdate: true,
    });
    expect(mockRunPreparedDaemon).toHaveBeenLastCalledWith(
      expect.objectContaining({ machineId, autoUpdate: true }),
      expect.any(Object),
    );
    expect(JSON.parse(fs.readFileSync(credPath, "utf8")).autoUpdate).toBe(true);

    // 2. Explicit autoUpdate: false via daemonStartById clears persisted autoUpdate on restart.
    await daemonStartById({
      id: machineId,
      baseDir,
      foreground: true,
      autoUpdate: false,
    });
    const afterDisable = mockRunPreparedDaemon.mock.lastCall?.[0] as Record<string, unknown>;
    expect(afterDisable.autoUpdate).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(credPath, "utf8")).autoUpdate).toBeUndefined();

    // 3. Desktop-managed daemon (nativeRebindSecret) never persists or enables autoUpdate.
    vi.stubEnv("ALOOK_AUTO_UPDATE", "1");
    try {
      await daemonStart({
        machineKey: "cmk_auto_secret_1",
        serverUrl: "http://server.local",
        wsUrl: "ws://server.local",
        baseDir,
        foreground: true,
        autoUpdate: true,
        nativeRebindSecret: "desktop-secret-value",
      });
      const afterDesktop = mockRunPreparedDaemon.mock.lastCall?.[0] as Record<string, unknown>;
      expect(afterDesktop.autoUpdate).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(credPath, "utf8")).autoUpdate).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

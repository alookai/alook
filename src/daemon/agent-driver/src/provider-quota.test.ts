import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderQuotaObservation } from "./contract.js";
import {
  claudeKeychainServiceName,
  createBuiltinProviderQuotaReader,
  decodeMacKeychainSecret,
  readBuiltinProviderQuota,
  supportsBuiltinQuotaPolling,
  UNAUTHORIZED_QUOTA_BACKOFF_MS,
} from "./provider-quota.js";
import { readAgyQuota } from "./adapters/agy/quota.js";
import { quotaSource } from "./internal/quota-reader.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("readBuiltinProviderQuota", () => {
  it("maps Claude OAuth usage without exposing credentials in the observation", async () => {
    expect(supportsBuiltinQuotaPolling("claude")).toBe(true);
    expect(supportsBuiltinQuotaPolling("agy")).toBe(true);
    const fetchUsage = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer local-secret-token");
      return Response.json({
        five_hour: { utilization: 82, resets_at: "2026-08-29T05:00:00Z" },
        seven_day: { utilization: 41, resets_at: "2026-09-01T00:00:00Z" },
        seven_day_sonnet: { utilization: 12, resets_at: "2026-09-01T00:00:00Z" },
      });
    });
    const result = await readBuiltinProviderQuota("claude", {
      platform: "linux",
      env: {},
      readCredentialsFile: async () => JSON.stringify({
        claudeAiOauth: { accessToken: "local-secret-token", subscriptionType: "max" },
      }),
      fetchUsage: fetchUsage as typeof fetch,
    });
    expect(result).toMatchObject({
      status: "available",
      planName: "Max",
      freshForSeconds: 300,
      limits: [
        { bucket: { limitId: "five_hour", window: { durationSeconds: 18_000 } }, usedPercent: 82 },
        { bucket: { limitId: "seven_day", window: { durationSeconds: 604_800 } }, usedPercent: 41 },
        { bucket: { limitId: "seven_day_sonnet", model: { id: "claude-sonnet" } }, usedPercent: 12 },
      ],
    });
    expect(result?.sourceEpoch).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(JSON.stringify(result)).not.toContain("local-secret-token");
  });

  it("returns unsupported for custom Claude providers and non-quota backends", async () => {
    for (const backend of [undefined, "opencode", "antigravity", "toString", "__proto__"]) {
      expect(supportsBuiltinQuotaPolling(backend)).toBe(false);
    }
    const readCredentialsFile = vi.fn(async () => "");
    await expect(readBuiltinProviderQuota("claude", {
      platform: "linux",
      env: { ANTHROPIC_API_KEY: "custom" },
      readCredentialsFile,
    })).resolves.toBeNull();
    await expect(readBuiltinProviderQuota("opencode")).resolves.toBeNull();
    expect(readCredentialsFile).not.toHaveBeenCalled();
  });

  it("changes the opaque source epoch when the local OAuth source changes", async () => {
    let token = "first-token";
    const options = {
      platform: "linux" as const,
      env: {},
      readCredentialsFile: async () => JSON.stringify({ claudeAiOauth: { accessToken: token } }),
      fetchUsage: (async () => Response.json({
        five_hour: { utilization: 1, resets_at: "2026-08-29T05:00:00Z" },
      })) as typeof fetch,
    };
    const first = await readBuiltinProviderQuota("claude", options);
    token = "second-token";
    const second = await readBuiltinProviderQuota("claude", options);
    expect(first?.sourceEpoch).not.toBe(second?.sourceEpoch);
  });

  it("keeps quotaSource epoch stable for identical identity and rotates/invalidates on identity change", () => {
    const provider = "quota-source-stability-test";
    const s1 = quotaSource(provider, "acct-alpha");
    const s2 = quotaSource(provider, "acct-alpha");
    expect(s1.epoch).toBe(s2.epoch);
    const obs: ProviderQuotaObservation = { status: "available", sourceEpoch: s1.epoch, freshForSeconds: 300, limits: [] };
    expect(s1.finish(obs)).toEqual(obs);

    const s3 = quotaSource(provider, "acct-beta");
    expect(s3.epoch).not.toBe(s1.epoch);
    expect(s1.finish(obs)).toBeNull();
    expect(s3.finish({ ...obs, sourceEpoch: s3.epoch })).toEqual({ ...obs, sourceEpoch: s3.epoch });
  });

  it("coalesces concurrent agy reads and uses 240s success / 20s failure cache TTLs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));

    let resolveInFlight!: (value: ProviderQuotaObservation | null) => void;
    const inFlight = new Promise<ProviderQuotaObservation | null>((resolve) => {
      resolveInFlight = resolve;
    });
    const available: ProviderQuotaObservation = {
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [],
    };
    const failed: ProviderQuotaObservation = {
      status: "error",
      sourceEpoch: "A".repeat(22),
      code: "network",
      retryable: true,
    };

    const agyReader = vi.fn()
      .mockReturnValueOnce(inFlight)
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(available);
    const readQuota = createBuiltinProviderQuotaReader({ agy: agyReader });

    const p1 = readQuota("agy");
    const p2 = readQuota("agy");
    expect(agyReader).toHaveBeenCalledTimes(1);
    resolveInFlight(available);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(available);
    expect(r2).toEqual(available);

    vi.advanceTimersByTime(120_000);
    const cachedSuccess = await readQuota("agy");
    expect(agyReader).toHaveBeenCalledTimes(1);
    expect(cachedSuccess).toMatchObject({ status: "available", freshForSeconds: 180 });

    vi.advanceTimersByTime(120_001);
    const failResult = await readQuota("agy");
    expect(agyReader).toHaveBeenCalledTimes(2);
    expect(failResult).toEqual(failed);

    vi.advanceTimersByTime(19_000);
    await expect(readQuota("agy")).resolves.toEqual(failed);
    expect(agyReader).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(1_001);
    await expect(readQuota("agy")).resolves.toEqual(available);
    expect(agyReader).toHaveBeenCalledTimes(3);
  });

  it("backs off unauthorized reads on escalating cooldowns per backend and resets on clearAuthBackoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));

    const unauth: ProviderQuotaObservation = {
      status: "error",
      sourceEpoch: "U".repeat(22),
      code: "unauthorized",
      retryable: false,
    };
    const available: ProviderQuotaObservation = {
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [],
    };

    const agyReader = vi.fn()
      .mockResolvedValueOnce(unauth)
      .mockResolvedValueOnce(unauth)
      .mockResolvedValueOnce(available);
    const claudeReader = vi.fn().mockResolvedValue(available);
    const readQuota = createBuiltinProviderQuotaReader({ agy: agyReader, claude: claudeReader });

    // First unauthorized arms step 1 cooldown (30m).
    await expect(readQuota("agy")).resolves.toEqual(unauth);
    expect(agyReader).toHaveBeenCalledTimes(1);

    // Repeated 5-min ticks stay cached and do not invoke agy again; claude is unaffected.
    vi.advanceTimersByTime(5 * 60_000);
    await expect(readQuota("agy")).resolves.toEqual(unauth);
    await expect(readQuota("claude")).resolves.toEqual(available);
    expect(agyReader).toHaveBeenCalledTimes(1);
    expect(claudeReader).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(UNAUTHORIZED_QUOTA_BACKOFF_MS[0] - 5 * 60_000 - 1);
    await expect(readQuota("agy")).resolves.toEqual(unauth);
    expect(agyReader).toHaveBeenCalledTimes(1);

    // After first cooldown elapses, second unauthorized escalates to step 2 (60m).
    vi.advanceTimersByTime(2);
    await expect(readQuota("agy")).resolves.toEqual(unauth);
    expect(agyReader).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(UNAUTHORIZED_QUOTA_BACKOFF_MS[0]);
    await expect(readQuota("agy")).resolves.toEqual(unauth);
    expect(agyReader).toHaveBeenCalledTimes(2);

    // Clearing auth backoff (e.g. after a successful turn) forces an immediate re-probe
    // without disturbing healthy caches of other backends.
    readQuota.clearAuthBackoff("agy");
    await expect(readQuota("agy")).resolves.toEqual(available);
    expect(agyReader).toHaveBeenCalledTimes(3);
  });

  it("does not re-arm auth backoff when clearAuthBackoff runs while an unauthorized probe is in flight", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));

    let resolveFirst!: (value: ProviderQuotaObservation | null) => void;
    const inFlight = new Promise<ProviderQuotaObservation | null>((resolve) => {
      resolveFirst = resolve;
    });
    const unauth: ProviderQuotaObservation = {
      status: "error",
      sourceEpoch: "U".repeat(22),
      code: "unauthorized",
      retryable: false,
    };
    const available: ProviderQuotaObservation = {
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [],
    };
    const agyReader = vi.fn()
      .mockReturnValueOnce(inFlight)
      .mockResolvedValueOnce(available);
    const readQuota = createBuiltinProviderQuotaReader({ agy: agyReader });

    const pending = readQuota("agy");
    readQuota.clearAuthBackoff("agy");
    resolveFirst(unauth);
    await expect(pending).resolves.toEqual(unauth);

    // Next read must re-probe immediately rather than sitting in 30m backoff.
    await expect(readQuota("agy")).resolves.toEqual(available);
    expect(agyReader).toHaveBeenCalledTimes(2);
  });

  it("isolates Claude sourceEpoch per CLAUDE_CONFIG_DIR / accountKey without cross-account bleed", async () => {
    const reader = createBuiltinProviderQuotaReader();
    const fetchUsage = (async () => Response.json({
      five_hour: { utilization: 25, resets_at: "2026-08-29T05:00:00Z" },
    })) as typeof fetch;

    const acct1First = await reader("claude", {
      platform: "linux",
      accountKey: "claude:acc_1",
      env: { CLAUDE_CONFIG_DIR: "/tmp/accounts/claude/acc_1/home" },
      readCredentialsFile: async () => JSON.stringify({ claudeAiOauth: { accessToken: "tok-1" } }),
      fetchUsage,
    });
    const acct2 = await reader("claude", {
      platform: "linux",
      accountKey: "claude:acc_2",
      env: { CLAUDE_CONFIG_DIR: "/tmp/accounts/claude/acc_2/home" },
      readCredentialsFile: async () => JSON.stringify({ claudeAiOauth: { accessToken: "tok-2" } }),
      fetchUsage,
    });
    const acct1Second = await reader("claude", {
      platform: "linux",
      accountKey: "claude:acc_1",
      env: { CLAUDE_CONFIG_DIR: "/tmp/accounts/claude/acc_1/home" },
      readCredentialsFile: async () => JSON.stringify({ claudeAiOauth: { accessToken: "tok-1" } }),
      fetchUsage,
    });

    expect(acct1First?.sourceEpoch).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(acct2?.sourceEpoch).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(acct1First?.sourceEpoch).not.toBe(acct2?.sourceEpoch);
    expect(acct1Second?.sourceEpoch).toBe(acct1First?.sourceEpoch);
  });

  it("uses CLAUDE_CONFIG_DIR-hashed macOS Keychain service and never falls back to unscoped default Keychain", async () => {
    const configDir = "/tmp/alook-accounts/claude/acc_nfc/home";
    const expectedService = claudeKeychainServiceName(configDir);
    expect(expectedService).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
    expect(claudeKeychainServiceName()).toBe("Claude Code-credentials");
    // NFC normalization equivalence (e + combining acute vs precomposed é)
    expect(claudeKeychainServiceName("/tmp/cafe\u0301")).toBe(claudeKeychainServiceName("/tmp/caf\u00e9"));

    const readKeychain = vi.fn(async (service?: string) => {
      if (service === expectedService) throw new Error("not found in hashed keychain");
      return JSON.stringify({ claudeAiOauth: { accessToken: "wrong-default-token" } });
    });
    const readCredentialsFile = vi.fn(async () => JSON.stringify({
      claudeAiOauth: { accessToken: "scoped-file-token", subscriptionType: "pro" },
    }));
    const fetchUsage = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer scoped-file-token");
      return Response.json({ five_hour: { utilization: 10, resets_at: "2026-08-29T05:00:00Z" } });
    });

    const result = await createBuiltinProviderQuotaReader()("claude", {
      platform: "darwin",
      env: { CLAUDE_CONFIG_DIR: configDir },
      readKeychain,
      readCredentialsFile,
      fetchUsage: fetchUsage as typeof fetch,
    });

    expect(readKeychain).toHaveBeenCalledTimes(1);
    expect(readKeychain).toHaveBeenCalledWith(expectedService);
    expect(readCredentialsFile).toHaveBeenCalledTimes(1);
    expect(readCredentialsFile).toHaveBeenCalledWith(join(configDir, ".credentials.json"));
    expect(result).toMatchObject({ status: "available", planName: "Pro" });
  });

  it("isolates Agy sourceEpoch and concurrency sequence per GEMINI_HOME", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const firstPromise = readAgyQuota({
      home: "/tmp/home-a",
      env: { GEMINI_HOME: "/tmp/accounts/agy/acc_1/home", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
      accountKey: "agy:acc_1",
      readCredentialsFile: async () => {
        await firstGate;
        return JSON.stringify({ gateway: { enabled: true } });
      },
      spawn: vi.fn() as never,
    });

    const second = await readAgyQuota({
      home: "/tmp/home-b",
      env: { GEMINI_HOME: "/tmp/accounts/agy/acc_2/home", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
      accountKey: "agy:acc_2",
      readCredentialsFile: async () => JSON.stringify({ gateway: { enabled: true } }),
      spawn: vi.fn() as never,
    });

    releaseFirst();
    const first = await firstPromise;

    expect(first).toMatchObject({ status: "error", code: "unavailable", retryable: false });
    expect(second).toMatchObject({ status: "error", code: "unavailable", retryable: false });
    expect(first?.sourceEpoch).not.toBe(second?.sourceEpoch);
  });

  it("caches, coalesces, and isolates unauthorized backoff per accountKey when runtime { accountKey, env } options are passed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));

    let resolveAcc1!: (value: ProviderQuotaObservation | null) => void;
    const acc1InFlight = new Promise<ProviderQuotaObservation | null>((resolve) => {
      resolveAcc1 = resolve;
    });
    const avail1: ProviderQuotaObservation = {
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [],
    };
    const unauth2: ProviderQuotaObservation = {
      status: "error",
      sourceEpoch: "U".repeat(22),
      code: "unauthorized",
      retryable: false,
    };
    const avail2: ProviderQuotaObservation = {
      status: "available",
      sourceEpoch: "B".repeat(22),
      freshForSeconds: 300,
      limits: [],
    };

    const claudeReader = vi.fn((opts: { accountKey?: string; env?: NodeJS.ProcessEnv }) => {
      if (opts.accountKey === "claude:acc_1") return acc1InFlight;
      if (opts.accountKey === "claude:acc_2") {
        return Promise.resolve(claudeReader.mock.calls.filter(([c]) => c.accountKey === "claude:acc_2").length === 1 ? unauth2 : avail2);
      }
      return Promise.resolve(avail1);
    });
    const readQuota = createBuiltinProviderQuotaReader({ claude: claudeReader });

    // Coalesces concurrent calls for the same managed accountKey
    const p1 = readQuota("claude", { accountKey: "claude:acc_1", env: { CLAUDE_CONFIG_DIR: "/a1" } });
    const p2 = readQuota("claude", { accountKey: "claude:acc_1", env: { CLAUDE_CONFIG_DIR: "/a1" } });
    expect(claudeReader).toHaveBeenCalledTimes(1);
    resolveAcc1(avail1);
    expect(await Promise.all([p1, p2])).toEqual([avail1, avail1]);

    // Subsequent call within TTL hits cache
    vi.advanceTimersByTime(10_000);
    await expect(readQuota("claude", { accountKey: "claude:acc_1", env: { CLAUDE_CONFIG_DIR: "/a1" } }))
      .resolves.toMatchObject({ status: "available", freshForSeconds: 290 });
    expect(claudeReader).toHaveBeenCalledTimes(1);

    // Distinct accountKey gets independent 401 backoff
    await expect(readQuota("claude", { accountKey: "claude:acc_2", env: { CLAUDE_CONFIG_DIR: "/a2" } }))
      .resolves.toEqual(unauth2);
    expect(claudeReader).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5 * 60_000);
    await expect(readQuota("claude", { accountKey: "claude:acc_2", env: { CLAUDE_CONFIG_DIR: "/a2" } }))
      .resolves.toEqual(unauth2);
    expect(claudeReader).toHaveBeenCalledTimes(2);

    // Scoped clearAuthBackoff only clears acc_2
    readQuota.clearAuthBackoff("claude", "claude:acc_2");
    await expect(readQuota("claude", { accountKey: "claude:acc_2", env: { CLAUDE_CONFIG_DIR: "/a2" } }))
      .resolves.toEqual(avail2);
    expect(claudeReader).toHaveBeenCalledTimes(3);

    // Reader throwing in cached path resets unauthorizedFailures and propagates rejection
    const throwingReader = createBuiltinProviderQuotaReader({
      claude: vi.fn(async () => { throw new Error("boom"); }),
    });
    await expect(throwingReader("claude", { accountKey: "claude:err" })).rejects.toThrow("boom");
  });

  it.each([
    {
      name: "missing access token",
      creds: JSON.stringify({ claudeAiOauth: { accessToken: "" } }),
      fetchUsage: vi.fn(),
      expected: null,
    },
    {
      name: "network error",
      creds: JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }),
      fetchUsage: vi.fn(async () => { throw new Error("ECONNRESET"); }),
      expected: { status: "error", code: "network", retryable: true },
    },
    {
      name: "401 unauthorized",
      creds: JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }),
      fetchUsage: vi.fn(async () => new Response("no", { status: 401 })),
      expected: { status: "error", code: "unauthorized", retryable: false },
    },
    {
      name: "503 provider error",
      creds: JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }),
      fetchUsage: vi.fn(async () => new Response("err", { status: 503 })),
      expected: { status: "error", code: "provider_error", retryable: true },
    },
    {
      name: "invalid json body",
      creds: JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }),
      fetchUsage: vi.fn(async () => new Response("{bad", { status: 200 })),
      expected: { status: "error", code: "invalid_response", retryable: true },
    },
    {
      name: "non-object json body",
      creds: JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }),
      fetchUsage: vi.fn(async () => Response.json("not-an-object")),
      expected: { status: "error", code: "invalid_response", retryable: true },
    },
    {
      name: "empty limits body",
      creds: JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }),
      fetchUsage: vi.fn(async () => Response.json({ five_hour: { utilization: "bad" } })),
      expected: { status: "error", code: "invalid_response", retryable: true },
    },
  ])("classifies Claude OAuth quota $name", async ({ creds, fetchUsage, expected }) => {
    const res = await createBuiltinProviderQuotaReader()("claude", {
      platform: "linux",
      env: {},
      readCredentialsFile: async () => creds,
      fetchUsage: fetchUsage as typeof fetch,
    });
    if (expected === null) expect(res).toBeNull();
    else expect(res).toMatchObject(expected);
  });

  it("decodes hex-encoded macOS Keychain JSON secrets (including BOM) and hardens HTTPS_PROXY CONNECT tunneling", async () => {
    const rawJson = JSON.stringify({ claudeAiOauth: { accessToken: "hex-tok", subscriptionType: "max", org: "Café\nOrg" } });
    const hexSecret = Buffer.from(rawJson, "utf8").toString("hex");
    const hexBomSecret = Buffer.from(`\uFEFF${rawJson}`, "utf8").toString("hex");
    expect(decodeMacKeychainSecret(hexSecret)).toBe(rawJson);
    expect(decodeMacKeychainSecret(hexBomSecret)).toBe(rawJson);
    expect(decodeMacKeychainSecret(rawJson)).toBe(rawJson);
    expect(decodeMacKeychainSecret("deadbeef")).toBe("deadbeef");

    const fetchUsage = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer hex-tok");
      return Response.json({ five_hour: { utilization: 25, resets_at: "2026-08-29T05:00:00Z" } });
    });
    const hexRes = await createBuiltinProviderQuotaReader()("claude", {
      platform: "darwin",
      env: { CLAUDE_CONFIG_DIR: "/tmp/hex-claude" },
      readKeychain: async () => hexBomSecret,
      fetchUsage: fetchUsage as typeof fetch,
    });
    expect(hexRes).toMatchObject({ status: "available", planName: "Max" });

    // Local CONNECT proxy testing 200 OK + Basic auth + coalesced head + 204/304 + >256KiB + premature close + CRLF token + timeout + NO_PROXY
    let mode: "ok" | "head" | "502" | "204" | "304" | "oversized" | "premature" | "hang" | "badstatus" = "502";
    let sawConnectTarget = "";
    let sawProxyAuth: string | undefined;
    let connectCount = 0;
    const proxyServer = createServer();
    const proxySockets = new Set<import("node:stream").Duplex>();
    const okPayload = JSON.stringify({ five_hour: { utilization: 30, resets_at: "2026-08-29T05:00:00Z" } });
    proxyServer.on("connect", (req, clientSocket) => {
      proxySockets.add(clientSocket);
      clientSocket.once("close", () => proxySockets.delete(clientSocket));
      clientSocket.on("error", () => {});
      connectCount += 1;
      sawConnectTarget = req.url ?? "";
      sawProxyAuth = req.headers["proxy-authorization"];
      if (mode === "502") {
        clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        clientSocket.destroy();
        return;
      }
      if (mode === "hang") return;
      if (mode === "head") {
        const httpResp = `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(okPayload)}\r\nConnection: close\r\n\r\n${okPayload}`;
        clientSocket.write(`HTTP/1.1 200 Connection Established\r\n\r\n${httpResp}`);
        clientSocket.resume();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      clientSocket.once("data", () => {
        if (mode === "ok") {
          clientSocket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(okPayload)}\r\nConnection: close\r\n\r\n${okPayload}`);
        } else if (mode === "204") {
          clientSocket.end("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
        } else if (mode === "304") {
          clientSocket.end("HTTP/1.1 304 Not Modified\r\nConnection: close\r\n\r\n");
        } else if (mode === "badstatus") {
          clientSocket.end("HTTP/1.1 650 Weird\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        } else if (mode === "oversized") {
          const big = "x".repeat(270 * 1024);
          clientSocket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${big.length}\r\nConnection: close\r\n\r\n${big}`);
        } else if (mode === "premature") {
          clientSocket.write("HTTP/1.1 200 OK\r\nContent-Length: 500\r\nConnection: close\r\n\r\npartial");
          clientSocket.destroy();
        }
      });
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));
    const plainTunnel = ({ socket }: { socket: import("node:net").Socket }) => socket;
    try {
      const addr = proxyServer.address();
      if (!addr || typeof addr === "string") throw new Error("missing proxy addr");
      const runProxied = (env: NodeJS.ProcessEnv, token = "proxy-tok", proxyTimeoutMs?: number) =>
        createBuiltinProviderQuotaReader()("claude", {
          platform: "linux",
          env,
          proxyTlsConnect: plainTunnel,
          ...(proxyTimeoutMs ? { proxyTimeoutMs } : {}),
          readCredentialsFile: async () => JSON.stringify({ claudeAiOauth: { accessToken: token, subscriptionType: "pro" } }),
        });

      // 502 CONNECT failure
      expect(await runProxied({ HTTPS_PROXY: `http://127.0.0.1:${addr.port}` }))
        .toMatchObject({ status: "error", code: "network", retryable: true });
      expect(sawConnectTarget).toBe("api.anthropic.com:443");

      // 200 OK + Basic auth with raw % literal (no URIError)
      mode = "ok";
      expect(await runProxied({ HTTPS_PROXY: `http://u%ZZ:p%40ss@127.0.0.1:${addr.port}` }))
        .toMatchObject({ status: "available", planName: "Pro" });
      expect(sawProxyAuth).toBe(`Basic ${Buffer.from("u%ZZ:p@ss").toString("base64")}`);

      // Coalesced head bytes unshifted cleanly
      mode = "head";
      expect(await runProxied({ HTTPS_PROXY: `http://127.0.0.1:${addr.port}` }))
        .toMatchObject({ status: "available", planName: "Pro" });

      // 204 & 304 never throw uncaught TypeError in new Response
      mode = "204";
      expect(await runProxied({ HTTPS_PROXY: `http://127.0.0.1:${addr.port}` }))
        .toMatchObject({ status: "error", code: "invalid_response" });
      mode = "304";
      expect(await runProxied({ HTTPS_PROXY: `http://127.0.0.1:${addr.port}` }))
        .toMatchObject({ status: "error", code: "provider_error" });

      // Out-of-range status, oversized >256KiB, premature close, CRLF header char, and timeout all settle cleanly as network errors
      mode = "badstatus";
      expect(await runProxied({ HTTPS_PROXY: `http://127.0.0.1:${addr.port}` }))
        .toMatchObject({ status: "error", code: "network", retryable: true });
      mode = "oversized";
      expect(await runProxied({ HTTPS_PROXY: `http://127.0.0.1:${addr.port}` }))
        .toMatchObject({ status: "error", code: "network", retryable: true });
      mode = "premature";
      expect(await runProxied({ HTTPS_PROXY: `http://127.0.0.1:${addr.port}` }))
        .toMatchObject({ status: "error", code: "network", retryable: true });
      mode = "ok";
      expect(await runProxied({ HTTPS_PROXY: `http://127.0.0.1:${addr.port}` }, "bad\r\ntoken"))
        .toMatchObject({ status: "error", code: "network", retryable: true });
      mode = "hang";
      expect(await runProxied({ HTTPS_PROXY: `http://127.0.0.1:${addr.port}` }, "proxy-tok", 50))
        .toMatchObject({ status: "error", code: "network", retryable: true });

      // NO_PROXY with leading *. or . bypasses proxy completely (does not dial proxyServer)
      const countBeforeBypass = connectCount;
      const stubFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
        five_hour: { utilization: 10, resets_at: "2026-08-29T05:00:00Z" },
      }));
      try {
        expect(await runProxied({ HTTPS_PROXY: `http://127.0.0.1:${addr.port}`, NO_PROXY: "*.anthropic.com" }))
          .toMatchObject({ status: "available" });
        expect(await runProxied({ HTTPS_PROXY: `http://127.0.0.1:${addr.port}`, NO_PROXY: ".anthropic.com" }))
          .toMatchObject({ status: "available" });
        expect(await runProxied({ HTTPS_PROXY: "socks5h://127.0.0.1:1080" }))
          .toMatchObject({ status: "available" });
        expect(connectCount).toBe(countBeforeBypass);
      } finally {
        stubFetch.mockRestore();
      }
    } finally {
      for (const s of proxySockets) s.destroy();
      proxyServer.closeAllConnections?.();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }

    // IPv6 bracketed proxy URL strips brackets before httpRequest
    const ipv6Proxy = createServer();
    let ipv6Connected = false;
    ipv6Proxy.on("connect", (_req, sock) => {
      ipv6Connected = true;
      sock.on("error", () => {});
      sock.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      sock.destroy();
    });
    const ipv6Started = await new Promise<boolean>((resolve) => {
      ipv6Proxy.once("error", () => resolve(false));
      ipv6Proxy.listen(0, "::1", () => resolve(true));
    });
    if (ipv6Started) {
      try {
        const addr6 = ipv6Proxy.address();
        if (addr6 && typeof addr6 !== "string") {
          const res6 = await createBuiltinProviderQuotaReader()("claude", {
            platform: "linux",
            env: { HTTPS_PROXY: `http://[::1]:${addr6.port}` },
            proxyTlsConnect: plainTunnel,
            readCredentialsFile: async () => JSON.stringify({ claudeAiOauth: { accessToken: "v6-tok" } }),
          });
          expect(ipv6Connected).toBe(true);
          expect(res6).toMatchObject({ status: "error", code: "network" });
        }
      } finally {
        await new Promise<void>((resolve) => ipv6Proxy.close(() => resolve()));
      }
    }
  });

  it("bypasses settled cache and unauthorized backoff on force: true while coalescing in-flight reads and preserving accountKey isolation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T12:00:00.000Z"));

    const availA: ProviderQuotaObservation = {
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [],
    };
    const availB: ProviderQuotaObservation = {
      status: "available",
      sourceEpoch: "B".repeat(22),
      freshForSeconds: 300,
      limits: [],
    };
    const unauth: ProviderQuotaObservation = {
      status: "error",
      sourceEpoch: "U".repeat(22),
      code: "unauthorized",
      retryable: false,
    };

    let resolveInFlight!: (v: ProviderQuotaObservation | null) => void;
    const inFlight = new Promise<ProviderQuotaObservation | null>((r) => { resolveInFlight = r; });

    // 1. Concurrent force: true joins already in-flight forced read without double-spawning,
    //    while force: true bypasses a non-forced in-flight read and clearAuthBackoff evicts stale in-flight reads
    let resolveNonForce!: (v: ProviderQuotaObservation | null) => void;
    const nonForceInFlight = new Promise<ProviderQuotaObservation | null>((r) => {
      resolveNonForce = r;
    });
    const agyReader = vi.fn()
      .mockReturnValueOnce(nonForceInFlight)
      .mockReturnValueOnce(inFlight)
      .mockResolvedValueOnce(availB)
      .mockResolvedValueOnce(unauth)
      .mockResolvedValueOnce(availA);
    const readQuota = createBuiltinProviderQuotaReader({ agy: agyReader });

    const pNonForce = readQuota("agy", { accountKey: "agy:acc_1" });
    const pForce1 = readQuota("agy", { accountKey: "agy:acc_1", force: true });
    const pForce2 = readQuota("agy", { accountKey: "agy:acc_1", force: true });
    expect(agyReader).toHaveBeenCalledTimes(2);
    resolveNonForce(unauth);
    resolveInFlight(availA);
    expect(await pNonForce).toEqual(unauth);
    expect(await Promise.all([pForce1, pForce2])).toEqual([availA, availA]);

    // 2. Within 240s cache TTL, non-force hits cache while force: true bypasses settled cache
    vi.advanceTimersByTime(30_000);
    await expect(readQuota("agy", { accountKey: "agy:acc_1" })).resolves.toMatchObject({
      status: "available",
      freshForSeconds: 270,
    });
    expect(agyReader).toHaveBeenCalledTimes(2);
    await expect(readQuota("agy", { accountKey: "agy:acc_1", force: true })).resolves.toEqual(availB);
    expect(agyReader).toHaveBeenCalledTimes(3);

    // 3. Unauthorized 30m backoff on acc_2 is bypassed & reset by force: true without touching acc_1
    await expect(readQuota("agy", { accountKey: "agy:acc_2" })).resolves.toEqual(unauth);
    expect(agyReader).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(2 * 60_000);
    await expect(readQuota("agy", { accountKey: "agy:acc_2" })).resolves.toEqual(unauth);
    expect(agyReader).toHaveBeenCalledTimes(4);
    await expect(readQuota("agy", { accountKey: "agy:acc_2", force: true })).resolves.toEqual(availA);
    expect(agyReader).toHaveBeenCalledTimes(5);
    // acc_1 cache remains intact (still within 240s TTL)
    await expect(readQuota("agy", { accountKey: "agy:acc_1" })).resolves.toMatchObject({ status: "available" });
    expect(agyReader).toHaveBeenCalledTimes(5);

    // 4. clearAuthBackoff() evicts in-flight pre-reset read so post-reset callers never receive stale unauthorized
    let resolveStaleInFlight!: (v: ProviderQuotaObservation | null) => void;
    const staleReader = vi.fn()
      .mockReturnValueOnce(new Promise<ProviderQuotaObservation | null>((r) => {
        resolveStaleInFlight = r;
      }))
      .mockResolvedValueOnce(availB);
    const resetQuota = createBuiltinProviderQuotaReader({ agy: staleReader });
    const preReset = resetQuota("agy", { accountKey: "agy:acc_reset" });
    resetQuota.clearAuthBackoff("agy", "agy:acc_reset");
    const postReset = resetQuota("agy", { accountKey: "agy:acc_reset" });
    expect(staleReader).toHaveBeenCalledTimes(2);
    resolveStaleInFlight(unauth);
    expect(await preReset).toEqual(unauth);
    expect(await postReset).toEqual(availB);
  });
});

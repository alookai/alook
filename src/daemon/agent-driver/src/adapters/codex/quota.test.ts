import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCodexHomeRootFromEnv } from "./home.js";
import { CodexEventNormalizer, getObservedCodexAccountEmail, setObservedCodexAccountEmail } from "./normalizer.js";
import { readCodexQuota } from "./quota.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "codex-quota-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createFakeCodexProcess(
  onWrite: (msg: Record<string, unknown>, emitStdout: (payload: unknown) => void, emitExit: (code: number) => void) => void,
) {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: { write: ReturnType<typeof vi.fn>; destroyed: boolean };
    stdout: EventEmitter;
    stderr: EventEmitter;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = vi.fn(() => {
    proc.exitCode = 0;
    proc.emit("exit", 0, null);
    return true;
  });
  const emitStdout = (payload: unknown) => {
    proc.stdout.emit("data", Buffer.from(JSON.stringify(payload) + "\n"));
  };
  const emitExit = (code: number) => {
    proc.exitCode = code;
    proc.emit("exit", code, null);
  };
  proc.stdin = {
    destroyed: false,
    write: vi.fn((chunk: string) => {
      for (const line of chunk.split("\n").map((l) => l.trim()).filter(Boolean)) {
        const msg = JSON.parse(line) as Record<string, unknown>;
        queueMicrotask(() => onWrite(msg, emitStdout, emitExit));
      }
      return true;
    }),
  };
  return proc;
}

describe("readCodexQuota", () => {
  it("probes isolated CODEX_HOME and maps buckets matching mapCodexQuotaSnapshots", async () => {
    const codexHome = makeTmp();
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({
      tokens: { access_token: "oauth-secret-1", account_id: "acct-1" },
    }));

    const cleanup = vi.fn(async () => {});
    const spawn = vi.fn((_cmd: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      expect(opts.env?.CODEX_HOME).toBe(codexHome);
      return createFakeCodexProcess((msg, emitStdout) => {
        if (msg.method === "initialize") {
          emitStdout({ id: msg.id, result: { ok: true } });
        } else if (msg.method === "account/read") {
          emitStdout({ id: msg.id, result: { account: { type: "chatgpt", email: "a@example.test", planType: "pro" } } });
        } else if (msg.method === "account/rateLimits/read") {
          emitStdout({
            id: msg.id,
            result: {
              rateLimitsByLimitId: {
                codex: {
                  planType: "pro",
                  primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1_800_000_000 },
                  secondary: { usedPercent: 60, windowDurationMins: 10_080, resetsAt: 1_800_604_800 },
                },
                "codex-spark": {
                  limitName: "Spark",
                  primary: { usedPercent: 10, windowDurationMins: 300 },
                },
              },
            },
          });
        }
      });
    });

    const result = await readCodexQuota({
      command: "/usr/local/bin/codex",
      env: { CODEX_HOME: codexHome },
      accountKey: "codex:acc_1",
      spawn: spawn as never,
      cleanup,
    });

    expect(getObservedCodexAccountEmail(codexHome)).toBe("a@example.test");

    expect(result).toMatchObject({
      status: "available",
      planName: "Pro",
      freshForSeconds: 300,
      limits: [
        { bucket: { limitId: "codex", product: { id: "codex" }, window: { kind: "rolling", durationSeconds: 18_000 } }, usedPercent: 35 },
        { bucket: { limitId: "codex", product: { id: "codex" }, window: { kind: "calendar", period: "week" } }, usedPercent: 60 },
        { bucket: { limitId: "codex-spark", product: { id: "codex-spark" }, model: { id: "gpt-5.3-codex-spark" } }, usedPercent: 10 },
      ],
    });
    expect(result?.sourceEpoch).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(JSON.stringify(result)).not.toContain("oauth-secret-1");
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("returns unauthorized without spawning when explicit CODEX_HOME has no auth.json", async () => {
    const emptyHome = makeTmp();
    const spawn = vi.fn();
    const result = await readCodexQuota({
      command: "/usr/local/bin/codex",
      env: { CODEX_HOME: emptyHome },
      accountKey: "codex:missing",
      spawn: spawn as never,
    });
    expect(result).toMatchObject({ status: "error", code: "unauthorized", retryable: false });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("returns null and clears observed email when OPENAI_API_KEY or CODEX_API_KEY is configured", async () => {
    const codexHome = makeTmp();
    setObservedCodexAccountEmail(codexHome, "stale@example.test");
    const spawn = vi.fn();
    const result = await readCodexQuota({
      command: "/usr/local/bin/codex",
      env: { codex_home: codexHome, openai_api_key: "sk-api-key" },
      spawn: spawn as never,
    });
    expect(result).toBeNull();
    expect(spawn).not.toHaveBeenCalled();
    expect(getObservedCodexAccountEmail(codexHome)).toBeUndefined();

    setObservedCodexAccountEmail(codexHome, "stale2@example.test");
    expect(await readCodexQuota({
      command: "/usr/local/bin/codex",
      env: { CODEX_HOME: codexHome, CODEX_API_KEY: "sk-codex-key" },
      spawn: spawn as never,
    })).toBeNull();
    expect(getObservedCodexAccountEmail(codexHome)).toBeUndefined();
    expect(resolveCodexHomeRootFromEnv({ codex_home: "~/custom-codex" }, { defaultHomeDir: codexHome }))
      .toBe(join(codexHome, "custom-codex"));
    expect(resolveCodexHomeRootFromEnv({}, { defaultHomeDir: codexHome }))
      .toBe(join(codexHome, ".codex"));
    for (const bad of ["invalid email", "@default", "@example.com", "user@", "@"]) {
      setObservedCodexAccountEmail(codexHome, bad);
      expect(getObservedCodexAccountEmail(codexHome)).toBeUndefined();
    }
  });

  it("isolates sourceEpoch across distinct CODEX_HOME accounts", async () => {
    const homeA = makeTmp();
    const homeB = makeTmp();
    writeFileSync(join(homeA, "auth.json"), JSON.stringify({ tokens: { access_token: "tok-a" } }));
    writeFileSync(join(homeB, "auth.json"), JSON.stringify({ tokens: { access_token: "tok-b" } }));

    const makeSpawn = (email: string) => vi.fn(() => createFakeCodexProcess((msg, emitStdout) => {
      if (msg.method === "initialize") emitStdout({ id: msg.id, result: {} });
      else if (msg.method === "account/read") emitStdout({ id: msg.id, result: { account: { type: "chatgpt", email, planType: "plus" } } });
      else if (msg.method === "account/rateLimits/read") emitStdout({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300 } } } });
    }));

    const a1 = await readCodexQuota({ command: "/usr/local/bin/codex", env: { CODEX_HOME: homeA }, accountKey: "codex:a", spawn: makeSpawn("a@example.test") as never, cleanup: async () => {} });
    const b1 = await readCodexQuota({ command: "/usr/local/bin/codex", env: { CODEX_HOME: homeB }, accountKey: "codex:b", spawn: makeSpawn("b@example.test") as never, cleanup: async () => {} });
    const a2 = await readCodexQuota({ command: "/usr/local/bin/codex", env: { CODEX_HOME: homeA }, accountKey: "codex:a", spawn: makeSpawn("a@example.test") as never, cleanup: async () => {} });

    expect(a1?.sourceEpoch).not.toBe(b1?.sourceEpoch);
    expect(a2?.sourceEpoch).toBe(a1?.sourceEpoch);
  });

  it("cleans up on timeout without leaving background processes", async () => {
    const codexHome = makeTmp();
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "tok-hang" } }));
    const cleanup = vi.fn(async () => {});
    const spawn = vi.fn(() => createFakeCodexProcess(() => {
      // intentionally never replies
    }));

    const result = await readCodexQuota({
      command: "/usr/local/bin/codex",
      env: { CODEX_HOME: codexHome },
      timeoutMs: 50,
      spawn: spawn as never,
      cleanup,
    });
    expect(result).toMatchObject({ status: "error", code: "unavailable", retryable: true });
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("shares the exact sourceEpoch between CodexEventNormalizer and readCodexQuota for the same codexHome and account", async () => {
    const codexHome = makeTmp();
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "tok-sync" } }));
    const acct = { type: "chatgpt", email: "sync@example.test", planType: "pro" };

    const normalizer = new CodexEventNormalizer(codexHome);
    normalizer.registerAccountReadRequest(1);
    normalizer.normalizeLine(JSON.stringify({ id: 1, result: { account: acct } }));
    normalizer.registerQuotaReadRequest(2);
    const live = normalizer.normalizeLine(JSON.stringify({
      id: 2,
      result: { rateLimits: { primary: { usedPercent: 30, windowDurationMins: 300 } } },
    }))[0];

    const probed = await readCodexQuota({
      command: "/usr/local/bin/codex",
      env: { CODEX_HOME: codexHome },
      spawn: vi.fn(() => createFakeCodexProcess((msg, emitStdout) => {
        if (msg.method === "initialize") emitStdout({ id: msg.id, result: {} });
        else if (msg.method === "account/read") emitStdout({ id: msg.id, result: { account: acct } });
        else if (msg.method === "account/rateLimits/read") emitStdout({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 30, windowDurationMins: 300 } } } });
      })) as never,
      cleanup: async () => {},
    });

    if (live?.kind !== "telemetry" || live.name !== "rate_limits") throw new Error("missing live");
    expect(probed?.sourceEpoch).toBe(live.quota.sourceEpoch);
    expect(getObservedCodexAccountEmail(codexHome)).toBe("sync@example.test");
    normalizer.normalizeLine(JSON.stringify({ method: "account/updated", params: {} }));
    expect(getObservedCodexAccountEmail(codexHome)).toBeUndefined();
  });

  it("handles auth.json API key, RPC unauthorized/provider errors, and premature exit cleanly", async () => {
    const apiKeyHome = makeTmp();
    setObservedCodexAccountEmail(apiKeyHome, "stale-file@example.test");
    writeFileSync(join(apiKeyHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-file-key" }));
    await expect(readCodexQuota({ command: "/usr/local/bin/codex", env: { CODEX_HOME: apiKeyHome }, spawn: vi.fn() as never })).resolves.toBeNull();
    expect(getObservedCodexAccountEmail(apiKeyHome)).toBeUndefined();

    const oauthHome = makeTmp();
    writeFileSync(join(oauthHome, "auth.json"), JSON.stringify({ tokens: { access_token: "tok-err" } }));

    // Unauthorized RPC error on account/read clears cached observed email
    setObservedCodexAccountEmail(oauthHome, "stale-rpc@example.test");
    const unauth = await readCodexQuota({
      command: "/usr/local/bin/codex",
      env: { CODEX_HOME: oauthHome },
      spawn: vi.fn(() => createFakeCodexProcess((msg, emitStdout) => {
        if (msg.method === "initialize") emitStdout({ id: msg.id, result: {} });
        else if (msg.method === "account/read") emitStdout({ id: msg.id, error: { code: 401, message: "unauthorized" } });
      })) as never,
      cleanup: async () => {},
    });
    expect(unauth).toMatchObject({ status: "error", code: "unauthorized", retryable: false });
    expect(getObservedCodexAccountEmail(oauthHome)).toBeUndefined();

    // Unauthorized 401/403 on account/rateLimits/read also clears observed email
    const rateLimitUnauth = await readCodexQuota({
      command: "/usr/local/bin/codex",
      env: { CODEX_HOME: oauthHome },
      spawn: vi.fn(() => createFakeCodexProcess((msg, emitStdout) => {
        if (msg.method === "initialize") emitStdout({ id: msg.id, result: {} });
        else if (msg.method === "account/read") {
          emitStdout({ id: msg.id, result: { account: { type: "chatgpt", email: "revoked@example.test" } } });
        } else if (msg.method === "account/rateLimits/read") {
          emitStdout({ id: msg.id, error: { code: 403, message: "forbidden" } });
        }
      })) as never,
      cleanup: async () => {},
    });
    expect(rateLimitUnauth).toMatchObject({ status: "error", code: "unauthorized", retryable: false });
    expect(getObservedCodexAccountEmail(oauthHome)).toBeUndefined();

    // Provider error on account/rateLimits/read
    const provErr = await readCodexQuota({
      command: "/usr/local/bin/codex",
      env: { CODEX_HOME: oauthHome },
      spawn: vi.fn(() => createFakeCodexProcess((msg, emitStdout) => {
        if (msg.method === "initialize") emitStdout({ id: msg.id, result: {} });
        else if (msg.method === "account/read") emitStdout({ id: msg.id, result: { account: { type: "chatgpt", email: "e@ex" } } });
        else if (msg.method === "account/rateLimits/read") emitStdout({ id: msg.id, error: { code: 500, message: "upstream failed" } });
      })) as never,
      cleanup: async () => {},
    });
    expect(provErr).toMatchObject({ status: "error", code: "provider_error", retryable: true });

    // Premature exit returns unavailable
    const exited = await readCodexQuota({
      command: "/usr/local/bin/codex",
      env: { CODEX_HOME: oauthHome },
      spawn: vi.fn(() => createFakeCodexProcess((msg, _emitStdout, emitExit) => {
        if (msg.method === "initialize") emitExit(1);
      })) as never,
      cleanup: async () => {},
    });
    expect(exited).toMatchObject({ status: "error", code: "unavailable", retryable: true });

    // Initialize error, null account, out-of-order rateLimits before account/read, non-JSON stdout line, and spawn throw
    const initErr = await readCodexQuota({
      command: "/usr/local/bin/codex",
      env: { CODEX_HOME: oauthHome },
      spawn: vi.fn(() => createFakeCodexProcess((msg, emitStdout) => {
        if (msg.method === "initialize") emitStdout({ id: msg.id, error: { code: -32000, message: "init failed" } });
      })) as never,
      cleanup: async () => {},
    });
    expect(initErr).toMatchObject({ status: "error", code: "unavailable", retryable: true });

    const nullAcct = await readCodexQuota({
      command: "/usr/local/bin/codex",
      env: { CODEX_HOME: oauthHome },
      spawn: vi.fn(() => createFakeCodexProcess((msg, emitStdout) => {
        if (msg.method === "initialize") emitStdout({ id: msg.id, result: {} });
        else if (msg.method === "account/read") emitStdout({ id: msg.id, result: { account: null } });
      })) as never,
      cleanup: async () => {},
    });
    expect(nullAcct).toMatchObject({ status: "error", code: "unauthorized", retryable: false });

    const reordered = await readCodexQuota({
      command: "/usr/local/bin/codex",
      env: { CODEX_HOME: oauthHome },
      spawn: vi.fn(() => {
        const proc = createFakeCodexProcess((msg, emitStdout) => {
          if (msg.method === "initialize") {
            proc.stdout.emit("data", Buffer.from("not-json-line\n"));
            emitStdout({ id: msg.id, result: {} });
          } else if (msg.method === "account/rateLimits/read") {
            emitStdout({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 45, windowDurationMins: 300 } } } });
          } else if (msg.method === "account/read") {
            setTimeout(() => emitStdout({ id: msg.id, result: { account: { type: "chatgpt", email: "late@ex" } } }), 5);
          }
        });
        return proc;
      }) as never,
      cleanup: async () => {},
    });
    expect(reordered).toMatchObject({ status: "available" });

    const spawnCalls: string[][] = [];
    const spawnThrow = await readCodexQuota({
      command: "/usr/local/bin/codex",
      env: { CODEX_HOME: oauthHome },
      spawn: vi.fn((_cmd: string, args: string[]) => {
        spawnCalls.push(args);
        throw new Error("spawn fail");
      }) as never,
    });
    expect(spawnThrow).toBeNull();
    expect(spawnCalls[0]).toEqual(["-c", "cli_auth_credentials_store=file", "app-server", "--listen", "stdio://"]);
  });

  it("reuses verified live quota snapshots and invalidates on pre-account push, force, re-auth, or logout", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-30T10:00:00.000Z"));
      const codexHome = makeTmp();
      writeFileSync(join(codexHome, "auth.json"), JSON.stringify({
        tokens: { access_token: "oauth-live-a", account_id: "acct-live-a" },
      }));

      const makeProbeProc = (usedPercent: number, email: string) =>
        createFakeCodexProcess((msg, emitStdout) => {
          if (msg.method === "initialize") {
            emitStdout({ id: msg.id, result: {} });
          } else if (msg.method === "account/read") {
            emitStdout({
              id: msg.id,
              result: { account: { type: "chatgpt", email, planType: "pro" } },
            });
          } else if (msg.method === "account/rateLimits/read") {
            emitStdout({
              id: msg.id,
              result: { rateLimits: { primary: { usedPercent, windowDurationMins: 300 } } },
            });
          }
        });

      // 1. Rate-limit push BEFORE account/read (accountFingerprint === null) must NOT populate live cache.
      const normalizer = new CodexEventNormalizer(codexHome);
      normalizer.registerQuotaReadRequest(9);
      normalizer.normalizeLine(JSON.stringify({
        id: 9,
        result: { rateLimits: { planType: "pro", primary: { usedPercent: 18, windowDurationMins: 300 } } },
      }));
      const spawn = vi.fn(() => makeProbeProc(25, "a@example.test"));
      const preAccount = await readCodexQuota({
        command: "/usr/local/bin/codex",
        env: { CODEX_HOME: codexHome },
        spawn: spawn as never,
        cleanup: async () => {},
      });
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(preAccount).toMatchObject({ status: "available", limits: [expect.objectContaining({ usedPercent: 25 })] });

      // 2. Once account/read populates accountFingerprint, live pushes are cached and reused without spawning.
      normalizer.registerAccountReadRequest(10);
      normalizer.normalizeLine(JSON.stringify({
        id: 10,
        result: { account: { type: "chatgpt", email: "a@example.test", planType: "pro" } },
      }));
      normalizer.normalizeLine(JSON.stringify({
        method: "account/rateLimits/updated",
        params: { rateLimits: { primary: { usedPercent: 31, windowDurationMins: 300 } } },
      }));
      spawn.mockClear();
      const cached = await readCodexQuota({
        command: "/usr/local/bin/codex",
        env: { CODEX_HOME: codexHome },
        spawn: spawn as never,
      });
      expect(spawn).not.toHaveBeenCalled();
      expect(cached).toMatchObject({ status: "available", limits: [expect.objectContaining({ usedPercent: 31 })] });

      // 3. Explicit force: true bypasses the live cache and spawns a fresh probe.
      spawn.mockReturnValueOnce(makeProbeProc(35, "a@example.test"));
      const forced = await readCodexQuota({
        command: "/usr/local/bin/codex",
        env: { CODEX_HOME: codexHome },
        force: true,
        spawn: spawn as never,
        cleanup: async () => {},
      });
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(forced).toMatchObject({ status: "available", limits: [expect.objectContaining({ usedPercent: 35 })] });

      // 4. Re-auth into a different account on the same codexHome invalidates live cache and probes Account B.
      writeFileSync(join(codexHome, "auth.json"), JSON.stringify({
        tokens: { access_token: "oauth-live-b", account_id: "acct-live-b" },
      }));
      spawn.mockReturnValueOnce(makeProbeProc(77, "b@example.test"));
      const reauthed = await readCodexQuota({
        command: "/usr/local/bin/codex",
        env: { CODEX_HOME: codexHome },
        spawn: spawn as never,
        cleanup: async () => {},
      });
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(reauthed).toMatchObject({ status: "available", limits: [expect.objectContaining({ usedPercent: 77 })] });

      // 5. Logout (missing auth.json) on default ~/.codex invalidates cached liveQuota and probes instead of returning stale data.
      const defaultHome = makeTmp();
      const defaultCodexDir = join(defaultHome, ".codex");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(defaultCodexDir, { recursive: true });
      writeFileSync(join(defaultCodexDir, "auth.json"), JSON.stringify({
        tokens: { access_token: "oauth-default", account_id: "acct-default" },
      }));
      const defaultNorm = new CodexEventNormalizer(defaultCodexDir);
      defaultNorm.registerAccountReadRequest(1);
      defaultNorm.normalizeLine(JSON.stringify({
        id: 1,
        result: { account: { type: "chatgpt", email: "def@example.test", planType: "pro" } },
      }));
      defaultNorm.registerQuotaReadRequest(2);
      defaultNorm.normalizeLine(JSON.stringify({
        id: 2,
        result: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300 } } },
      }));
      rmSync(join(defaultCodexDir, "auth.json"));
      const logoutSpawn = vi.fn(() => createFakeCodexProcess((msg, emitStdout) => {
        if (msg.method === "initialize") emitStdout({ id: msg.id, result: {} });
        else if (msg.method === "account/read") emitStdout({ id: msg.id, result: { account: null } });
      }));
      const afterLogout = await readCodexQuota({
        command: "/usr/local/bin/codex",
        home: defaultHome,
        env: {},
        spawn: logoutSpawn as never,
        cleanup: async () => {},
      });
      expect(logoutSpawn).toHaveBeenCalledTimes(1);
      expect(afterLogout).toMatchObject({ status: "error", code: "unauthorized" });

      // 6. TTL expiration invalidates cached live quota and spawns a fresh probe.
      const ttlHome = makeTmp();
      writeFileSync(join(ttlHome, "auth.json"), JSON.stringify({
        tokens: { access_token: "oauth-ttl", account_id: "acct-ttl" },
      }));
      const ttlNorm = new CodexEventNormalizer(ttlHome);
      ttlNorm.registerAccountReadRequest(1);
      ttlNorm.normalizeLine(JSON.stringify({
        id: 1,
        result: { account: { type: "chatgpt", email: "ttl@example.test", planType: "pro" } },
      }));
      ttlNorm.registerQuotaReadRequest(2);
      ttlNorm.normalizeLine(JSON.stringify({
        id: 2,
        result: { rateLimits: { primary: { usedPercent: 22, windowDurationMins: 300 } } },
      }));
      vi.advanceTimersByTime(61_000);
      const ttlSpawn = vi.fn(() => makeProbeProc(44, "ttl@example.test"));
      const afterTtl = await readCodexQuota({
        command: "/usr/local/bin/codex",
        env: { CODEX_HOME: ttlHome },
        spawn: ttlSpawn as never,
        cleanup: async () => {},
      });
      expect(ttlSpawn).toHaveBeenCalledTimes(1);
      expect(afterTtl).toMatchObject({ status: "available", limits: [expect.objectContaining({ usedPercent: 44 })] });

      // 7. API-key, empty, and malformed auth.json do not reuse OAuth live quota.
      writeFileSync(join(ttlHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-test-key" }));
      const apiKeyQuota = await readCodexQuota({
        command: "/usr/local/bin/codex",
        env: { CODEX_HOME: ttlHome },
        spawn: vi.fn() as never,
      });
      expect(apiKeyQuota).toBeNull();

      writeFileSync(join(ttlHome, "auth.json"), JSON.stringify({}));
      const emptyAuthQuota = await readCodexQuota({
        command: "/usr/local/bin/codex",
        env: { CODEX_HOME: ttlHome },
        spawn: vi.fn() as never,
      });
      expect(emptyAuthQuota).toMatchObject({ status: "error", code: "unauthorized" });

      writeFileSync(join(ttlHome, "auth.json"), "{not-valid-json");
      const badJsonSpawn = vi.fn(() => makeProbeProc(55, "ttl@example.test"));
      const badJsonQuota = await readCodexQuota({
        command: "/usr/local/bin/codex",
        env: { CODEX_HOME: ttlHome },
        spawn: badJsonSpawn as never,
        cleanup: async () => {},
      });
      expect(badJsonSpawn).not.toHaveBeenCalled();
      expect(badJsonQuota).toMatchObject({ status: "error", code: "unauthorized" });
    } finally {
      vi.useRealTimers();
    }
  });
});

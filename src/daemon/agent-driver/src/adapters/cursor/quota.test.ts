import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { parseCursorQuota, readCursorQuota } from "./quota.js";

const epoch = "A".repeat(22);
const plan = { planInfo: { planName: "Pro", includedUsagePeriod: 2 }, isMerged: true };
const token = (sub: string) => `header.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.signature`;

describe("Cursor machine account quota", () => {
  it("maps merged weekly and separate pools without creating missing usage", () => {
    expect(parseCursorQuota(plan, { planUsage: { totalPercentUsed: 12 }, billingCycleEnd: "1794787200000" }, epoch)).toMatchObject({ status: "available", planName: "Pro", limits: [{ usedPercent: 12, resetsAt: "2026-11-16T00:00:00.000Z", bucket: { window: { kind: "provider_defined", id: "weekly-included" } } }] });
    expect(parseCursorQuota({ ...plan, isMerged: false }, { planUsage: { autoPercentUsed: 0, apiPercentUsed: 95 } }, epoch)).toMatchObject({ limits: [{ usedPercent: 0 }, { usedPercent: 95 }] });
    expect(parseCursorQuota(plan, { planUsage: { totalPercentUsed: "12" } }, epoch)).toMatchObject({ planName: "Pro", limits: [] });
    expect(parseCursorQuota({}, {}, epoch)).toMatchObject({ status: "error", code: "invalid_response" });
  });

  it("uses matching CLI team and native keychain; never sends credentials in observations", async () => {
    const access = token("user-one");
    const fetchUsage = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json(plan));
    const readKeychain = vi.fn(async () => access);
    const result = await readCursorQuota({ env: {}, platform: "darwin", home: "/test", readKeychain, readCredentialsFile: async () => JSON.stringify({ authInfo: { authId: "user-one", activeTeamId: 123 } }), fetchUsage: fetchUsage as typeof fetch });
    expect(readKeychain).toHaveBeenCalledWith("cursor-access-token", "cursor-user");
    expect(new Headers(fetchUsage.mock.calls[0]?.[1]?.headers).get("x-cursor-team-id")).toBe("123");
    expect(JSON.stringify(result)).not.toContain(access);
  });

  it("does not borrow CLI credentials for SDK and honors SDK API-key precedence", async () => {
    const paths: string[] = [];
    const calls: { url: string; auth: string | null }[] = [];
    const fetchUsage: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
      return Response.json(String(url).includes("exchange_user_api_key") ? { accessToken: "exchanged-sdk" } : plan);
    };
    const readKeychain = vi.fn(async () => "wrong-cli");
    const readCredentialsFile = async (path: string) => { paths.push(path); return JSON.stringify({ version: 1, backendUrl: "https://api2.cursor.sh", apiKey: "stored-sdk", createdAtMs: 1794787200000 }); };
    expect(await readCursorQuota({ env: {}, home: "/test", readKeychain, readCredentialsFile, fetchUsage }, "cursor-sdk")).toMatchObject({ status: "available", planName: "Pro", limits: [] });
    expect(paths).toEqual([join("/test", ".cursor", "sdk", "auth.json")]);
    expect(readKeychain).not.toHaveBeenCalled();
    expect(calls[0]?.auth).toBe("Bearer stored-sdk");
    expect(calls.slice(1).every((call) => call.auth === "Bearer exchanged-sdk")).toBe(true);
    paths.length = 0;
    await readCursorQuota({ env: { CURSOR_API_KEY: "env-key" }, readCredentialsFile, fetchUsage }, "cursor-sdk");
    expect(paths).toEqual([]);
    expect(calls[3]?.auth).toBe("Bearer env-key");
    paths.length = 0;
    expect(await readCursorQuota({ env: { CURSOR_API_KEY: "" }, readCredentialsFile, fetchUsage }, "cursor-sdk")).toMatchObject({ status: "error", code: "unauthorized" });
    expect(paths).toEqual([]);
  });

  it.each([{ createdAtMs: undefined }, { createdAtMs: "invalid" }, { apiKeyExpiresAtMs: "invalid" }, { apiKeyExpiresAtMs: 1 }, { backendUrl: "https://api.cursor.com" }, { email: 123 }])("rejects a malformed, expired or backend-mismatched SDK login %j", async (patch) => {
    const fetchUsage = vi.fn();
    const readCredentialsFile = async () => JSON.stringify({ version: 1, backendUrl: "https://api2.cursor.sh", apiKey: "stored-sdk", createdAtMs: 1794787200000, ...patch });
    expect(await readCursorQuota({ env: {}, readCredentialsFile, fetchUsage }, "cursor-sdk")).toMatchObject({ status: "error" });
    expect(fetchUsage).not.toHaveBeenCalled();
  });

  it.each(["file", "memory", "default"])("isolates the native %s credential store on macOS", async (store) => {
    const access = token("keychain-A");
    const readKeychain = vi.fn(async () => access);
    const readCredentialsFile = vi.fn(async (path: string) => {
      if (path.endsWith("cli-config.json")) throw Object.assign(new Error(), { code: "ENOENT" });
      return JSON.stringify({ accessToken: "file-B" });
    });
    const calls: string[] = [];
    const fetchUsage: typeof fetch = async (_url, init) => { calls.push(new Headers(init?.headers).get("authorization") ?? ""); return Response.json(plan); };
    const result = await readCursorQuota({ env: { AGENT_CLI_CREDENTIAL_STORE: store }, platform: "darwin", home: "/test", readKeychain, readCredentialsFile, fetchUsage });
    if (store === "memory") {
      expect(result).toMatchObject({ status: "error", code: "unavailable" });
      expect(readKeychain).not.toHaveBeenCalled();
      expect(readCredentialsFile).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    } else {
      expect(result).toMatchObject({ status: "available" });
      expect(calls).toEqual(Array(2).fill(`Bearer ${store === "file" ? "file-B" : access}`));
      expect(readKeychain).toHaveBeenCalledTimes(store === "file" ? 0 : 1);
      if (store === "default") expect(readCredentialsFile.mock.calls.every(([path]) => path.endsWith("cli-config.json"))).toBe(true);
    }
  });

  it("never falls back from default macOS keychain to a residual file", async () => {
    const readCredentialsFile = vi.fn(async () => JSON.stringify({ accessToken: "residual-file-B" }));
    const fetchUsage = vi.fn();
    for (const readKeychain of [async () => "", async () => { throw new Error("locked"); }]) {
      expect(await readCursorQuota({ env: {}, platform: "darwin", readKeychain, readCredentialsFile, fetchUsage })).toMatchObject({ status: "error" });
    }
    expect(readCredentialsFile).not.toHaveBeenCalled();
    expect(fetchUsage).not.toHaveBeenCalled();
  });

  it("refuses custom SDK endpoints, missing auth and unsafe redirects without local fallback", async () => {
    const fetchUsage = vi.fn();
    const readCredentialsFile = vi.fn(async () => { throw Object.assign(new Error(), { code: "ENOENT" }); });
    expect(await readCursorQuota({ env: { CURSOR_BACKEND_URL: "https://other.invalid", CURSOR_API_KEY: "private" }, fetchUsage }, "cursor-sdk")).toMatchObject({ status: "error", code: "unavailable" });
    expect(await readCursorQuota({ env: {}, platform: "linux", readCredentialsFile, fetchUsage })).toMatchObject({ status: "error", code: "unauthorized" });
    expect(fetchUsage).not.toHaveBeenCalled();
    expect(await readCursorQuota({ env: { CURSOR_API_KEY: "private" }, fetchUsage: (async (_url, init) => { expect(init?.redirect).toBe("error"); return new Response(null, { status: 401 }); }) as typeof fetch })).toMatchObject({ status: "error", code: "unauthorized" });
  });

  it("changes account epochs and discards an old request that completes after replacement", async () => {
    let resolve!: (value: Response) => void;
    const pending = new Promise<Response>((done) => { resolve = done; });
    const first = readCursorQuota({ env: { CURSOR_API_KEY: "old-key" }, fetchUsage: (async () => pending) as typeof fetch });
    await Promise.resolve();
    const fresh = await readCursorQuota({ env: { CURSOR_API_KEY: "new-key" }, fetchUsage: (async (url) => Response.json(String(url).includes("exchange_user_api_key") ? { accessToken: "new-access" } : plan)) as typeof fetch });
    resolve(Response.json({ accessToken: "old-access" }));
    expect(await first).toBeNull();
    expect(fresh).toMatchObject({ status: "available" });
    const signedOut = await readCursorQuota({ env: {}, platform: "linux", readCredentialsFile: async () => { throw Object.assign(new Error(), { code: "ENOENT" }); } });
    expect(signedOut?.sourceEpoch).not.toBe(fresh?.sourceEpoch);
  });

  it("reads Windows DPAPI auth.dpapi when auth.json points to os-secret-store and leaks zero secrets/paths", async () => {
    const access = token("win-dpapi-user");
    const calls: string[] = [];
    const fetchUsage: typeof fetch = async (_url, init) => {
      calls.push(new Headers(init?.headers).get("authorization") ?? "");
      return Response.json(plan);
    };
    const readWindowsDpapi = vi.fn(async (dpapiPath: string) => {
      expect(dpapiPath).toBe(join("/win/Roaming", "Cursor", "auth.dpapi"));
      return JSON.stringify({ accessToken: access });
    });
    const readKeychain = vi.fn(async () => "");
    const readCredentialsFile = vi.fn(async (filePath: string) => {
      if (filePath === join("/win/Roaming", "Cursor", "auth.json")) {
        return JSON.stringify({ storedIn: "os-secret-store" });
      }
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });

    const result = await readCursorQuota({
      env: { APPDATA: "/win/Roaming", LOCALAPPDATA: "/win/Local" },
      platform: "win32",
      home: "/win",
      readCredentialsFile,
      readWindowsDpapi,
      readKeychain,
      fetchUsage,
    });
    expect(result).toMatchObject({ status: "available", planName: "Pro" });
    expect(calls).toEqual([`Bearer ${access}`, `Bearer ${access}`]);
    expect(readKeychain).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(access);
    expect(JSON.stringify(result)).not.toContain("/win");
  });

  it("reads Windows Credential Manager, CURSOR_CONFIG_DIR, ~/.cursor, and %LOCALAPPDATA% fallbacks cleanly", async () => {
    const fetchUsage: typeof fetch = async (_url, init) => Response.json(
      new Headers(init?.headers).get("authorization") ? plan : {},
    );
    const enoent = () => Object.assign(new Error("missing"), { code: "ENOENT" });

    // 1. Windows Credential Manager fallback when auth.json & auth.dpapi are absent
    const credToken = token("win-credman-user");
    const readKeychain = vi.fn(async () => credToken);
    const credResult = await readCursorQuota({
      env: { APPDATA: "/win/Roaming", LOCALAPPDATA: "/win/Local" },
      platform: "win32",
      home: "/win",
      readCredentialsFile: async () => { throw enoent(); },
      readWindowsDpapi: async () => null,
      readKeychain,
      fetchUsage,
    });
    expect(credResult).toMatchObject({ status: "available", planName: "Pro" });
    expect(readKeychain).toHaveBeenCalledWith("cursor-access-token", "cursor-user");

    // 2. CURSOR_CONFIG_DIR takes precedence over APPDATA on win32
    const configToken = token("win-config-dir");
    const configResult = await readCursorQuota({
      env: { CURSOR_CONFIG_DIR: "/win/custom", APPDATA: "/win/Roaming", LOCALAPPDATA: "/win/Local" },
      platform: "win32",
      home: "/win",
      readCredentialsFile: async (filePath) => {
        if (filePath === join("/win/custom", "auth.json")) return JSON.stringify({ accessToken: configToken });
        throw enoent();
      },
      readWindowsDpapi: async () => null,
      readKeychain: async () => "",
      fetchUsage,
    });
    expect(configResult).toMatchObject({ status: "available", planName: "Pro" });

    // 3. Fallback to ~/.cursor/auth.json and %LOCALAPPDATA%\cursor-agent\auth.json
    for (const targetPath of [
      join("/win", ".cursor", "auth.json"),
      join("/win/Local", "Cursor", "auth.json"),
      join("/win/Local", "cursor-agent", "auth.json"),
    ]) {
      const seenPaths: string[] = [];
      const res = await readCursorQuota({
        env: { APPDATA: "/win/Roaming", LOCALAPPDATA: "/win/Local" },
        platform: "win32",
        home: "/win",
        readCredentialsFile: async (filePath) => {
          seenPaths.push(filePath);
          if (filePath === targetPath) return JSON.stringify({ accessToken: token("fallback") });
          throw enoent();
        },
        readWindowsDpapi: async () => null,
        readKeychain: async () => "",
        fetchUsage,
      });
      expect(res).toMatchObject({ status: "available", planName: "Pro" });
      expect(seenPaths).toContain(targetPath);
    }
  });

  it("enforces AGENT_CLI_CREDENTIAL_STORE isolation and honest error mapping on win32", async () => {
    const fetchUsage = vi.fn();
    const enoent = () => Object.assign(new Error("missing"), { code: "ENOENT" });

    // file mode NEVER touches DPAPI or Credential Manager even if auth.json says os-secret-store
    const dpapiSpy = vi.fn(async () => JSON.stringify({ accessToken: "should-not-use" }));
    const credSpy = vi.fn(async () => "should-not-use");
    const fileMode = await readCursorQuota({
      env: { AGENT_CLI_CREDENTIAL_STORE: "file", APPDATA: "/win/Roaming", LOCALAPPDATA: "/win/Local" },
      platform: "win32",
      home: "/win",
      readCredentialsFile: async (filePath) => {
        if (filePath === join("/win/Roaming", "Cursor", "auth.json")) {
          return JSON.stringify({ storedIn: "os-secret-store" });
        }
        throw enoent();
      },
      readWindowsDpapi: dpapiSpy,
      readKeychain: credSpy,
      fetchUsage: fetchUsage as typeof fetch,
    });
    expect(fileMode).toMatchObject({ status: "error", code: "unauthorized", retryable: false });
    expect(dpapiSpy).not.toHaveBeenCalled();
    expect(credSpy).not.toHaveBeenCalled();

    // OS secret store helper failure -> unavailable (retryable: true), NEVER unauthorized
    const osFail = await readCursorQuota({
      env: { APPDATA: "/win/Roaming", LOCALAPPDATA: "/win/Local" },
      platform: "win32",
      home: "/win",
      readCredentialsFile: async () => { throw enoent(); },
      readWindowsDpapi: async () => { throw new Error("dpapi blocked"); },
      readKeychain: async () => { throw new Error("credman blocked"); },
      fetchUsage: fetchUsage as typeof fetch,
    });
    expect(osFail).toMatchObject({ status: "error", code: "unavailable", retryable: true });

    // Corrupt auth.json -> invalid_response (retryable: true)
    const corrupt = await readCursorQuota({
      env: { APPDATA: "/win/Roaming", LOCALAPPDATA: "/win/Local" },
      platform: "win32",
      home: "/win",
      readCredentialsFile: async () => "{not-json",
      readWindowsDpapi: async () => null,
      readKeychain: async () => "",
      fetchUsage: fetchUsage as typeof fetch,
    });
    expect(corrupt).toMatchObject({ status: "error", code: "invalid_response", retryable: true });

    // Corrupt DPAPI JSON -> invalid_response (retryable: true), NOT unauthorized
    const corruptDpapi = await readCursorQuota({
      env: { APPDATA: "/win/Roaming", LOCALAPPDATA: "/win/Local" },
      platform: "win32",
      home: "/win",
      readCredentialsFile: async () => { throw enoent(); },
      readWindowsDpapi: async () => "{not-json",
      readKeychain: async () => "",
      fetchUsage: fetchUsage as typeof fetch,
    });
    expect(corruptDpapi).toMatchObject({ status: "error", code: "invalid_response", retryable: true });

    // Corrupt Credential Manager JSON -> invalid_response (retryable: true), NOT unauthorized
    const corruptCredMan = await readCursorQuota({
      env: { APPDATA: "/win/Roaming", LOCALAPPDATA: "/win/Local" },
      platform: "win32",
      home: "/win",
      readCredentialsFile: async () => { throw enoent(); },
      readWindowsDpapi: async () => null,
      readKeychain: async () => "{bad-json",
      fetchUsage: fetchUsage as typeof fetch,
    });
    expect(corruptCredMan).toMatchObject({ status: "error", code: "invalid_response", retryable: true });

    // CURSOR_CONFIG_DIR\auth.dpapi works even when CURSOR_CONFIG_DIR\auth.json is absent
    const dpapiAttempts: string[] = [];
    const customDpapiFetch = vi.fn(async (url: string) => new Response(JSON.stringify(
      url.includes("GetPlanInfo")
        ? { planInfo: { planName: "Pro", includedUsagePeriod: 1 }, isMerged: true }
        : { planUsage: { totalPercentUsed: 12 }, billingCycleEnd: "1780000000000" },
    ), { status: 200 }));
    const customDirDpapi = await readCursorQuota({
      env: { CURSOR_CONFIG_DIR: "/win/custom", APPDATA: "/win/Roaming", LOCALAPPDATA: "/win/Local" },
      platform: "win32",
      home: "/win",
      readCredentialsFile: async () => { throw enoent(); },
      readWindowsDpapi: async (dpapiPath) => {
        dpapiAttempts.push(dpapiPath);
        if (dpapiPath === join("/win/custom", "auth.dpapi")) {
          return JSON.stringify({ accessToken: "custom-dpapi-token" });
        }
        return null;
      },
      readKeychain: async () => "",
      fetchUsage: customDpapiFetch as typeof fetch,
    });
    expect(dpapiAttempts).toEqual([join("/win/custom", "auth.dpapi")]);
    expect(customDirDpapi).toMatchObject({ status: "available", planName: "Pro" });

    // Clean missing across every CLI store -> unauthorized (retryable: false)
    const cleanMissing = await readCursorQuota({
      env: { APPDATA: "/win/Roaming", LOCALAPPDATA: "/win/Local" },
      platform: "win32",
      home: "/win",
      readCredentialsFile: async () => { throw enoent(); },
      readWindowsDpapi: async () => null,
      readKeychain: async () => "",
      fetchUsage: fetchUsage as typeof fetch,
    });
    expect(cleanMissing).toMatchObject({ status: "error", code: "unauthorized", retryable: false });
    expect(fetchUsage).not.toHaveBeenCalled();
  });
});

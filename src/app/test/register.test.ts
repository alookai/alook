import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const testState = vi.hoisted(() => ({ dir: "" }));
vi.mock("../src/lib/constants.js", () => ({
  get SELF_HOSTED_DIR() {
    return testState.dir;
  },
}));

import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@alook/shared";
import {
  registerUser,
  createPairingToken,
  waitForServer,
} from "../src/lib/register.js";

const BASE = "http://localhost:3000";

/** Build a fetch Response with a Set-Cookie session header. */
function sessionResponse(ok = true, status = 200) {
  const headers = new Headers();
  // jsdom-less node Headers supports getSetCookie via append
  headers.append("set-cookie", "better-auth.session_token=abc; Path=/");
  return {
    ok,
    status,
    headers,
    text: async () => "",
    json: async () => ({}),
  } as unknown as Response;
}

beforeEach(() => {
  testState.dir = mkdtempSync(join(tmpdir(), "alook-register-test-"));
  vi.restoreAllMocks();
  // Make console quiet and prevent process.exit from killing the test runner.
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  if (testState.dir) rmSync(testState.dir, { recursive: true, force: true });
});

describe("registerUser", () => {
  it("returns a session cookie on successful signup with a persisted high-entropy password", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sessionResponse());
    vi.stubGlobal("fetch", fetchMock);
    const result = await registerUser(BASE, "x@t.com");
    expect(result.sessionCookie).toContain("better-auth.session_token");

    const signupBody = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as { password: string };
    expect(signupBody.password).not.toBe("dev-password-000");
    expect(signupBody.password.length).toBeGreaterThanOrEqual(40);

    const passwordFile = join(testState.dir, ".owner-password");
    expect(existsSync(passwordFile)).toBe(true);
    expect(readFileSync(passwordFile, "utf8").trim()).toBe(signupBody.password);
    if (process.platform !== "win32") {
      expect(statSync(passwordFile).mode & 0o777).toBe(0o600);
      expect(statSync(testState.dir).mode & 0o777).toBe(0o700);
    }
  });

  it("reuses the persisted owner password on sign-in fallback when account exists", async () => {
    const fetchMock = vi
      .fn()
      // first signup creates & persists random password
      .mockResolvedValueOnce(sessionResponse())
      // second run: signup fails with "already exists", falls back to sign-in
      .mockResolvedValueOnce({ ok: false, status: 400, text: async () => "User already exists", headers: new Headers() } as unknown as Response)
      .mockResolvedValueOnce(sessionResponse());
    vi.stubGlobal("fetch", fetchMock);

    await registerUser(BASE, "x@t.com");
    const firstPw = (JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as { password: string }).password;

    const result = await registerUser(BASE, "x@t.com");
    expect(result.sessionCookie).toContain("better-auth.session_token");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2]![0]).toContain("/api/auth/sign-in/email");
    const signInPw = (JSON.parse(String(fetchMock.mock.calls[2]![1]?.body)) as { password: string }).password;
    expect(signInPw).toBe(firstPw);
  });

  it("upgrades a legacy DEV_PASSWORD account via /api/auth/change-password on first random password creation", async () => {
    const fetchMock = vi
      .fn()
      // signup fails: account already exists from older self-hosted install
      .mockResolvedValueOnce({ ok: false, status: 400, text: async () => "User already exists", headers: new Headers() } as unknown as Response)
      // sign-in with fresh random password fails
      .mockResolvedValueOnce({ ok: false, status: 401, text: async () => "Invalid credentials", headers: new Headers() } as unknown as Response)
      // legacy DEV_PASSWORD sign-in succeeds
      .mockResolvedValueOnce(sessionResponse())
      // change-password upgrades account to the persisted random password
      .mockResolvedValueOnce(sessionResponse());
    vi.stubGlobal("fetch", fetchMock);

    const result = await registerUser(BASE, "legacy@local.alook");
    expect(result.sessionCookie).toContain("better-auth.session_token");
    expect(result.password.length).toBeGreaterThanOrEqual(40);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[3]![0]).toBe(`${BASE}/api/auth/change-password`);
    const changeBody = JSON.parse(String(fetchMock.mock.calls[3]![1]?.body)) as {
      currentPassword: string;
      newPassword: string;
      revokeOtherSessions: boolean;
    };
    expect(changeBody.currentPassword).toBe("dev-password-000");
    expect(changeBody.newPassword).toBe(result.password);
    expect(changeBody.revokeOtherSessions).toBe(true);
  });

  it("retries legacy DEV_PASSWORD migration even when .owner-password already exists from an interrupted run", async () => {
    writeFileSync(join(testState.dir, ".owner-password"), "persisted-random-password-0123456789abcdef\n", { mode: 0o600 });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 400, text: async () => "User already exists", headers: new Headers() } as unknown as Response)
      .mockResolvedValueOnce({ ok: false, status: 401, text: async () => "Invalid credentials", headers: new Headers() } as unknown as Response)
      .mockResolvedValueOnce(sessionResponse())
      .mockResolvedValueOnce(sessionResponse());
    vi.stubGlobal("fetch", fetchMock);
    const result = await registerUser(BASE, "legacy@local.alook");
    expect(result.password).toBe("persisted-random-password-0123456789abcdef");
    expect(fetchMock.mock.calls[3]![0]).toBe(`${BASE}/api/auth/change-password`);
  });

  it("refuses a symlinked owner password file", async () => {
    const target = join(testState.dir, "other.txt");
    writeFileSync(target, "hijacked\n");
    symlinkSync(target, join(testState.dir, ".owner-password"));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(sessionResponse()));
    await expect(registerUser(BASE, "x@t.com")).rejects.toThrow("non-regular owner password file");
  });

  it("exits when signup fails for a non-conflict reason", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => "boom", headers: new Headers() } as unknown as Response));
    const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    await expect(registerUser(BASE, "x@t.com")).rejects.toThrow("exit");
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe("createPairingToken", () => {
  it("creates a community pairing token with the authenticated session", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true, status: 200, headers: new Headers(),
      json: async () => ({ tokenId: "cmt_pair", expiresAt: "2026-08-14T02:00:00Z" }),
    } as unknown as Response);
    vi.stubGlobal("fetch", fetchMock);
    const result = await createPairingToken(BASE, "session-cookie");
    expect(result.tokenId).toBe("cmt_pair");
    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/api/community/machines/pair`, expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({
        Cookie: "session-cookie",
        Origin: BASE,
        [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
      }),
    }));
  });

  it("rejects an invalid pairing response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true, status: 200, headers: new Headers(),
      json: async () => ({ tokenId: "al_legacy" }),
    } as unknown as Response));
    await expect(createPairingToken(BASE, "cookie")).rejects.toThrow("invalid token");
  });

  it("surfaces pairing failures", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => "no", headers: new Headers() } as unknown as Response));
    await expect(createPairingToken(BASE, "cookie")).rejects.toThrow("pairing token (500)");
  });
});

describe("waitForServer", () => {
  it("returns once the server responds below 500", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status: 200 } as unknown as Response));
    await expect(waitForServer(BASE, 5000)).resolves.toBeUndefined();
  });

  it("exits when the server never comes up before the deadline", async () => {
    // A non-positive timeout makes the deadline already-past, so the poll loop is
    // skipped and the not-started exit(1) path runs — no timer plumbing needed.
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
    vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    await expect(waitForServer(BASE, 0)).rejects.toThrow("exit");
  });
});

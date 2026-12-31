import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const tempDirs: string[] = [];

afterEach(() => {
  vi.doUnmock("node:child_process");
  vi.doUnmock("node:fs/promises");
  vi.resetModules();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function loadWithExecFile(execFileImpl: (...args: any[]) => unknown) {
  vi.resetModules();
  vi.doMock("node:child_process", async () => {
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    return { ...actual, execFile: execFileImpl };
  });
  return import("./windows-credentials.js");
}

describe("Windows credential readers", () => {
  it("resolves powershell.exe from SystemRoot/WINDIR case-insensitively", async () => {
    const mod = await import("./windows-credentials.js");
    expect(mod.resolveWindowsPowerShellPath({ systemroot: "D:\\Win" }))
      .toBe("D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(mod.resolveWindowsPowerShellPath({ WINDIR: "C:\\Windows" }))
      .toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(mod.resolveWindowsPowerShellPath({})).toBe("powershell.exe");
  });

  it("returns null without spawning PowerShell when auth.dpapi is missing (ENOENT)", async () => {
    const execFileMock = vi.fn();
    const mod = await loadWithExecFile(execFileMock);
    const dir = mkdtempSync(join(tmpdir(), "alook-win-dpapi-missing-"));
    tempDirs.push(dir);
    await expect(mod.readWindowsDpapiFile(join(dir, "auth.dpapi"), {})).resolves.toBeNull();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("throws 0-PII error when auth.dpapi access fails with non-ENOENT errno", async () => {
    vi.resetModules();
    vi.doMock("node:fs/promises", async () => {
      const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      return {
        ...actual,
        access: vi.fn(async () => {
          throw Object.assign(new Error("EACCES C:\\Users\\secret\\auth.dpapi"), { code: "EACCES" });
        }),
      };
    });
    const mod = await import("./windows-credentials.js");
    await expect(mod.readWindowsDpapiFile("C:\\Users\\secret\\auth.dpapi", {}))
      .rejects.toThrow("Windows DPAPI credential file is inaccessible");
  });

  it("unseals auth.dpapi via execFile with windowsHide, 3s timeout, scrubbed env, and base64 path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-win-dpapi-ok-"));
    tempDirs.push(dir);
    const dpapiFile = join(dir, "auth.dpapi");
    writeFileSync(dpapiFile, "opaque-dpapi-blob");

    let capturedCommand = "";
    let capturedArgs: string[] = [];
    let capturedOpts: Record<string, unknown> = {};
    const execFileMock = vi.fn((
      cmd: string,
      args: string[],
      opts: Record<string, unknown>,
      cb: (err: unknown, res?: { stdout: string; stderr: string }) => void,
    ) => {
      capturedCommand = cmd;
      capturedArgs = args;
      capturedOpts = opts;
      cb(null, { stdout: ' {"accessToken":"dpapi-secret-token"} ', stderr: "" });
    });
    const mod = await loadWithExecFile(execFileMock);
    const raw = await mod.readWindowsDpapiFile(dpapiFile, {
      SystemRoot: "C:\\Windows",
      ALOOK_MACHINE_KEY: "cmk_should_not_leak",
    });

    expect(raw).toBe('{"accessToken":"dpapi-secret-token"}');
    expect(capturedCommand).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(capturedArgs).toContain("-NoProfile");
    expect(capturedArgs.join(" ")).not.toContain(dpapiFile);
    expect(capturedOpts.windowsHide).toBe(true);
    expect(capturedOpts.timeout).toBe(mod.WINDOWS_CREDENTIAL_TIMEOUT_MS);
    const env = capturedOpts.env as Record<string, string | undefined>;
    expect(env.ALOOK_MACHINE_KEY).toBeUndefined();
    expect(Buffer.from(env.WIN_DPAPI_PATH_B64!, "base64").toString("utf8")).toBe(dpapiFile);
  });

  it("maps DPAPI exit code 3 to null and other failures to 0-PII error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-win-dpapi-err-"));
    tempDirs.push(dir);
    const dpapiFile = join(dir, "auth.dpapi");
    writeFileSync(dpapiFile, "blob");

    const exitNotFound = vi.fn((_c: unknown, _a: unknown, _o: unknown, cb: (err: unknown) => void) => {
      cb(Object.assign(new Error("not found"), { code: 3 }));
    });
    let mod = await loadWithExecFile(exitNotFound);
    await expect(mod.readWindowsDpapiFile(dpapiFile, {})).resolves.toBeNull();

    const exitFailed = vi.fn((_c: unknown, _a: unknown, _o: unknown, cb: (err: unknown) => void) => {
      cb(Object.assign(new Error("DPAPI secret C:\\Users\\alice\\token"), { code: 1 }));
    });
    mod = await loadWithExecFile(exitFailed);
    await expect(mod.readWindowsDpapiFile(dpapiFile, {})).rejects.toThrow("Windows DPAPI credential read failed");
  });

  it("reads Windows Credential Manager generic secret cleanly and handles not-found vs error", async () => {
    let capturedOpts: Record<string, unknown> = {};
    const okExec = vi.fn((
      _c: unknown,
      _a: unknown,
      opts: Record<string, unknown>,
      cb: (err: unknown, res?: { stdout: string; stderr: string }) => void,
    ) => {
      capturedOpts = opts;
      cb(null, { stdout: "  cred-manager-jwt  ", stderr: "" });
    });
    let mod = await loadWithExecFile(okExec);
    await expect(mod.readWindowsGenericCredential("cursor-access-token", "cursor-user", {
      SystemRoot: "C:\\Windows",
      ALOOK_ACCESS_CODE: "secret_strip",
    })).resolves.toBe("cred-manager-jwt");
    expect(capturedOpts.windowsHide).toBe(true);
    expect(capturedOpts.timeout).toBe(mod.WINDOWS_CREDENTIAL_TIMEOUT_MS);
    const env = capturedOpts.env as Record<string, string | undefined>;
    expect(env.WIN_CRED_SERVICE).toBe("cursor-access-token");
    expect(env.WIN_CRED_ACCOUNT).toBe("cursor-user");
    expect(env.ALOOK_ACCESS_CODE).toBeUndefined();

    const notFoundExec = vi.fn((_c: unknown, _a: unknown, _o: unknown, cb: (err: unknown) => void) => {
      cb(Object.assign(new Error("missing"), { code: 3 }));
    });
    mod = await loadWithExecFile(notFoundExec);
    await expect(mod.readWindowsGenericCredential("cursor-access-token", "cursor-user", {})).resolves.toBeNull();

    const failExec = vi.fn((_c: unknown, _a: unknown, _o: unknown, cb: (err: unknown) => void) => {
      cb(Object.assign(new Error("EPERM C:\\Windows\\System32\\powershell.exe"), { code: "EPERM" }));
    });
    mod = await loadWithExecFile(failExec);
    await expect(mod.readWindowsGenericCredential("cursor-access-token", "cursor-user", {}))
      .rejects.toThrow("Windows Credential Manager read failed");
  });
});

import { EventEmitter } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MachineAccountLoginFlowSchema } from "@alook/shared";
import { AccountLoginManager, type LoginChildProcess } from "./account-login.js";
import { AccountStore } from "./account-store.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "account-login-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeChild(): LoginChildProcess & {
  writes: string[];
  stdinEmitter: EventEmitter;
  emitStdout: (text: string) => void;
  emitStderr: (text: string) => void;
  closeWith: (code: number) => void;
} {
  const proc = new EventEmitter() as LoginChildProcess & {
    writes: string[];
    stdinEmitter: EventEmitter;
    emitStdout: (text: string) => void;
    emitStderr: (text: string) => void;
    closeWith: (code: number) => void;
  };
  const stdinEmitter = new EventEmitter();
  proc.stdinEmitter = stdinEmitter;
  proc.writes = [];
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = {
    destroyed: false,
    writable: true,
    writableEnded: false,
    on: (ev, fn) => stdinEmitter.on(ev, fn),
    write: (chunk: string) => {
      proc.writes.push(chunk);
      return true;
    },
  };
  proc.kill = vi.fn(() => true);
  proc.emitStdout = (text: string) => { proc.stdout?.emit("data", Buffer.from(text)); };
  proc.emitStderr = (text: string) => { proc.stderr?.emit("data", Buffer.from(text)); };
  proc.closeWith = (code: number) => { proc.emit("close", code, null); };
  return proc;
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const head = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${head}.${body}.sig`;
}

describe("AccountLoginManager", () => {
  it("runs isolated Claude login, validates credentials, handles split chunks & OAuth URL scrubbing, and guards stdin/control chars", async () => {
    const root = makeTmp();
    mkdirSync(join(root, ".claude", "skills"), { recursive: true });
    writeFileSync(join(root, ".claude", ".credentials.json"), JSON.stringify({ secret: "host" }));
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "ambient-host-token");

    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const child = fakeChild();
    let capturedEnv: NodeJS.ProcessEnv = {};
    let capturedArgs: string[] = [];

    const onCompleted = vi.fn();
    const manager = new AccountLoginManager({
      store,
      hostHomeDir: root,
      platform: "linux",
      resolveCommand: () => "/usr/local/bin/claude",
      spawn: (_cmd, args, opts) => {
        capturedArgs = args;
        capturedEnv = opts.env;
        return child;
      },
      terminateProcess: vi.fn(),
      onCompleted,
    });

    const started = await manager.startLogin("claude", { label: "Claude Alt" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(MachineAccountLoginFlowSchema.safeParse(started.flow).success).toBe(true);
    expect(await manager.startLogin("claude")).toMatchObject({ ok: false, code: "LOGIN_IN_PROGRESS" });

    expect(capturedArgs).toEqual(["auth", "login"]);
    expect(capturedEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(capturedEnv.CLAUDE_CONFIG_DIR).toBe(store.accountHomeDir("claude", started.accountId));
    expect(lstatSync(join(capturedEnv.CLAUDE_CONFIG_DIR!, "skills")).isSymbolicLink()).toBe(true);

    // Localhost & secret-bearing callback URLs are ignored; split-chunk valid URL is captured once
    child.emitStdout("Callback http://localhost:8080/callback?code=leak\n");
    child.emitStdout("Leak https://claude.ai/cb#access_token=secret123\n");
    child.emitStdout("\u001b[32mOpen https://claude.ai/oauth/auth");
    child.emitStdout("orize?state=xyz\u001b[0m\n");
    child.emitStdout("Ignored second https://evil.example/phish\n");
    expect(manager.getLoginFlow("claude")).toMatchObject({
      status: "pending",
      verificationUrl: "https://claude.ai/oauth/authorize?state=xyz",
    });

    // Prompt transitions to awaiting_code (even without trailing newline)
    child.emitStdout("Paste authorization code: ");
    expect(MachineAccountLoginFlowSchema.parse(manager.getLoginFlow("claude"))).toMatchObject({
      status: "awaiting_code",
      verificationUrl: "https://claude.ai/oauth/authorize?state=xyz",
    });

    // EPIPE on stdin never throws uncaught error
    expect(() => child.stdinEmitter.emit("error", new Error("EPIPE"))).not.toThrow();

    // Control characters rejected with LOGIN_CODE_INVALID; wrong flowId returns LOGIN_NOT_FOUND
    expect(manager.submitLoginCode("claude", "AUTH-CODE-99", "wrong-flow")).toMatchObject({ ok: false, code: "LOGIN_NOT_FOUND" });
    expect(manager.submitLoginCode("claude", "BAD\u0000CODE", started.flow.flowId)).toMatchObject({ ok: false, code: "LOGIN_CODE_INVALID" });
    expect(manager.submitLoginCode("claude", "BAD\r\nINJECT", started.flow.flowId)).toMatchObject({ ok: false, code: "LOGIN_CODE_INVALID" });
    expect(manager.submitLoginCode("claude", "AUTH-CODE-99", started.flow.flowId)).toEqual({ ok: true });
    expect(child.writes).toEqual(["AUTH-CODE-99\n"]);

    // Write valid isolated Claude credentials before exit 0
    writeFileSync(join(capturedEnv.CLAUDE_CONFIG_DIR!, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: "isolated-claude-tok" },
    }));

    const donePromise = manager.awaitLogin("claude")!;
    child.closeWith(0);
    const done = await donePromise;
    expect(done.status).toBe("completed");
    expect(onCompleted).toHaveBeenCalledWith("claude", started.accountId);
    expect(store.list("claude").accounts.some((a) => a.id === started.accountId && a.label === "Claude Alt")).toBe(true);
  });

  it("rejects Claude exit 0 when neither hashed Keychain nor .credentials.json contains an accessToken, and accepts Keychain on darwin", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root, platform: "darwin" });

    // 1. Missing credentials on exit 0 -> fails & cleans up dir
    const emptyChild = fakeChild();
    const mEmpty = new AccountLoginManager({
      store,
      hostHomeDir: root,
      platform: "darwin",
      resolveCommand: () => "/usr/local/bin/claude",
      readClaudeKeychain: () => null,
      spawn: () => emptyChild,
      terminateProcess: vi.fn(),
    });
    const s1 = await mEmpty.startLogin("claude");
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    const p1 = mEmpty.awaitLogin("claude")!;
    emptyChild.closeWith(0);
    expect((await p1).status).toBe("failed");
    expect(existsSync(store.accountDir("claude", s1.accountId))).toBe(false);

    // 2. Valid hashed Keychain secret on darwin -> completes
    const kcChild = fakeChild();
    const mKc = new AccountLoginManager({
      store,
      hostHomeDir: root,
      platform: "darwin",
      resolveCommand: () => "/usr/local/bin/claude",
      readClaudeKeychain: () => JSON.stringify({ claudeAiOauth: { accessToken: "kc-tok" } }),
      spawn: () => kcChild,
      terminateProcess: vi.fn(),
    });
    const s2 = await mKc.startLogin("claude");
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    const p2 = mKc.awaitLogin("claude")!;
    kcChild.closeWith(0);
    expect((await p2).status).toBe("completed");
  });

  it("awaits terminateProcess BEFORE deleting dirs/Keychain on cancel, and preserves accountDir on re-auth cancel", async () => {
    const root = makeTmp();
    const deleteClaudeKeychainItem = vi.fn(async () => {});
    const store = new AccountStore({
      alookHome: join(root, ".alook"),
      hostHomeDir: root,
      platform: "darwin",
      deleteClaudeKeychainItem,
    });

    const child = fakeChild();
    let releaseKill!: () => void;
    const killGate = new Promise<void>((r) => { releaseKill = r; });
    const manager = new AccountLoginManager({
      store,
      hostHomeDir: root,
      platform: "darwin",
      resolveCommand: () => "/usr/local/bin/claude",
      spawn: () => child,
      terminateProcess: () => killGate,
    });

    const started = await manager.startLogin("claude");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const accountDir = store.accountDir("claude", started.accountId);
    expect(existsSync(accountDir)).toBe(true);

    expect(await manager.cancelLogin("claude", "wrong-flow")).toMatchObject({ ok: false, code: "LOGIN_NOT_FOUND" });
    const cancelling = manager.cancelLogin("claude", started.flow.flowId);
    // Directory MUST still exist while child termination is in flight!
    await Promise.resolve();
    expect(existsSync(accountDir)).toBe(true);
    expect(deleteClaudeKeychainItem).not.toHaveBeenCalled();

    releaseKill();
    expect(await cancelling).toEqual({ ok: true });
    expect(existsSync(accountDir)).toBe(false);
    expect(deleteClaudeKeychainItem).toHaveBeenCalledTimes(1);

    // Re-auth guards default account and preserves existing accountDir when cancelled
    expect(await manager.startLogin("claude", { accountId: "default" })).toMatchObject({ ok: false, code: "DEFAULT_ACCOUNT_PROTECTED" });
    const { account: existing } = store.addOrUpdateAccount("claude", { id: "acc_keep", label: "Keep" });
    const reauthChild = fakeChild();
    const reauthMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/claude",
      spawn: () => reauthChild,
      terminateProcess: vi.fn(),
    });
    const reauth = await reauthMgr.startLogin("claude", { accountId: existing.id });
    expect(reauth.ok).toBe(true);
    if (!reauth.ok) return;
    await reauthMgr.cancelLogin("claude", reauth.flow.flowId);
    expect(existsSync(store.accountDir("claude", existing.id))).toBe(true);
  });

  it("runs Codex device-auth login keeping status pending while populating verificationUrl + userCode, then promotes staging dir", async () => {
    const root = makeTmp();
    mkdirSync(join(root, ".codex"), { recursive: true });
    writeFileSync(join(root, ".codex", "config.toml"), 'model = "gpt-5.4"\n');

    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const child = fakeChild();
    let stagingDir = "";
    let capturedArgs: string[] = [];

    const manager = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/codex",
      spawn: (_cmd, args, opts) => {
        capturedArgs = args;
        stagingDir = opts.env.CODEX_HOME ?? "";
        return child;
      },
      terminateProcess: vi.fn(),
    });

    const started = await manager.startLogin("codex");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(capturedArgs).toEqual(["login", "--device-auth"]);

    // Date-like tokens (2026-1222) are ignored; real device code captured without forcing awaiting_code
    child.emitStdout("Date 2026-1222: Visit https://auth.openai.com/codex/device and use code WXYZ-7890\n");
    expect(MachineAccountLoginFlowSchema.parse(manager.getLoginFlow("codex"))).toMatchObject({
      status: "pending",
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "WXYZ-7890",
    });

    writeFileSync(join(stagingDir, "auth.json"), JSON.stringify({
      tokens: {
        access_token: "new-codex-token",
        id_token: makeFakeJwt({ email: "codex-alt@example.test" }),
      },
    }));

    const donePromise = manager.awaitLogin("codex")!;
    child.closeWith(0);
    expect((await donePromise).status).toBe("completed");
    expect(existsSync(stagingDir)).toBe(false);
    expect(readFileSync(join(store.accountHomeDir("codex", started.accountId), "config.toml"), "utf8")).toContain("gpt-5.4");
    expect(store.list("codex").accounts.find((a) => a.id === started.accountId)?.email).toBe("codex-alt@example.test");
  });

  it("rejects agy < 1.5.16 with AGY_VERSION_UNSUPPORTED, rejects non-credential json on exit 0, and succeeds with real token file", async () => {
    const root = makeTmp();
    mkdirSync(join(root, ".gemini"), { recursive: true });
    writeFileSync(join(root, ".gemini", "AGENTS.md"), "# User instructions\n");
    writeFileSync(join(root, ".gemini", "settings.json"), JSON.stringify({
      theme: "dark",
      oauthToken: "must-strip",
      nested: { apiKey: "must-strip", fontSize: 14 },
    }));

    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const spawnSpy = vi.fn();

    const oldManager = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/agy",
      probeAgyVersion: () => "1.5.15",
      spawn: spawnSpy,
    });
    expect(await oldManager.startLogin("agy")).toMatchObject({ ok: false, code: "AGY_VERSION_UNSUPPORTED" });
    expect(spawnSpy).not.toHaveBeenCalled();

    // Non-credential JSON file must NOT pass Agy credential validation
    const badChild = fakeChild();
    let badStaging = "";
    const badMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/agy",
      probeAgyVersion: async () => "1.5.16",
      spawn: (_cmd, _args, opts) => {
        badStaging = opts.env.GEMINI_HOME!;
        return badChild;
      },
      terminateProcess: vi.fn(),
    });
    const sBad = await badMgr.startLogin("agy");
    expect(sBad.ok).toBe(true);
    writeFileSync(join(badStaging, "telemetry.json"), JSON.stringify({ runs: 1 }));
    const badDone = badMgr.awaitLogin("agy")!;
    badChild.closeWith(0);
    expect((await badDone).status).toBe("failed");

    // Real credential file succeeds
    const child = fakeChild();
    let agyEnv: NodeJS.ProcessEnv = {};
    let agyArgs: string[] = [];
    const newManager = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/agy",
      probeAgyVersion: async () => "1.5.16",
      spawn: (_cmd, args, opts) => {
        agyArgs = args;
        agyEnv = opts.env;
        return child;
      },
      terminateProcess: vi.fn(),
    });

    const started = await newManager.startLogin("agy");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(agyArgs).toEqual(["login", "--no-browser"]);
    expect(agyEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
    const stagingDir = agyEnv.GEMINI_HOME!;
    expect(JSON.parse(readFileSync(join(stagingDir, "settings.json"), "utf8"))).toEqual({
      theme: "dark",
      nested: { fontSize: 14 },
    });

    writeFileSync(join(stagingDir, "oauth_creds.json"), JSON.stringify({
      access_token: "agy-isolated-token",
      email: "agy-alt@example.test",
    }));
    const donePromise = newManager.awaitLogin("agy")!;
    child.closeWith(0);
    expect((await donePromise).status).toBe("completed");
    expect(store.list("agy").accounts.find((a) => a.id === started.accountId)?.email).toBe("agy-alt@example.test");
  });

  it("terminates and cleans up staging dir on login timeout with path-free error", async () => {
    vi.useFakeTimers();
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const child = fakeChild();
    let stagingDir = "";
    const terminateProcess = vi.fn(async () => {});
    const manager = new AccountLoginManager({
      store,
      hostHomeDir: root,
      timeoutMs: 1_000,
      resolveCommand: () => "/usr/local/bin/codex",
      spawn: (_cmd, _args, opts) => {
        stagingDir = opts.env.CODEX_HOME!;
        return child;
      },
      terminateProcess,
    });
    const started = await manager.startLogin("codex");
    expect(started.ok).toBe(true);
    const donePromise = manager.awaitLogin("codex")!;
    await vi.advanceTimersByTimeAsync(1_001);
    const done = await donePromise;
    expect(done.status).toBe("failed");
    expect(done.error).toBe("LOGIN_TIMEOUT");
    expect(terminateProcess).toHaveBeenCalledWith(child);
    expect(existsSync(stagingDir)).toBe(false);
  });

  it("blocks concurrent startLogin(\"agy\") during async probeAgy via startingPools TOCTOU guard", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    let releaseProbe!: (ver: string) => void;
    const probeGate = new Promise<string>((r) => { releaseProbe = r; });
    const spawnSpy = vi.fn(() => fakeChild());
    const mgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/agy",
      probeAgyVersion: () => probeGate,
      spawn: spawnSpy,
      terminateProcess: vi.fn(),
    });

    const first = mgr.startLogin("agy");
    expect(mgr.isLoginActive("agy")).toBe(true);
    const second = await mgr.startLogin("agy");
    expect(second).toMatchObject({ ok: false, code: "LOGIN_IN_PROGRESS" });

    releaseProbe("1.5.16");
    expect((await first).ok).toBe(true);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    await mgr.cancelAll();
  });

  it("handles missing CLI, spawn throw, non-zero exit, process error, and closed stdin cleanly", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });

    // Missing CLI
    const missingMgr = new AccountLoginManager({ store, hostHomeDir: root, resolveCommand: () => undefined });
    expect(await missingMgr.startLogin("codex")).toMatchObject({ ok: false, code: "LOGIN_START_FAILED" });

    // Spawn throws -> cleans up staging dir
    const throwMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/codex",
      spawn: () => { throw new Error("ENOENT"); },
    });
    expect(await throwMgr.startLogin("codex")).toMatchObject({ ok: false, code: "LOGIN_START_FAILED" });

    // Non-zero exit + destroyed stdin rejection
    const child = fakeChild();
    child.stdin!.destroyed = true;
    const mgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/codex",
      spawn: () => child,
      terminateProcess: vi.fn(),
    });
    const started = await mgr.startLogin("codex");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(mgr.submitLoginCode("codex", "CODE-1", started.flow.flowId)).toMatchObject({ ok: false, code: "LOGIN_CODE_FAILED" });
    const donePromise = mgr.awaitLogin("codex")!;
    child.closeWith(1);
    expect((await donePromise)).toMatchObject({ status: "failed", error: expect.stringContaining("exited with code 1") });

    // Child emits error event
    const errChild = fakeChild();
    const errMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/codex",
      spawn: () => errChild,
      terminateProcess: vi.fn(),
    });
    await errMgr.startLogin("codex");
    const errDone = errMgr.awaitLogin("codex")!;
    errChild.emit("error", new Error("spawn failure"));
    expect((await errDone).status).toBe("failed");
  });

  it.each([
    { name: "missing auth.json", write: null },
    { name: "malformed auth.json", write: "{bad-json" },
    { name: "empty OAuth tokens", write: JSON.stringify({ tokens: {} }) },
  ])("fails Codex login cleanly on $name", async ({ write }) => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const child = fakeChild();
    let stagingDir = "";
    const mgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/codex",
      spawn: (_cmd, _args, opts) => {
        stagingDir = opts.env.CODEX_HOME!;
        return child;
      },
      terminateProcess: vi.fn(),
    });
    const started = await mgr.startLogin("codex");
    expect(started.ok).toBe(true);
    if (write !== null) writeFileSync(join(stagingDir, "auth.json"), write);
    const done = mgr.awaitLogin("codex")!;
    child.closeWith(0);
    expect((await done).status).toBe("failed");
    expect(existsSync(stagingDir)).toBe(false);
  });

  it("covers unknown re-auth accountId, claude spawn throw cleanup, throwing stdin.write, and default spawn/probe/terminate paths", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });

    // Unknown re-auth accountId & Claude spawn throw cleanup
    const claudeThrowMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/claude",
      spawn: () => { throw new Error("spawn fail"); },
    });
    expect(await claudeThrowMgr.startLogin("claude", { accountId: "acc_missing" })).toMatchObject({ ok: false, code: "ACCOUNT_NOT_FOUND" });
    expect(await claudeThrowMgr.startLogin("claude")).toMatchObject({ ok: false, code: "LOGIN_START_FAILED" });

    // stdin.write throwing returns LOGIN_CODE_FAILED; default terminate handles pid-less child via child.kill
    const throwWriteChild = fakeChild();
    throwWriteChild.stdin!.write = () => { throw new Error("broken pipe"); };
    const throwWriteMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/codex",
      spawn: () => throwWriteChild,
    });
    const s1 = await throwWriteMgr.startLogin("codex");
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    expect(throwWriteMgr.submitLoginCode("codex", "CODE", s1.flow.flowId)).toMatchObject({ ok: false, code: "LOGIN_CODE_FAILED" });
    await throwWriteMgr.cancelLogin("codex", s1.flow.flowId);
    expect(throwWriteChild.kill).toHaveBeenCalledWith("SIGTERM");

    // Default spawnAgentProcess + async probeAgy + killProcessTree using tiny real node CLI scripts
    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    const fakeBody = `if (process.argv.includes("--version")) {
  process.stdout.write("1.5.16\\n");
  process.exit(0);
}
process.stdout.write("Open https://accounts.google.com/o/oauth2/auth\\n");
setInterval(() => {}, 1000);
`;
    const fakeAgy = process.platform === "win32" ? join(binDir, "agy.cmd") : join(binDir, "agy");
    if (process.platform === "win32") {
      const jsPath = join(binDir, "agy.js");
      writeFileSync(jsPath, fakeBody);
      writeFileSync(fakeAgy, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`);
    } else {
      writeFileSync(fakeAgy, `#!${process.execPath}\n${fakeBody}`, { mode: 0o755 });
    }
    const realMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: (pool) => (pool === "agy" ? fakeAgy : undefined),
    });
    const started = await realMgr.startLogin("agy");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await vi.waitFor(() => {
      expect(realMgr.getLoginFlow("agy")?.verificationUrl).toBe("https://accounts.google.com/o/oauth2/auth");
    }, { timeout: 15_000 });
    expect(await realMgr.cancelLogin("agy", started.flow.flowId)).toEqual({ ok: true });

    // Exercise default resolvePoolSpawn (no resolveCommand override) for claude/codex/agy with isolated PATH
    const isolatedPath = process.platform === "win32"
      ? `${binDir};${join(process.env.SystemRoot ?? "C:\\Windows", "System32")}`
      : binDir;
    vi.stubEnv("PATH", isolatedPath);
    if (process.platform === "win32") vi.stubEnv("Path", isolatedPath);
    const defaultResolveMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      platform: process.platform === "win32" ? "win32" : "linux",
      spawn: () => fakeChild(),
      terminateProcess: vi.fn(),
    });
    expect(await defaultResolveMgr.startLogin("claude")).toMatchObject({ ok: false, code: "LOGIN_START_FAILED" });
    expect(await defaultResolveMgr.startLogin("codex")).toMatchObject({ ok: false, code: "LOGIN_START_FAILED" });
    const agyRes = await defaultResolveMgr.startLogin("agy");
    expect(agyRes.ok).toBe(true);
    await defaultResolveMgr.cancelAll();
  }, 25_000);
});

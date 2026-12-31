import { EventEmitter } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MachineAccountLoginFlowSchema } from "@alook/shared";
import { validateOpenCodeAuthJson, writePrivateAtomic } from "./account-credentials.js";
import { AccountLoginManager, type LoginChildProcess } from "./account-login.js";
import { AccountStore, MAX_ACCOUNTS, type AccountPool } from "./account-store.js";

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

    expect(capturedArgs).toEqual(["auth", "login", "--claudeai"]);
    expect(capturedEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(capturedEnv.BROWSER).toMatch(/\/true$/);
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
    expect(capturedArgs).toEqual(["login", "-c", "cli_auth_credentials_store=file", "--device-auth"]);
    // config.toml with cli_auth_credentials_store="file" is mirrored BEFORE login runs
    expect(readFileSync(join(stagingDir, "config.toml"), "utf8")).toContain('cli_auth_credentials_store = "file"');

    // Date-like tokens (2026-1222) and "Enter this one-time code" prompt do NOT force awaiting_code on Codex device-auth
    child.emitStdout("Date 2026-1222: Visit https://auth.openai.com/codex/device\n2. Enter this one-time code\n   WXYZ-7890\n");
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
    expect(agyEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
    const stagingDir = agyEnv.GEMINI_HOME!;
    expect(agyArgs).toEqual(["--gemini_dir", stagingDir, "--app_data_dir", "antigravity-cli", "login", "--no-browser"]);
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
    expect((await donePromise)).toMatchObject({ status: "failed", error: "LOGIN_START_FAILED" });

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
    const realLogs: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = [];
    const realMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      detectSystemProxy: async () => ({}),
      resolveCommand: (pool) => (pool === "agy" ? fakeAgy : undefined),
      onLog: (level, message, fields) => realLogs.push({ level, message, fields }),
    });
    try {
      const started = await realMgr.startLogin("agy");
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      await vi.waitFor(() => {
        const flow = realMgr.getLoginFlow("agy");
        expect(
          flow?.verificationUrl,
          `agy login flow diagnostics: ${JSON.stringify({ flow, logs: realLogs })}`,
        ).toBe("https://accounts.google.com/o/oauth2/auth");
      }, { timeout: 15_000 });
      expect(await realMgr.cancelLogin("agy", started.flow.flowId)).toEqual({ ok: true });
    } finally {
      await realMgr.cancelAll();
    }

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
    try {
      expect(await defaultResolveMgr.startLogin("claude")).toMatchObject({ ok: false, code: "LOGIN_START_FAILED" });
      expect(await defaultResolveMgr.startLogin("codex")).toMatchObject({ ok: false, code: "LOGIN_START_FAILED" });
      expect(await defaultResolveMgr.startLogin("devin")).toMatchObject({ ok: false, code: "LOGIN_START_FAILED" });
      expect(await defaultResolveMgr.startLogin("opencode")).toMatchObject({ ok: false, code: "LOGIN_START_FAILED" });
      const agyRes = await defaultResolveMgr.startLogin("agy");
      expect(agyRes.ok).toBe(true);
    } finally {
      await defaultResolveMgr.cancelAll();
    }
  }, 25_000);

  it("quotes Windows .cmd shims during probeAgyVersion and logs spawn error diagnostics", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const execSpy = vi.fn(async () => ({ stdout: "1.6.2\n", stderr: "" }));
    const shimPath = "C:\\Program Files\\Alook\\agy.cmd";
    const probeMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      platform: "win32",
      resolveCommand: (pool) => (pool === "agy" ? shimPath : undefined),
      execStatusCommand: execSpy,
    });
    expect(await probeMgr.probeAgyVersion()).toBe("1.6.2");
    expect(execSpy).toHaveBeenCalledTimes(1);
    const [calledCmd, calledArgs, calledOpts] = execSpy.mock.calls[0] as unknown as [
      string,
      string[],
      { shell: boolean },
    ];
    expect(calledCmd).toBe(`"${shimPath}"`);
    expect(calledArgs).toEqual(["--version"]);
    expect(calledOpts.shell).toBe(true);

    const logs: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = [];
    const updates: Array<{ status: string; error?: string }> = [];
    const child = fakeChild();
    const errMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: (pool) => (pool === "agy" ? "/usr/local/bin/agy" : undefined),
      probeAgyVersion: async () => "1.6.2",
      spawn: () => child,
      terminateProcess: vi.fn(),
      onUpdate: (_pool, flow) => updates.push({ status: flow.status, error: flow.error }),
      onLog: (level, message, fields) => logs.push({ level, message, fields }),
    });
    try {
      const res = await errMgr.startLogin("agy");
      expect(res.ok).toBe(true);
      const spawnErr = Object.assign(new Error("spawn agy.cmd ENOENT"), { code: "ENOENT" });
      child.emit("error", spawnErr);
      await vi.waitFor(() => {
        expect(updates.at(-1)).toMatchObject({ status: "failed", error: "LOGIN_START_FAILED" });
      });
      expect(logs).toContainEqual({
        level: "warn",
        message: "account login process error",
        fields: { pool: "agy", errorCode: "ENOENT", detail: "spawn agy.cmd ENOENT" },
      });
    } finally {
      await errMgr.cancelAll();
    }
  });

  it("runs Devin manual-token login, rejects parent/file symlinks, enforces 0600, and promotes staging dir", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const runDevinCase = async (
      platform: NodeJS.Platform,
      onStarted: (ctx: { child: ReturnType<typeof fakeChild>; args: string[]; env: NodeJS.ProcessEnv; flowId: string; accountId: string; mgr: AccountLoginManager }) => void,
    ) => {
      const child = fakeChild();
      let capturedArgs: string[] = [];
      let capturedEnv: NodeJS.ProcessEnv = {};
      const mgr = new AccountLoginManager({
        store,
        hostHomeDir: root,
        platform,
        resolveCommand: () => (platform === "win32" ? "C:\\devin\\devin.exe" : "/usr/local/bin/devin"),
        spawn: (_cmd, args, opts) => { capturedArgs = args; capturedEnv = opts.env; return child; },
        terminateProcess: vi.fn(),
      });
      const started = await mgr.startLogin("devin", { label: "Devin Work" });
      expect(started.ok).toBe(true);
      if (!started.ok) throw new Error("expected start");
      const done = mgr.awaitLogin("devin")!;
      onStarted({ child, args: capturedArgs, env: capturedEnv, flowId: started.flow.flowId, accountId: started.accountId, mgr });
      child.closeWith(0);
      return { flow: await done, accountId: started.accountId };
    };

    const ok = await runDevinCase("darwin", ({ child, args, env, flowId, mgr }) => {
      expect(args).toEqual(["auth", "login", "--force-manual-token-flow"]);
      expect(env.WINDSURF_API_KEY).toBeUndefined();
      expect(env.DEVIN_HOME).toBeUndefined();
      child.emitStdout("Open https://app.devin.ai/cli-login\nPaste your API key: ");
      expect(MachineAccountLoginFlowSchema.parse(mgr.getLoginFlow("devin"))).toMatchObject({
        status: "awaiting_code",
        verificationUrl: "https://app.devin.ai/cli-login",
      });
      expect(mgr.submitLoginCode("devin", "sk-devin-token", flowId)).toEqual({ ok: true });
      expect(child.writes).toEqual(["sk-devin-token\n"]);
      const credDir = join(env.XDG_DATA_HOME!, "devin");
      mkdirSync(credDir, { recursive: true });
      writeFileSync(join(credDir, "credentials.toml"), 'windsurf_api_key = "sk-devin-token"\n', { mode: 0o644 });
    });
    expect(ok.flow.status).toBe("completed");
    const promotedCred = join(store.accountHomeDir("devin", ok.accountId), "data", "devin", "credentials.toml");
    expect(existsSync(promotedCred)).toBe(true);
    if (process.platform !== "win32") expect(lstatSync(promotedCred).mode & 0o777).toBe(0o600);

    // Missing credentials.toml fails
    expect((await runDevinCase("darwin", () => {})).flow.status).toBe("failed");

    // Whitespace windsurf_api_key on Windows APPDATA fails
    expect((await runDevinCase("win32", ({ env }) => {
      expect(env.APPDATA).toBeTruthy();
      mkdirSync(join(env.APPDATA!, "devin"), { recursive: true });
      writeFileSync(join(env.APPDATA!, "devin", "credentials.toml"), 'windsurf_api_key = "   "\n');
    })).flow.status).toBe("failed");

    // Parent-dir symlink and file symlink are both rejected
    if (process.platform !== "win32") {
      const outside = join(root, "outside-devin");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "credentials.toml"), 'windsurf_api_key = "escaped"\n');

      expect((await runDevinCase("darwin", ({ env }) => {
        const devinDir = join(env.XDG_DATA_HOME!, "devin");
        rmSync(devinDir, { recursive: true, force: true });
        symlinkSync(outside, devinDir);
      })).flow.status).toBe("failed");

      expect((await runDevinCase("darwin", ({ env }) => {
        symlinkSync(join(outside, "credentials.toml"), join(env.XDG_DATA_HOME!, "devin", "credentials.toml"));
      })).flow.status).toBe("failed");
    }
  });

  it("runs non-hanging guided OpenCode API-key login, rejects malformed/reserved inputs, rolls back on cap/persist failure, and blocks symlinks", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const spawnSpy = vi.fn();
    const mgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: (p: AccountPool) => (p === "opencode" ? "/usr/local/bin/opencode" : undefined),
      spawn: spawnSpy,
      terminateProcess: vi.fn(),
    });

    // 1. Bare API key -> default provider "opencode", zero subprocesses spawned, 0600 auth.json
    const s1 = await mgr.startLogin("opencode", { label: "OC Bare" });
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(s1.flow).toMatchObject({ status: "awaiting_code", verificationUrl: "https://opencode.ai/auth" });

    // Reject empty, URLs, malformed/empty prefixes, reserved prototype keys, whitespace in keys, control chars, >512 chars
    for (const bad of [
      "   ",
      "anthropic:",
      ":sk-123",
      "https://opencode.ai/auth",
      "http://example.com/key",
      "../evil:sk-123",
      "bad provider:sk-123",
      "__proto__:sk-123",
      "constructor:sk-123",
      "prototype:sk-123",
      "toString:sk-123",
      "valueOf:sk-123",
      "sk-123 456",
      "anthropic:sk-123 456",
      "sk-ctrl\u0007key",
      "k".repeat(513),
    ]) {
      expect(mgr.submitLoginCode("opencode", bad, s1.flow.flowId)).toMatchObject({ ok: false, code: "LOGIN_CODE_INVALID" });
    }
    expect(mgr.isLoginActive("opencode")).toBe(true);

    const done1 = mgr.awaitLogin("opencode")!;
    expect(mgr.submitLoginCode("opencode", "sk-oc-bare-123", s1.flow.flowId)).toEqual({ ok: true });
    expect((await done1).status).toBe("completed");
    const auth1 = join(store.accountHomeDir("opencode", s1.accountId), "data", "opencode", "auth.json");
    expect(JSON.parse(readFileSync(auth1, "utf8"))).toEqual({ opencode: { type: "api", key: "sk-oc-bare-123" } });
    if (process.platform !== "win32") expect(lstatSync(auth1).mode & 0o777).toBe(0o600);

    // 2. Explicit <provider>:<apiKey> + cancel cleanup
    const s2 = await mgr.startLogin("opencode", { label: "OC Anthropic" });
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    expect(mgr.submitLoginCode("opencode", "Anthropic:sk-ant-999", s2.flow.flowId)).toEqual({ ok: true });
    const auth2 = join(store.accountHomeDir("opencode", s2.accountId), "data", "opencode", "auth.json");
    expect(JSON.parse(readFileSync(auth2, "utf8"))).toEqual({ anthropic: { type: "api", key: "sk-ant-999" } });

    const s3 = await mgr.startLogin("opencode");
    expect(s3.ok).toBe(true);
    if (!s3.ok) return;
    expect(await mgr.cancelLogin("opencode", s3.flow.flowId)).toEqual({ ok: true });
    expect(mgr.isLoginActive("opencode")).toBe(false);

    // 3. Account-cap (32 accounts): pre-check rejects cleanly, settles flow without wedging, orphans zero files
    const capRoot = makeTmp();
    const capStore = new AccountStore({ alookHome: join(capRoot, ".alook"), hostHomeDir: capRoot });
    for (let i = 1; i < MAX_ACCOUNTS; i += 1) {
      capStore.addOrUpdateAccount("opencode", { id: `oc_${i}`, label: `OC ${i}` });
    }
    const capMgr = new AccountLoginManager({
      store: capStore,
      hostHomeDir: capRoot,
      resolveCommand: () => "/usr/local/bin/opencode",
      spawn: spawnSpy,
      terminateProcess: vi.fn(),
    });
    const capStart = await capMgr.startLogin("opencode");
    expect(capStart.ok).toBe(true);
    if (!capStart.ok) return;
    const capDone = capMgr.awaitLogin("opencode")!;
    expect(capMgr.submitLoginCode("opencode", "sk-over-cap", capStart.flow.flowId)).toMatchObject({
      ok: false,
      code: "ACCOUNT_LIMIT_REACHED",
    });
    expect((await capDone).status).toBe("failed");
    expect(capMgr.isLoginActive("opencode")).toBe(false);
    expect(existsSync(capStore.accountDir("opencode", capStart.accountId))).toBe(false);

    // 4. Post-promote rollback when addOrUpdateAccount throws: cleans promoted dir and settles flow
    const rbRoot = makeTmp();
    const rbStore = new AccountStore({ alookHome: join(rbRoot, ".alook"), hostHomeDir: rbRoot });
    const rbMgr = new AccountLoginManager({
      store: rbStore,
      hostHomeDir: rbRoot,
      resolveCommand: () => "/usr/local/bin/opencode",
      spawn: spawnSpy,
      terminateProcess: vi.fn(),
    });
    const rbStart = await rbMgr.startLogin("opencode");
    expect(rbStart.ok).toBe(true);
    if (!rbStart.ok) return;
    const addSpy = vi.spyOn(rbStore, "addOrUpdateAccount").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    const rbDone = rbMgr.awaitLogin("opencode")!;
    expect(rbMgr.submitLoginCode("opencode", "sk-rollback", rbStart.flow.flowId)).toMatchObject({
      ok: false,
      code: "LOGIN_CODE_FAILED",
    });
    addSpy.mockRestore();
    expect((await rbDone).status).toBe("failed");
    expect(rbMgr.isLoginActive("opencode")).toBe(false);
    expect(existsSync(rbStore.accountDir("opencode", rbStart.accountId))).toBe(false);

    // 5. Rejects invalid auth.json and symlinks on parent dir or auth.json
    const badStage = join(root, "oc-bad");
    const badDir = join(badStage, "data", "opencode");
    mkdirSync(badDir, { recursive: true });
    expect(validateOpenCodeAuthJson(badStage, process.platform)).toBe(false);
    writeFileSync(join(badDir, "auth.json"), JSON.stringify({ openai: { type: "api", key: "   " } }));
    expect(validateOpenCodeAuthJson(badStage, process.platform)).toBe(false);
    writeFileSync(join(badDir, "auth.json"), JSON.stringify({ openai: { type: "oauth", access: "tok" } }));
    expect(validateOpenCodeAuthJson(badStage, process.platform)).toBe(true);
    writeFileSync(join(badDir, "auth.json"), JSON.stringify({ openai: { type: "wellknown", key: "k", token: "t" } }));
    expect(validateOpenCodeAuthJson(badStage, process.platform)).toBe(true);

    if (process.platform !== "win32") {
      const outside = join(root, "outside-oc");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "auth.json"), JSON.stringify({ opencode: { type: "api", key: "escaped" } }));

      const symFileStage = join(root, "oc-sym-file");
      mkdirSync(join(symFileStage, "data", "opencode"), { recursive: true });
      symlinkSync(join(outside, "auth.json"), join(symFileStage, "data", "opencode", "auth.json"));
      expect(validateOpenCodeAuthJson(symFileStage, process.platform)).toBe(false);
      expect(() => writePrivateAtomic(symFileStage, join(symFileStage, "data", "opencode", "auth.json"), "{}", process.platform)).toThrow("Unsafe staging path");

      const symParentStage = join(root, "oc-sym-parent");
      mkdirSync(join(symParentStage, "data"), { recursive: true });
      symlinkSync(outside, join(symParentStage, "data", "opencode"));
      expect(validateOpenCodeAuthJson(symParentStage, process.platform)).toBe(false);
      expect(() => writePrivateAtomic(symParentStage, join(symParentStage, "data", "opencode", "auth.json"), "{}", process.platform)).toThrow("Unsafe staging path");
    }
  });

  it("injects system proxy into login subprocesses, classifies network/invalid-code/missing-creds errors with redacted logs, parses extensionless agy token JSON & hex Claude keychain, and drains exit without close", async () => {
    const root = makeTmp();
    mkdirSync(join(root, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(join(root, ".gemini", "antigravity-cli", "installation_id"), "inst-123\n");
    writeFileSync(join(root, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({
      theme: "dark",
      gateway: { enabled: true },
      selectedAuthType: "oauth",
    }));

    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const logs: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = [];
    const detectSystemProxy = vi.fn(async () => ({
      HTTP_PROXY: "http://127.0.0.1:7897",
      HTTPS_PROXY: "http://127.0.0.1:7897",
      NO_PROXY: "127.0.0.1,localhost,::1",
    }));

    // 1. Network EOF on agy submit -> injects system proxy, classifies LOGIN_NETWORK_ERROR, latches double-submit, closes stdin, and redacts log
    const netChild = fakeChild();
    const endSpy = vi.fn();
    netChild.stdin!.end = endSpy;
    let netEnv: NodeJS.ProcessEnv = {};
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("HTTPS_PROXY", "");
    vi.stubEnv("ALL_PROXY", "");
    vi.stubEnv("AGY_ENABLE_SHARED_SERVER", "1");
    vi.stubEnv("ANTIGRAVITY_APP_DATA_DIR", "/host/agy");
    const netMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      platform: "darwin",
      resolveCommand: () => "/usr/local/bin/agy",
      probeAgyVersion: async () => "1.6.1",
      detectSystemProxy,
      spawn: (_cmd, _args, opts) => {
        netEnv = opts.env;
        return netChild;
      },
      terminateProcess: vi.fn(),
      onLog: (level, message, fields) => logs.push({ level, message, fields }),
    });
    const netStart = await netMgr.startLogin("agy");
    expect(netStart.ok).toBe(true);
    if (!netStart.ok) return;
    expect(detectSystemProxy).toHaveBeenCalledTimes(1);
    expect(netEnv.HTTPS_PROXY).toBe("http://127.0.0.1:7897");
    expect(netEnv.AGY_ENABLE_SHARED_SERVER).toBeUndefined();
    expect(netEnv.ANTIGRAVITY_APP_DATA_DIR).toBeUndefined();
    const seededCliSettings = JSON.parse(readFileSync(join(netEnv.GEMINI_HOME!, "antigravity-cli", "settings.json"), "utf8"));
    expect(seededCliSettings).toEqual({ theme: "dark" });
    expect(readFileSync(join(netEnv.GEMINI_HOME!, "antigravity-cli", "installation_id"), "utf8")).toBe("inst-123\n");

    expect(netMgr.submitLoginCode("agy", "4/0AfrCode", netStart.flow.flowId)).toEqual({ ok: true });
    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(netMgr.submitLoginCode("agy", "4/0AfrCode2", netStart.flow.flowId)).toMatchObject({ ok: false, code: "LOGIN_IN_PROGRESS" });

    netChild.emitStderr('Post "https://oauth2.googleapis.com/token?secret=abc": EOF for user@example.com\n');
    const netDone = netMgr.awaitLogin("agy")!;
    netChild.closeWith(1);
    expect(await netDone).toMatchObject({ status: "failed", error: "LOGIN_NETWORK_ERROR" });
    expect(logs.at(-1)?.fields).toMatchObject({ pool: "agy", exitCode: 1, errorCode: "LOGIN_NETWORK_ERROR" });
    expect(String(logs.at(-1)?.fields?.detail ?? "")).not.toContain("oauth2.googleapis.com");
    expect(String(logs.at(-1)?.fields?.detail ?? "")).not.toContain("user@example.com");

    // 2. Invalid auth code classifies LOGIN_CODE_INVALID
    const badCodeChild = fakeChild();
    const badCodeMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/agy",
      probeAgyVersion: async () => "1.6.1",
      spawn: () => badCodeChild,
      terminateProcess: vi.fn(),
    });
    const badCodeStart = await badCodeMgr.startLogin("agy");
    expect(badCodeStart.ok).toBe(true);
    badCodeChild.emitStderr('Error: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."\n');
    const badCodeDone = badCodeMgr.awaitLogin("agy")!;
    badCodeChild.closeWith(1);
    expect(await badCodeDone).toMatchObject({ status: "failed", error: "LOGIN_CODE_INVALID" });

    // 3. Extensionless antigravity-oauth-token-unified + unified-session parses JSON & extracts email, and exit without close drains cleanly
    const agyOkChild = fakeChild();
    let agyStaging = "";
    const agyOkMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/agy",
      probeAgyVersion: async () => "1.6.1",
      spawn: (_cmd, _args, opts) => {
        agyStaging = opts.env.GEMINI_HOME!;
        return agyOkChild;
      },
      terminateProcess: vi.fn(),
    });
    const agyOkStart = await agyOkMgr.startLogin("agy");
    expect(agyOkStart.ok).toBe(true);
    if (!agyOkStart.ok) return;
    mkdirSync(join(agyStaging, "antigravity-cli"), { recursive: true });
    writeFileSync(join(agyStaging, "antigravity-cli", "antigravity-oauth-token-unified-session"), "");
    writeFileSync(
      join(agyStaging, "antigravity-cli", "antigravity-oauth-token-unified"),
      JSON.stringify({ token: { access_token: "ya29.real", id_token: makeFakeJwt({ email: "unified@example.test" }) } }),
    );
    const agyOkDone = agyOkMgr.awaitLogin("agy")!;
    vi.useFakeTimers();
    try {
      agyOkChild.emit("exit", 0, null);
      await vi.advanceTimersByTimeAsync(1_050);
    } finally {
      vi.useRealTimers();
    }
    expect(await agyOkDone).toMatchObject({ status: "completed" });
    expect(store.list("agy").accounts.find((a) => a.id === agyOkStart.accountId)?.email).toBe("unified@example.test");

    // 4. Claude hex-encoded macOS Keychain secret + .claude.json email + Bedrock env strip
    const claudeChild = fakeChild();
    let claudeHome = "";
    let claudeEnv: NodeJS.ProcessEnv = {};
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    vi.stubEnv("CLAUDE_SECURESTORAGE_CONFIG_DIR", "/host/keychain");
    const hexKeychainPayload = Buffer.from(
      JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-hex", orgName: "Café\nTeam" } }),
      "utf8",
    ).toString("hex");
    const claudeMgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      platform: "darwin",
      resolveCommand: () => "/usr/local/bin/claude",
      readClaudeKeychain: () => hexKeychainPayload,
      spawn: (_cmd, _args, opts) => {
        claudeEnv = opts.env;
        claudeHome = opts.env.CLAUDE_CONFIG_DIR!;
        return claudeChild;
      },
      terminateProcess: vi.fn(),
    });
    const claudeStart = await claudeMgr.startLogin("claude");
    expect(claudeStart.ok).toBe(true);
    if (!claudeStart.ok) return;
    expect(claudeEnv.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(claudeEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined();
    writeFileSync(join(claudeHome, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "claude-hex@example.test" } }));
    const claudeDone = claudeMgr.awaitLogin("claude")!;
    claudeChild.closeWith(0);
    expect(await claudeDone).toMatchObject({ status: "completed" });
    expect(store.list("claude").accounts.find((a) => a.id === claudeStart.accountId)?.email).toBe("claude-hex@example.test");
  });
});

import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readEnvCaseInsensitive } from "@alook/agent-driver/host";
import {
  classifyLoginExitError,
  parseAgySignedInEmail,
  readAgyTokenSlots,
  readClaudeEmail,
  readCodexAuthFile,
  resolveHomeSubdir,
  sanitizeAccountEmail,
  sanitizeLoginDiagnostic,
  validateAgyCreds,
} from "./account-credentials.js";
import { AccountLoginManager, type LoginChildProcess } from "./account-login.js";
import { AccountStore } from "./account-store.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "account-creds-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeChild(): LoginChildProcess {
  const proc = new EventEmitter() as LoginChildProcess;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { destroyed: false, writable: true, writableEnded: false, write: () => true, end: vi.fn() };
  proc.kill = vi.fn(() => true);
  return proc;
}

describe("validateAgyCreds hardening", () => {
  it("rejects corrupt antigravity-oauth-token*, non-empty *-session markers, and empty JSON token objects", () => {
    const cases: Array<{ name: string; setup: (dir: string) => void }> = [
      {
        name: "corrupt extensionless antigravity-oauth-token-unified",
        setup: (dir) => {
          mkdirSync(join(dir, "antigravity-cli"), { recursive: true });
          writeFileSync(join(dir, "antigravity-cli", "antigravity-oauth-token-unified"), "{truncated");
        },
      },
      {
        name: "corrupt extensionless antigravity-oauth-token",
        setup: (dir) => {
          mkdirSync(join(dir, "antigravity-cli"), { recursive: true });
          writeFileSync(join(dir, "antigravity-cli", "antigravity-oauth-token"), "not-json-at-all");
        },
      },
      {
        name: "non-empty unified-session marker without token file",
        setup: (dir) => {
          mkdirSync(join(dir, "antigravity-cli"), { recursive: true });
          writeFileSync(join(dir, "antigravity-cli", "antigravity-oauth-token-unified-session"), "1\n");
        },
      },
      {
        name: "empty nested token object { token: {} }",
        setup: (dir) => {
          mkdirSync(join(dir, "antigravity-cli"), { recursive: true });
          writeFileSync(join(dir, "antigravity-cli", "antigravity-oauth-token-unified"), JSON.stringify({ token: {} }));
        },
      },
      {
        name: "blank access_token string",
        setup: (dir) => {
          writeFileSync(join(dir, "oauth_creds.json"), JSON.stringify({ access_token: "   " }));
        },
      },
    ];
    for (const c of cases) {
      const dir = makeTmp();
      c.setup(dir);
      expect(validateAgyCreds(dir), c.name).toMatchObject({ ok: false });
    }
  });
});

describe("sanitizeLoginDiagnostic & classifyLoginExitError", () => {
  it("redacts non-HTTP proxy URIs, Bearer tokens, JWTs, query/kv secrets, and emails while preserving error classification", () => {
    const raw = [
      "\u001b[31mPost \"socks5h://alice:s3cr3t@proxy.corp:1080/x\":",
      "proxyconnect tcp dial tcp: EOF",
      "Authorization: Bearer ya29.a0AfH6SM_secret.part2",
      "jwt=eyJhbGciOiJIUzI1NiJ9.eyJlbWFpbCI6ImFAYi5jIn0.sig1234567890",
      "code=4/0AbcDef token=short123 secret=mysec",
      "bob:hunter2@internal.corp alice@example.com\u001b[0m",
    ].join(" ");
    const cleaned = sanitizeLoginDiagnostic(raw);
    for (const leaked of ["alice", "s3cr3t", "proxy.corp", "ya29.a0AfH6SM", "eyJhbGciOiJIUzI1NiJ9", "4/0AbcDef", "short123", "mysec", "hunter2", "example.com"]) {
      expect(cleaned).not.toContain(leaked);
    }
    expect(classifyLoginExitError(raw, true)).toBe("LOGIN_NETWORK_ERROR");
    expect(classifyLoginExitError("oauth2: invalid_grant", true)).toBe("LOGIN_CODE_INVALID");
    expect(classifyLoginExitError("unexpected failure", true)).toBe("LOGIN_CODE_FAILED");
    expect(classifyLoginExitError("unexpected failure", false)).toBe("LOGIN_START_FAILED");
  });
});

describe("AccountLoginManager R2 concurrency & env hardening", () => {
  it("guards against duplicate handleClose when exitDrainTimer fires during pending async probe and late close arrives", async () => {
    vi.useFakeTimers();
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const child = fakeChild();
    let resolveEmail!: (email: string | undefined) => void;
    let emailCalls = 0;
    let stagingDir = "";
    const onCompleted = vi.fn();

    const mgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/agy",
      probeAgyVersion: async () => "1.6.1",
      readAgyLoginEmail: (dir, _env) => {
        emailCalls += 1;
        expect(dir).toBe(stagingDir);
        return new Promise<string | undefined>((r) => { resolveEmail = r; });
      },
      spawn: (_cmd, _args, opts) => {
        stagingDir = opts.env.GEMINI_HOME!;
        return child;
      },
      terminateProcess: vi.fn(),
      onCompleted,
    });

    const started = await mgr.startLogin("agy");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    mkdirSync(join(stagingDir, "antigravity-cli"), { recursive: true });
    writeFileSync(join(stagingDir, "antigravity-cli", "antigravity-oauth-token-unified"), JSON.stringify({ token: { access_token: "ya29.ok" } }));

    const done = mgr.awaitLogin("agy")!;
    child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(1_050);
    expect(emailCalls).toBe(1);

    // Late close arrives while readAgyLoginEmail is still pending — must NOT launch a second handleClose
    child.emit("close", 0, null);
    resolveEmail("race@example.test");
    expect(await done).toMatchObject({ status: "completed" });
    expect(emailCalls).toBe(1);
    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(store.list("agy").accounts.find((a) => a.id === started.accountId)?.email).toBe("race@example.test");
  });

  it("does not persist a ghost account if cancelLogin settles while handleClose awaits async validation/email probe", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const child = fakeChild();
    let resolveKeychain!: (val: string | null) => void;
    const onCompleted = vi.fn();

    const mgr = new AccountLoginManager({
      store,
      hostHomeDir: root,
      platform: "darwin",
      resolveCommand: () => "/usr/local/bin/claude",
      readClaudeKeychain: () => new Promise<string | null>((r) => { resolveKeychain = r; }),
      spawn: () => child,
      terminateProcess: vi.fn(),
      onCompleted,
    });

    const started = await mgr.startLogin("claude");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const done = mgr.awaitLogin("claude")!;
    child.emit("close", 0, null);

    // Cancel while validateClaudeAuth is awaiting Keychain read
    expect(await mgr.cancelLogin("claude", started.flow.flowId)).toEqual({ ok: true });
    resolveKeychain(JSON.stringify({ claudeAiOauth: { accessToken: "late-token" } }));
    expect(await done).toMatchObject({ status: "cancelled" });
    expect(onCompleted).not.toHaveBeenCalled();
    expect(store.getState("claude").accounts).toHaveLength(0);
    expect(existsSync(store.accountDir("claude", started.accountId))).toBe(false);
  });

  it("strips agy gateway/dir/GCLOUD vars, mirrors SOCKS only for agy, and strips lowercase browser on claude POSIX while skipping win32", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const detectSocks = async () => ({ ALL_PROXY: "socks5h://127.0.0.1:1080", NO_PROXY: "127.0.0.1,localhost,::1" });
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("HTTPS_PROXY", "");
    vi.stubEnv("ALL_PROXY", "");
    vi.stubEnv("AGY_ACP_ENABLE_GATEWAY_AUTH", "1");
    vi.stubEnv("AGY_LLM_GATEWAY_URL", "https://gw.internal");
    vi.stubEnv("AGY_APP_DATA_DIR", "/host/app");
    vi.stubEnv("AGY_GEMINI_DIR", "/host/gemini");
    vi.stubEnv("GOOGLE_CLOUD_EXTRA", "proj");
    vi.stubEnv("GCLOUD_CONFIG", "/host/gcloud");
    vi.stubEnv("browser", "/usr/bin/open");

    let agyEnv: NodeJS.ProcessEnv = {};
    const agyMgr = new AccountLoginManager({
      store, hostHomeDir: root, platform: "darwin", detectSystemProxy: detectSocks,
      resolveCommand: () => "/usr/local/bin/agy", probeAgyVersion: async () => "1.6.1",
      spawn: (_c, _a, o) => { agyEnv = o.env; return fakeChild(); }, terminateProcess: vi.fn(),
    });
    expect((await agyMgr.startLogin("agy")).ok).toBe(true);
    expect(agyEnv.HTTPS_PROXY).toBe("socks5h://127.0.0.1:1080");
    for (const k of ["AGY_ACP_ENABLE_GATEWAY_AUTH", "AGY_LLM_GATEWAY_URL", "AGY_APP_DATA_DIR", "AGY_GEMINI_DIR", "GOOGLE_CLOUD_EXTRA", "GCLOUD_CONFIG"]) {
      expect(agyEnv[k]).toBeUndefined();
    }
    await agyMgr.cancelAll();

    let claudePosixEnv: NodeJS.ProcessEnv = {};
    const claudePosixMgr = new AccountLoginManager({
      store, hostHomeDir: root, platform: "darwin", detectSystemProxy: detectSocks,
      resolveCommand: () => "/usr/local/bin/claude",
      spawn: (_c, _a, o) => { claudePosixEnv = o.env; return fakeChild(); }, terminateProcess: vi.fn(),
    });
    expect((await claudePosixMgr.startLogin("claude")).ok).toBe(true);
    expect(claudePosixEnv.ALL_PROXY).toBe("socks5h://127.0.0.1:1080");
    expect(claudePosixEnv.HTTPS_PROXY || undefined).toBeUndefined();
    expect(claudePosixEnv.browser).toBeUndefined();
    expect(claudePosixEnv.BROWSER).toMatch(/\/true$/);
    await claudePosixMgr.cancelAll();

    let claudeWinEnv: NodeJS.ProcessEnv = {};
    const claudeWinMgr = new AccountLoginManager({
      store, hostHomeDir: root, platform: "win32", detectSystemProxy: detectSocks,
      resolveCommand: () => "C:\\claude\\claude.exe",
      spawn: (_c, _a, o) => { claudeWinEnv = o.env; return fakeChild(); }, terminateProcess: vi.fn(),
    });
    expect((await claudeWinMgr.startLogin("claude")).ok).toBe(true);
    expect(claudeWinEnv.BROWSER).toBeUndefined();
    await claudeWinMgr.cancelAll();
  });
});

describe("default account email credential readers", () => {
  it("reads Claude, Codex, and AGY credential files safely and rejects invalid emails", async () => {
    const dir = makeTmp();
    writeFileSync(
      join(dir, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: " claude@example.com " } }),
    );
    expect(readClaudeEmail(dir)).toBe("claude@example.com");

    const jwtPayload = Buffer.from(JSON.stringify({ email: "jwt@codex.test" }), "utf8").toString("base64url");
    writeFileSync(
      join(dir, "auth.json"),
      JSON.stringify({ tokens: { access_token: "tok", id_token: `hdr.${jwtPayload}.sig` } }),
    );
    expect(readCodexAuthFile(dir)).toEqual({ kind: "oauth", email: "jwt@codex.test" });

    writeFileSync(join(dir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-key" }));
    expect(readCodexAuthFile(dir)).toEqual({ kind: "api_key" });

    mkdirSync(join(dir, "antigravity-cli"), { recursive: true });
    writeFileSync(
      join(dir, "antigravity-cli", "antigravity-oauth-token-unified"),
      JSON.stringify({ access_token: "ya29.ok", email: "agy@example.com" }),
    );
    expect(readAgyTokenSlots(dir)).toEqual({ found: true, email: "agy@example.com" });

    // P1-1 + P2-2: unsanitized / half-empty @ strings like "@default" do not shadow valid JWT email
    const agyJwtPayload = Buffer.from(JSON.stringify({ email: "jwt@agy.test" }), "utf8").toString("base64url");
    writeFileSync(
      join(dir, "antigravity-cli", "antigravity-oauth-token-unified"),
      JSON.stringify({
        access_token: "ya29.ok",
        id_token_email: "bad space@agy.test",
        active: "@default",
        id_token: `hdr.${agyJwtPayload}.sig`,
      }),
    );
    expect(readAgyTokenSlots(dir)).toEqual({ found: true, email: "jwt@agy.test" });

    // P1-1: custom appDataDir and traversal guard
    mkdirSync(join(dir, "sessions", "custom"), { recursive: true });
    writeFileSync(
      join(dir, "sessions", "custom", "antigravity-oauth-token-unified"),
      JSON.stringify({ access_token: "ya29.custom", email: "custom-slot@agy.test" }),
    );
    expect(readAgyTokenSlots(dir, "sessions/custom")).toEqual({ found: true, email: "custom-slot@agy.test" });
    const outsideDir = makeTmp();
    writeFileSync(
      join(outsideDir, "antigravity-oauth-token-unified"),
      JSON.stringify({ access_token: "ya29.escape", email: "escape@agy.test" }),
    );
    expect(readAgyTokenSlots(dir, `../${outsideDir.split(/[/\\]/).pop()}`)).toEqual({ found: false });

    // P1-3: regular file blocking parent dir (ENOTDIR) returns safely without throwing
    const blockedDir = makeTmp();
    writeFileSync(join(blockedDir, "antigravity-cli"), "not-a-directory");
    expect(readAgyTokenSlots(blockedDir)).toEqual({ found: false });
    expect(readClaudeEmail(join(blockedDir, "antigravity-cli"))).toBeUndefined();

    expect(parseAgySignedInEmail("Signed in as agy-cli@example.com (active)\n")).toBe("agy-cli@example.com");
    expect(parseAgySignedInEmail("Signed in as \u001b[32malice@example.com\u001b[0m (active)\n"))
      .toBe("alice@example.com");
    expect(parseAgySignedInEmail("Not signed in")).toBeUndefined();
    const badEmails = [
      "not-an-email", "has space@example.com", "bad\n@example.com", "@default", "@example.com", "user@", "@",
    ];
    for (const bad of badEmails) {
      expect(sanitizeAccountEmail(bad)).toBeUndefined();
    }
    expect(sanitizeAccountEmail(`${"a".repeat(315)}@ex.co`)).toBeUndefined();
    expect(readEnvCaseInsensitive({ gemini_home: " ~/g " }, "GEMINI_HOME")).toBe("~/g");
    expect(resolveHomeSubdir("~/g", dir)).toBe(join(dir, "g"));
    expect(resolveHomeSubdir(undefined, dir, ".gemini")).toBe(join(dir, ".gemini"));

    const store = new AccountStore({ alookHome: join(dir, ".alook"), hostHomeDir: dir });
    const mgr = new AccountLoginManager({ store, hostHomeDir: dir });
    await expect(mgr.readDefaultAgyLoginEmail({})).resolves.toBeUndefined();

    const missingBinMgr = new AccountLoginManager({
      store,
      hostHomeDir: dir,
      resolveCommand: () => join(dir, "missing-agy-bin"),
    });
    await expect(missingBinMgr.readDefaultAgyLoginEmail({ GEMINI_HOME: "~/g" })).resolves.toBeUndefined();

    if (process.platform !== "win32") {
      const fakeAgy = join(dir, "fake-agy.sh");
      writeFileSync(fakeAgy, "#!/bin/sh\necho 'Signed in as cli@agy.test (active)'\n");
      chmodSync(fakeAgy, 0o755);
      const okBinMgr = new AccountLoginManager({
        store,
        hostHomeDir: dir,
        resolveCommand: () => fakeAgy,
      });
      await expect(okBinMgr.readDefaultAgyLoginEmail({ GEMINI_HOME: "~/g" })).resolves.toBe("cli@agy.test");
      await expect(okBinMgr.readDefaultAgyLoginEmail({ AGY_GEMINI_DIR: "~/g" })).resolves.toBe("cli@agy.test");
      await expect(okBinMgr.readDefaultAgyLoginEmail({ GEMINI_DIR: "~/g" })).resolves.toBe("cli@agy.test");
    }

    const customMgr = new AccountLoginManager({
      store,
      hostHomeDir: dir,
      readDefaultAgyLoginEmail: async () => "hook@agy.test",
    });
    await expect(customMgr.readDefaultAgyLoginEmail({})).resolves.toBe("hook@agy.test");

    // P1-1: AGY_APP_DATA_DIR alone and combined with GEMINI_HOME match agy/quota.ts flags
    const statusCalls: Array<{ cmd: string; args: string[]; shell: boolean }> = [];
    const statusSpy = vi.fn(async (cmd: string, args: string[], opts: { shell: boolean }) => {
      statusCalls.push({ cmd, args, shell: opts.shell });
      return { stdout: "Signed in as slotted@agy.test (active)\n", stderr: "" };
    });
    const slottedMgr = new AccountLoginManager({
      store,
      hostHomeDir: dir,
      platform: "darwin",
      resolveCommand: () => "/usr/local/bin/agy",
      execStatusCommand: statusSpy,
    });
    await expect(slottedMgr.readDefaultAgyLoginEmail({ AGY_APP_DATA_DIR: "sessions/custom" }))
      .resolves.toBe("slotted@agy.test");
    expect(statusCalls.at(-1)).toEqual({
      cmd: "/usr/local/bin/agy",
      args: ["--gemini_dir", join(dir, ".gemini"), "--app_data_dir", "sessions/custom", "login", "--status"],
      shell: false,
    });
    await expect(slottedMgr.readDefaultAgyLoginEmail({ GEMINI_HOME: "~/g", AGY_APP_DATA_DIR: "sessions/custom" }))
      .resolves.toBe("slotted@agy.test");
    expect(statusCalls.at(-1)).toEqual({
      cmd: "/usr/local/bin/agy",
      args: ["--gemini_dir", join(dir, "g"), "--app_data_dir", "sessions/custom", "login", "--status"],
      shell: false,
    });

    // P1-2: Windows .cmd shim metacharacter fail-closed & spaced command/arg quoting
    const winExecSpy = vi.fn(async (cmd: string, args: string[], opts: { shell: boolean }) => ({
      stdout: `Signed in as win@agy.test (${cmd} ${args.join(" ")} shell=${String(opts.shell)})\n`,
      stderr: "",
    }));
    const winMgr = new AccountLoginManager({
      store,
      hostHomeDir: dir,
      platform: "win32",
      resolveCommand: () => "C:\\Program Files\\Antigravity\\agy.cmd",
      execStatusCommand: winExecSpy,
    });
    await expect(winMgr.readDefaultAgyLoginEmail({ GEMINI_HOME: "~/bad&calc.exe" })).resolves.toBeUndefined();
    for (const badVal of [
      "slot|whoami",
      'bad"quote',
      '{"fastMode":true}',
      "%COMSPEC%",
      "!PATH!",
      "a^b",
      "a<b",
      "a>b",
      "line1\r\nline2",
    ]) {
      await expect(winMgr.readDefaultAgyLoginEmail({ AGY_APP_DATA_DIR: badVal })).resolves.toBeUndefined();
    }
    expect(winExecSpy).not.toHaveBeenCalled();

    const unsafeCmdWinMgr = new AccountLoginManager({
      store,
      hostHomeDir: dir,
      platform: "win32",
      resolveCommand: () => "C:\\tools\\agy&calc.cmd",
      execStatusCommand: winExecSpy,
    });
    await expect(unsafeCmdWinMgr.readDefaultAgyLoginEmail({ AGY_APP_DATA_DIR: "safe" })).resolves.toBeUndefined();
    expect(winExecSpy).not.toHaveBeenCalled();

    await expect(winMgr.readDefaultAgyLoginEmail({
      GEMINI_HOME: "~/My Gemini",
      AGY_APP_DATA_DIR: "C:\\Users\\alice\\My Dir\\",
    })).resolves.toBe("win@agy.test");
    expect(winExecSpy).toHaveBeenCalledTimes(1);
    expect(winExecSpy.mock.calls[0]?.[0]).toBe('"C:\\Program Files\\Antigravity\\agy.cmd"');
    expect(winExecSpy.mock.calls[0]?.[1]).toEqual([
      "--gemini_dir",
      `"${join(dir, "My Gemini")}"`,
      "--app_data_dir",
      '"C:\\Users\\alice\\My Dir\\\\"',
      "login",
      "--status",
    ]);
    expect(winExecSpy.mock.calls[0]?.[2]).toMatchObject({ shell: true });

    // Delimiters ( ) ; , = without spaces are quoted on both command and args
    const delimCmdWinMgr = new AccountLoginManager({
      store,
      hostHomeDir: dir,
      platform: "win32",
      resolveCommand: () => "C:\\Tools(x86)\\a;b,c=d\\agy.cmd",
      execStatusCommand: winExecSpy,
    });
    await expect(delimCmdWinMgr.readDefaultAgyLoginEmail({
      GEMINI_HOME: "~/dir(1);x,y=z",
      AGY_APP_DATA_DIR: "slot(2);a,b=c",
    })).resolves.toBe("win@agy.test");
    expect(winExecSpy).toHaveBeenCalledTimes(2);
    expect(winExecSpy.mock.calls[1]?.[0]).toBe('"C:\\Tools(x86)\\a;b,c=d\\agy.cmd"');
    expect(winExecSpy.mock.calls[1]?.[1]).toEqual([
      "--gemini_dir",
      `"${join(dir, "dir(1);x,y=z")}"`,
      "--app_data_dir",
      '"slot(2);a,b=c"',
      "login",
      "--status",
    ]);
  });
});

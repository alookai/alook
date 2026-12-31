import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { EventEmitter } from "node:events";
import {
  agyAppDataDir, agyConfiguredGeminiDir, agySpawnSpec, assertSafeWindowsShellArgs,
  isAgyVersionAtLeast, killProcessTree, quoteWindowsShimCommand, readEnvCaseInsensitive,
  resolveClaudeCommand, resolveCliBinary, resolveCodexCommand,
  resolveSpawnSpec, scrubbedProbeEnv, spawnAgentProcess,
} from "@alook/agent-driver/host";
import type { MachineAccountLoginFlow, MachineAccountsErrorCode } from "@alook/shared";
import { readPathEnv, sanitizeChildEnv } from "@alook/shared/child-env";
import {
  classifyLoginExitError, parseAgySignedInEmail, parseOpenCodeCredentialInput,
  resolveHomeSubdir, sanitizeLoginDiagnostic, validateAgyCreds, validateClaudeAuth, validateCodexAuth,
  validateDevinAuth, validateOpenCodeAuthJson, writePrivateAtomic,
} from "./account-credentials.js";
import {
  applyAccountEnvToBase, buildPoolIsolationEnv, linkClaudeUserExtras,
  MIN_AGY_ACCOUNT_VERSION, mirrorCodexConfigToml, seedAgyNonSecretConfig,
} from "./account-env.js";
import { AccountStoreError, DEFAULT_ACCOUNT_ID, MAX_ACCOUNTS, type AccountPool, type AccountStore } from "./account-store.js";
import { injectSystemProxyEnv } from "../daemon/system-proxy.js";
import { emitOpError, sanitizeAnalyticsSlug, type DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import { scrubStrictChildEnv } from "../util/security.js";

const execFileAsync = promisify(execFile);
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const URL_RE = /https?:\/\/[^\s"'<>]+/i;
const SENSITIVE_URL_PARAM_RE = /(?:^|[?&#])(?:code|access_token|id_token|refresh_token|token)=/i;
const LOCALHOST_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const DEVICE_CODE_RE = /(?<![A-Za-z0-9-])(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{4}-[A-Z0-9]{4,5}(?![A-Za-z0-9-])/;
const NEEDS_CODE_RE = /(?:paste|enter|input|submit).{0,40}(?:code|token|api[ _-]?key|url|callback)|authorization code/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const OPENCODE_AUTH_URL = "https://opencode.ai/auth";
const MAX_STDERR_TAIL_CHARS = 2_048;

export interface LoginChildProcess extends EventEmitter {
  pid?: number;
  stdin: {
    write: (chunk: string) => unknown; end?: (chunk?: string) => unknown;
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    destroyed?: boolean; writable?: boolean; writableEnded?: boolean;
  } | null;
  stdout: EventEmitter | null;
  stderr: EventEmitter | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
}

type LoginSpawnFn = (command: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv; shell?: boolean }) => LoginChildProcess;
type StatusCommandFn = (
  command: string,
  args: string[],
  options: { encoding: "utf8"; timeout: number; shell: boolean; windowsHide: boolean; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;
type LoginErr = { ok: false; code: MachineAccountsErrorCode; error: string };

interface ActiveLogin {
  pool: AccountPool;
  accountId: string;
  isReauth: boolean;
  flow: MachineAccountLoginFlow;
  child: LoginChildProcess | null;
  env?: NodeJS.ProcessEnv;
  stagingDir?: string;
  accountDir?: string;
  homeDir?: string;
  label?: string;
  codeSubmitted: boolean;
  stderrTail: string;
  timer: ReturnType<typeof setTimeout>;
  exitDrainTimer?: ReturnType<typeof setTimeout>;
  closeStarted?: boolean;
  done: Promise<MachineAccountLoginFlow>;
  resolveDone: (flow: MachineAccountLoginFlow) => void;
  settled: boolean;
}

function sanitizeOAuthUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw.replace(/[),.;\]}]+$/, "").slice(0, 2048));
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || LOCALHOST_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;
    if (SENSITIVE_URL_PARAM_RE.test(parsed.search) || SENSITIVE_URL_PARAM_RE.test(parsed.hash)) return undefined;
    return parsed.toString();
  } catch { return undefined; }
}

export class AccountLoginManager {
  private readonly hostHomeDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly timeoutMs: number;
  private readonly spawn: LoginSpawnFn;
  private readonly terminate: (child: LoginChildProcess) => Promise<void>;
  private readonly probeAgy: () => Promise<string | null>;
  private readonly readAgyLoginEmail: (stagingDir: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>;
  private readonly readClaudeKeychain: (service: string) => Promise<string | null> | string | null;
  private readonly activeLogins = new Map<AccountPool, ActiveLogin>();
  private readonly startingPools = new Set<AccountPool>();

  constructor(private readonly opts: {
    store: AccountStore;
    spawn?: LoginSpawnFn;
    terminateProcess?: (child: LoginChildProcess) => Promise<void> | void;
    probeAgyVersion?: () => Promise<string | null> | string | null;
    readAgyLoginEmail?: (stagingDir: string, env: NodeJS.ProcessEnv) => Promise<string | undefined> | string | undefined;
    readDefaultAgyLoginEmail?: (env: NodeJS.ProcessEnv) => Promise<string | undefined> | string | undefined;
    execStatusCommand?: StatusCommandFn;
    readClaudeKeychain?: (serviceName: string) => Promise<string | null> | string | null;
    detectSystemProxy?: () => Promise<Record<string, string>>;
    resolveCommand?: (pool: AccountPool) => string | undefined;
    hostHomeDir?: string;
    platform?: NodeJS.Platform;
    timeoutMs?: number;
    onUpdate?: (pool: AccountPool, flow: MachineAccountLoginFlow) => void;
    onCompleted?: (pool: AccountPool, accountId: string) => void;
    onAgyVersionObserved?: (version: string | null) => void;
    onOpTelemetry?: (event: DaemonOpEvent) => void;
    onLog?: (level: "warn" | "info", message: string, fields?: Record<string, unknown>) => void;
  }) {
    this.hostHomeDir = opts.hostHomeDir ?? opts.store.hostHomeDir;
    this.platform = opts.platform ?? process.platform;
    this.timeoutMs = opts.timeoutMs ?? 5 * 60_000;
    this.spawn = opts.spawn ?? ((cmd, args, o) =>
      spawnAgentProcess(cmd, args, {
        cwd: o.cwd ?? process.cwd(),
        env: scrubStrictChildEnv(o.env),
        shell: o.shell,
      }) as unknown as LoginChildProcess);
    this.terminate = async (child) => {
      if (opts.terminateProcess) return void (await opts.terminateProcess(child));
      if (child.pid) await killProcessTree(child.pid, { graceMs: 1_500 }).catch(() => {});
      else try { child.kill("SIGTERM"); } catch {}
    };
    this.probeAgy = async () => {
      let version: string | null = null;
      if (opts.probeAgyVersion) {
        version = await opts.probeAgyVersion();
      } else {
        const spec = this.resolvePoolSpawn("agy", ["--version"]);
        if (spec) {
          try {
            const prepared = this.prepareShellExec(spec);
            if (prepared) {
              const res = await (this.opts.execStatusCommand ?? execFileAsync)(
                prepared.command,
                prepared.args,
                {
                  encoding: "utf8",
                  timeout: 5_000,
                  shell: spec.shell,
                  windowsHide: true,
                  env: scrubbedProbeEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: "true", CI: "1" }),
                },
              );
              version = res.stdout.trim() || null;
            }
          } catch {}
        }
      }
      opts.onAgyVersionObserved?.(version);
      return version;
    };
    this.readAgyLoginEmail = async (stagingDir, env) => {
      if (opts.readAgyLoginEmail) return opts.readAgyLoginEmail(stagingDir, env);
      return this.runAgyLoginStatus(
        ["--gemini_dir", stagingDir, "--app_data_dir", agyAppDataDir(env), "login", "--status"],
        env,
      );
    };
    this.readClaudeKeychain = opts.readClaudeKeychain ?? (async (service) => {
      try { return (await execFileAsync("security", ["find-generic-password", "-s", service, "-w"], { encoding: "utf8", timeout: 3_000, env: scrubbedProbeEnv() })).stdout.trim() || null; }
      catch { return null; }
    });
  }

  probeAgyVersion(): Promise<string | null> { return this.probeAgy(); }

  private prepareShellExec(
    spec: { command: string; args: string[]; shell: boolean },
  ): { command: string; args: string[] } | null {
    if (!spec.shell) return { command: spec.command, args: spec.args };
    assertSafeWindowsShellArgs(spec.command, spec.args);
    if (spec.args.some((arg) => arg.includes('"'))) return null;
    return {
      command: quoteWindowsShimCommand(spec.command, this.platform),
      args: spec.args.map((arg) =>
        arg.length === 0 || /[\s(),;=]/.test(arg) ? `"${arg.replace(/(\\+)$/, "$1$1")}"` : arg,
      ),
    };
  }

  private async runAgyLoginStatus(args: string[], env: NodeJS.ProcessEnv): Promise<string | undefined> {
    const safeEnv = sanitizeChildEnv(env);
    const pathVal = readPathEnv(safeEnv);
    const resolveEnv: NodeJS.ProcessEnv = pathVal !== undefined ? { ...safeEnv, PATH: pathVal } : safeEnv;
    const spec = this.resolvePoolSpawn("agy", args, resolveEnv);
    if (!spec) return undefined;
    try {
      const prepared = this.prepareShellExec(spec);
      if (!prepared) return undefined;
      const res = await (this.opts.execStatusCommand ?? execFileAsync)(prepared.command, prepared.args, {
        encoding: "utf8",
        timeout: 3_000,
        shell: spec.shell,
        windowsHide: true,
        env: scrubbedProbeEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, resolveEnv),
      });
      return parseAgySignedInEmail(res.stdout) ?? parseAgySignedInEmail(res.stderr);
    } catch {
      return undefined;
    }
  }

  async readDefaultAgyLoginEmail(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
    if (this.opts.readDefaultAgyLoginEmail) return this.opts.readDefaultAgyLoginEmail(env);
    const rawGeminiHome = agyConfiguredGeminiDir(env);
    const rawAppDataDir = readEnvCaseInsensitive(env, "AGY_APP_DATA_DIR");
    const hasExplicitSlot = Boolean(rawGeminiHome || rawAppDataDir);
    if (!hasExplicitSlot && resolve(this.hostHomeDir) !== resolve(homedir())) return undefined;
    const args = hasExplicitSlot
      ? [
          "--gemini_dir",
          resolveHomeSubdir(rawGeminiHome, this.hostHomeDir, ".gemini"),
          "--app_data_dir",
          agyAppDataDir(env),
          "login",
          "--status",
        ]
      : ["login", "--status"];
    return this.runAgyLoginStatus(args, env);
  }

  private resolvePoolSpawn(
    pool: AccountPool,
    args: string[],
    env?: NodeJS.ProcessEnv,
  ): { command: string; args: string[]; shell: boolean } | null {
    const deps = { homeDir: this.hostHomeDir, ...(env ? { env } : {}) };
    if (this.opts.resolveCommand) {
      const custom = this.opts.resolveCommand(pool);
      return custom ? resolveSpawnSpec(pool, args, custom, deps, this.platform) : null;
    }
    if (pool === "agy") {
      const spec = agySpawnSpec(undefined, deps, this.platform);
      return { command: spec.command, args: [...spec.args, ...args], shell: spec.shell };
    }
    const cmd = pool === "claude"
      ? resolveClaudeCommand(deps)
      : pool === "codex"
        ? (resolveCodexCommand(undefined, deps, this.platform, "codex-cli") ?? resolveCodexCommand(undefined, deps, this.platform, "codex-app"))
        : resolveCliBinary(pool, deps, this.platform);
    return cmd ? resolveSpawnSpec(pool, args, cmd, deps, this.platform) : null;
  }

  isLoginActive(pool: AccountPool): boolean { return this.activeLogins.has(pool) || this.startingPools.has(pool); }
  getLoginFlow(pool: AccountPool): MachineAccountLoginFlow | undefined {
    const a = this.activeLogins.get(pool);
    return a ? { ...a.flow } : undefined;
  }
  getActiveAccountId(pool: AccountPool): string | undefined { return this.activeLogins.get(pool)?.accountId; }
  awaitLogin(pool: AccountPool): Promise<MachineAccountLoginFlow> | null { return this.activeLogins.get(pool)?.done ?? null; }

  private findActive(pool: AccountPool, flowId?: string): ActiveLogin | null {
    const a = this.activeLogins.get(pool);
    return a && !a.settled && (!flowId || a.flow.flowId === flowId) ? a : null;
  }

  private preparePoolEnv(pool: AccountPool, accountId: string) {
    const baseEnv = sanitizeChildEnv(process.env);
    if (pool === "claude") {
      const { accountDir, homeDir } = this.opts.store.prepareAccountDir("claude", accountId);
      linkClaudeUserExtras(this.hostHomeDir, homeDir, this.platform);
      const env = applyAccountEnvToBase(baseEnv, buildPoolIsolationEnv("claude", homeDir, { mode: "login", platform: this.platform }));
      if (this.platform !== "win32") {
        env.BROWSER = existsSync("/usr/bin/true") ? "/usr/bin/true" : "/bin/true";
      }
      return { env, accountDir, homeDir };
    }
    const stagingDir = this.opts.store.createStagingDir(pool);
    if (pool === "codex") {
      mirrorCodexConfigToml(this.hostHomeDir, stagingDir, this.platform);
    } else if (pool === "agy") {
      seedAgyNonSecretConfig(this.hostHomeDir, stagingDir, this.platform);
    } else if (pool === "devin" || pool === "opencode") {
      mkdirSync(join(stagingDir, "data", pool), { recursive: true, mode: 0o700 });
      mkdirSync(join(stagingDir, "state"), { recursive: true, mode: 0o700 });
    }
    return { env: applyAccountEnvToBase(baseEnv, buildPoolIsolationEnv(pool, stagingDir, { mode: "login", platform: this.platform })), stagingDir };
  }

  async startLogin(pool: AccountPool, opts: { accountId?: string; label?: string } = {}): Promise<{ ok: true; flow: MachineAccountLoginFlow; accountId: string } | LoginErr> {
    if (this.isLoginActive(pool)) return { ok: false, code: "LOGIN_IN_PROGRESS", error: `A login is already in progress for ${pool}` };
    if (opts.accountId === DEFAULT_ACCOUNT_ID) return { ok: false, code: "DEFAULT_ACCOUNT_PROTECTED", error: "Default account cannot be re-authenticated here" };
    const isReauth = Boolean(opts.accountId);
    if (opts.accountId && !this.opts.store.getState(pool).accounts.some((a) => a.id === opts.accountId)) return { ok: false, code: "ACCOUNT_NOT_FOUND", error: "Account not found" };

    this.startingPools.add(pool);
    try {
      const probeSpec = this.resolvePoolSpawn(pool, ["--help"]);
      if (!probeSpec) {
        emitOpError(this.opts.onOpTelemetry, "daemon.account_login", pool, "oauth", "login_start_failed");
        return { ok: false, code: "LOGIN_START_FAILED", error: `${pool} CLI is not installed on this machine` };
      }
      if (pool === "agy") {
        const ver = await this.probeAgy();
        if (!ver || !isAgyVersionAtLeast(ver, MIN_AGY_ACCOUNT_VERSION)) {
          const min = MIN_AGY_ACCOUNT_VERSION.join(".");
          emitOpError(this.opts.onOpTelemetry, "daemon.account_login", pool, "oauth", "agy_version_unsupported");
          return { ok: false, code: "AGY_VERSION_UNSUPPORTED", error: ver ? `Antigravity multi-account login requires agy >= ${min} (found ${ver})` : `Antigravity multi-account login requires agy >= ${min}` };
        }
      }

      const accountId = opts.accountId ?? this.opts.store.generateAccountId();
      const prep = this.preparePoolEnv(pool, accountId);

      const baseArgs = pool === "claude" ? ["auth", "login", "--claudeai"]
        : pool === "codex" ? ["login", "-c", "cli_auth_credentials_store=file", "--device-auth"]
        : pool === "agy"
          ? ["--gemini_dir", prep.stagingDir!, "--app_data_dir", agyAppDataDir(prep.env), "login", "--no-browser"]
        : pool === "devin" ? ["auth", "login", "--force-manual-token-flow"]
        : ["auth", "list"];
      const spawnSpec = this.resolvePoolSpawn(pool, baseArgs);
      if (!spawnSpec) {
        if (prep.stagingDir) rmSync(prep.stagingDir, { recursive: true, force: true });
        if (!isReauth && prep.accountDir) try { this.opts.store.removeAccountDirUnsafe(pool, accountId); } catch {}
        return { ok: false, code: "LOGIN_START_FAILED", error: `${pool} CLI is not installed on this machine` };
      }

      // OpenCode's CLI login uses an interactive TUI picker that hangs under piped stdio;
      // use a guided API-key submission flow that writes an isolated 0600 auth.json directly.
      if (pool === "opencode") {
        const flow: MachineAccountLoginFlow = {
          flowId: `flow_${randomBytes(6).toString("hex")}`,
          status: "awaiting_code",
          verificationUrl: OPENCODE_AUTH_URL,
        };
        let resolveDone!: (result: MachineAccountLoginFlow) => void;
        const done = new Promise<MachineAccountLoginFlow>((r) => { resolveDone = r; });
        const active: ActiveLogin = {
          pool,
          accountId,
          isReauth,
          flow,
          child: null,
          env: prep.env,
          label: opts.label,
          codeSubmitted: false,
          stderrTail: "",
          done,
          resolveDone,
          settled: false,
          stagingDir: prep.stagingDir,
          timer: setTimeout(() => { void this.abortAndSettle(active, "failed", "LOGIN_TIMEOUT", false); }, this.timeoutMs),
        };
        active.timer.unref?.();
        this.activeLogins.set(pool, active);
        this.opts.onUpdate?.(pool, { ...flow });
        return { ok: true, flow: { ...flow }, accountId };
      }

      await injectSystemProxyEnv(prep.env, this.platform, {
        detect: this.opts.detectSystemProxy,
        mirrorSocksToHttp: pool === "agy",
      });

      let child: LoginChildProcess;
      try {
        child = this.spawn(spawnSpec.command, spawnSpec.args, { env: prep.env, shell: spawnSpec.shell });
        child.stdin?.on?.("error", () => {});
      } catch {
        if (prep.stagingDir) rmSync(prep.stagingDir, { recursive: true, force: true });
        if (!isReauth && prep.accountDir) try { this.opts.store.removeAccountDirUnsafe(pool, accountId); } catch {}
        emitOpError(this.opts.onOpTelemetry, "daemon.account_login", pool, "oauth", "login_start_failed");
        return { ok: false, code: "LOGIN_START_FAILED", error: `Failed to launch ${pool} login process` };
      }

      const flow: MachineAccountLoginFlow = { flowId: `flow_${randomBytes(6).toString("hex")}`, status: "pending" };
      let resolveDone!: (result: MachineAccountLoginFlow) => void;
      const done = new Promise<MachineAccountLoginFlow>((r) => { resolveDone = r; });
      const active: ActiveLogin = {
        pool,
        accountId,
        isReauth,
        flow,
        child,
        env: prep.env,
        label: opts.label,
        codeSubmitted: false,
        stderrTail: "",
        done,
        resolveDone,
        settled: false,
        stagingDir: prep.stagingDir,
        accountDir: prep.accountDir,
        homeDir: prep.homeDir,
        timer: setTimeout(() => { void this.abortAndSettle(active, "failed", "LOGIN_TIMEOUT", true); }, this.timeoutMs),
      };
      active.timer.unref?.();
      this.activeLogins.set(pool, active);

      const makeStreamHandler = (captureStderr: boolean) => {
        let buf = "";
        return (chunk: unknown) => {
          if (active.settled) return;
          const cleanChunk = String(chunk).replace(ANSI_ESCAPE_RE, "");
          if (captureStderr) {
            active.stderrTail = (active.stderrTail + cleanChunk).slice(-MAX_STDERR_TAIL_CHARS);
          }
          buf += cleanChunk;
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? "";
          let changed = false;
          for (const line of lines) {
            const rawUrl = !active.flow.verificationUrl ? URL_RE.exec(line)?.[0] : undefined;
            const cleanUrl = rawUrl ? sanitizeOAuthUrl(rawUrl) : undefined;
            if (cleanUrl) {
              active.flow.verificationUrl = cleanUrl;
              changed = true;
            }
            const code = pool === "codex" && !active.flow.userCode ? DEVICE_CODE_RE.exec(line)?.[0]?.slice(0, 64) : undefined;
            if (code) {
              active.flow.userCode = code;
              changed = true;
            }
            if (pool !== "codex" && NEEDS_CODE_RE.test(line) && active.flow.status !== "awaiting_code") {
              active.flow.status = "awaiting_code";
              changed = true;
            }
          }
          if (pool !== "codex" && buf && NEEDS_CODE_RE.test(buf) && active.flow.status !== "awaiting_code") {
            active.flow.status = "awaiting_code";
            changed = true;
          }
          if (changed) this.opts.onUpdate?.(pool, { ...active.flow });
        };
      };

      child.stdout?.on("data", makeStreamHandler(false));
      child.stderr?.on("data", makeStreamHandler(true));
      const settleClose = (code: number | null) => {
        if (active.exitDrainTimer) {
          clearTimeout(active.exitDrainTimer);
          active.exitDrainTimer = undefined;
        }
        if (active.closeStarted || active.settled) return;
        active.closeStarted = true;
        void this.handleClose(active, code);
      };
      child.once("error", (err: unknown) => {
        if (active.exitDrainTimer) {
          clearTimeout(active.exitDrainTimer);
          active.exitDrainTimer = undefined;
        }
        const errCode = err instanceof Error && "code" in err && typeof err.code === "string"
          ? err.code
          : undefined;
        const detail = sanitizeLoginDiagnostic(err instanceof Error ? err.message : String(err ?? ""));
        this.opts.onLog?.("warn", "account login process error", {
          pool,
          ...(errCode ? { errorCode: errCode } : {}),
          ...(detail ? { detail } : {}),
        });
        void this.abortAndSettle(active, "failed", "LOGIN_START_FAILED", false);
      });
      child.once("exit", (code: number | null) => {
        if (active.settled || active.closeStarted || active.exitDrainTimer) return;
        active.exitDrainTimer = setTimeout(() => settleClose(code), 1_000);
        active.exitDrainTimer.unref?.();
      });
      child.once("close", (code: number | null) => settleClose(code));
      return { ok: true, flow: { ...flow }, accountId };
    } finally {
      this.startingPools.delete(pool);
    }
  }

  private async handleClose(active: ActiveLogin, code: number | null): Promise<void> {
    if (active.settled) return;
    if (code !== 0) {
      const errorCode = classifyLoginExitError(active.stderrTail, active.codeSubmitted);
      const detail = sanitizeLoginDiagnostic(active.stderrTail);
      this.opts.onLog?.("warn", "account login process exited with error", {
        pool: active.pool,
        exitCode: code,
        errorCode,
        ...(detail ? { detail } : {}),
      });
      return void (await this.abortAndSettle(active, "failed", errorCode, false));
    }
    try {
      const check = active.pool === "claude"
        ? await validateClaudeAuth(active.homeDir!, this.platform, this.readClaudeKeychain)
        : active.pool === "codex" ? validateCodexAuth(active.stagingDir!)
        : active.pool === "agy" ? validateAgyCreds(active.stagingDir!)
        : validateDevinAuth(active.stagingDir!, this.platform);
      if (active.settled) return;
      if (!check.ok) {
        this.opts.onLog?.("warn", "account login finished without isolated credentials", {
          pool: active.pool,
          reason: check.error,
        });
        return void (await this.abortAndSettle(active, "failed", "LOGIN_NO_CREDENTIALS", false));
      }
      const resolvedEmail = check.email
        ?? (active.pool === "agy" && active.stagingDir && active.env ? await this.readAgyLoginEmail(active.stagingDir, active.env) : undefined);
      if (active.settled) return;
      if (active.stagingDir) {
        const promoted = this.opts.store.promoteStagingDir(active.pool, active.stagingDir, active.accountId);
        active.stagingDir = undefined;
        active.accountDir = this.opts.store.accountDir(active.pool, active.accountId);
        if (active.pool === "codex") mirrorCodexConfigToml(this.hostHomeDir, promoted, this.platform);
      }
      this.opts.store.addOrUpdateAccount(active.pool, {
        id: active.accountId,
        ...(active.label ? { label: active.label } : {}),
        ...(resolvedEmail ? { email: resolvedEmail } : {}),
      });
      this.finishSettled(active, "completed");
      this.opts.onCompleted?.(active.pool, active.accountId);
    } catch {
      if (active.settled) return;
      this.opts.onLog?.("warn", "account login finalization failed", { pool: active.pool });
      await this.abortAndSettle(active, "failed", "ACCOUNTS_UNAVAILABLE", false);
    }
  }

  submitLoginCode(pool: AccountPool, code: string, flowId?: string): { ok: true } | LoginErr {
    const active = this.findActive(pool, flowId);
    if (!active) return { ok: false, code: "LOGIN_NOT_FOUND", error: `No active login in progress for ${pool}` };
    if (pool === "opencode" && !active.child) {
      const parsed = parseOpenCodeCredentialInput(code);
      if (!parsed) return { ok: false, code: "LOGIN_CODE_INVALID", error: "Invalid OpenCode API key" };
      const stagingDir = active.stagingDir;
      if (!stagingDir) return { ok: false, code: "LOGIN_CODE_FAILED", error: "OpenCode staging directory unavailable" };
      if (!active.isReauth && this.opts.store.getState("opencode").accounts.length + 1 >= MAX_ACCOUNTS) {
        void this.abortAndSettle(active, "failed", "ACCOUNT_LIMIT_REACHED", false);
        return { ok: false, code: "ACCOUNT_LIMIT_REACHED", error: `Maximum ${MAX_ACCOUNTS} accounts reached` };
      }
      try {
        const authPath = join(stagingDir, "data", "opencode", "auth.json");
        writePrivateAtomic(stagingDir, authPath, JSON.stringify({ [parsed.provider]: { type: "api", key: parsed.key } }, null, 2) + "\n", this.platform);
        if (!validateOpenCodeAuthJson(stagingDir, this.platform)) {
          void this.abortAndSettle(active, "failed", "LOGIN_CODE_FAILED", false);
          return { ok: false, code: "LOGIN_CODE_FAILED", error: "Failed to validate OpenCode credentials" };
        }
        this.opts.store.promoteStagingDir("opencode", stagingDir, active.accountId);
        active.stagingDir = undefined;
        active.accountDir = this.opts.store.accountDir("opencode", active.accountId);
        this.opts.store.addOrUpdateAccount("opencode", { id: active.accountId, ...(active.label ? { label: active.label } : {}) });
        this.finishSettled(active, "completed");
        this.opts.onCompleted?.("opencode", active.accountId);
        return { ok: true };
      } catch (err) {
        const errCode: MachineAccountsErrorCode = err instanceof AccountStoreError && err.code === "ACCOUNT_LIMIT_REACHED"
          ? "ACCOUNT_LIMIT_REACHED"
          : "LOGIN_CODE_FAILED";
        void this.abortAndSettle(active, "failed", errCode, false);
        return { ok: false, code: errCode, error: "Failed to save OpenCode credentials" };
      }
    }
    const cleaned = code.trim();
    if (!cleaned || CONTROL_CHAR_RE.test(cleaned)) return { ok: false, code: "LOGIN_CODE_INVALID", error: "Invalid authorization code" };
    if (pool === "agy" && active.codeSubmitted) {
      return { ok: false, code: "LOGIN_IN_PROGRESS", error: "Authorization code already submitted for agy" };
    }
    const stdin = active.child?.stdin;
    if (!stdin || stdin.destroyed || stdin.writable === false || stdin.writableEnded) return { ok: false, code: "LOGIN_CODE_FAILED", error: `Login process for ${pool} is not accepting code input` };
    try {
      active.codeSubmitted = true;
      if (pool === "agy") {
        stdin.write(`${cleaned}\n`);
        stdin.end?.();
      } else {
        stdin.write(`${cleaned}\n`);
      }
      return { ok: true };
    } catch {
      active.codeSubmitted = false;
      return { ok: false, code: "LOGIN_CODE_FAILED", error: `Failed to submit authorization code for ${pool}` };
    }
  }

  async cancelLogin(pool: AccountPool, flowId?: string): Promise<{ ok: true } | LoginErr> {
    const active = this.findActive(pool, flowId);
    if (!active) return { ok: false, code: "LOGIN_NOT_FOUND", error: `No active login in progress for ${pool}` };
    await this.abortAndSettle(active, "cancelled", undefined, Boolean(active.child));
    return { ok: true };
  }

  async cancelAll(): Promise<void> {
    await Promise.allSettled([...this.activeLogins.keys()].map((pool) => this.cancelLogin(pool)));
  }

  private finishSettled(
    active: ActiveLogin,
    status: "completed" | "failed" | "cancelled",
    error?: MachineAccountsErrorCode,
  ): void {
    active.settled = true;
    clearTimeout(active.timer);
    if (active.exitDrainTimer) {
      clearTimeout(active.exitDrainTimer);
      active.exitDrainTimer = undefined;
    }
    if (this.activeLogins.get(active.pool) === active) this.activeLogins.delete(active.pool);
    active.flow.status = status;
    if (error) active.flow.error = error.slice(0, 300);
    if (status === "failed") {
      emitOpError(
        this.opts.onOpTelemetry, "daemon.account_login", active.pool, "oauth",
        sanitizeAnalyticsSlug(error) ?? "login_failed",
      );
    }
    const finalFlow = { ...active.flow };
    this.opts.onUpdate?.(active.pool, finalFlow);
    active.resolveDone(finalFlow);
  }

  private async abortAndSettle(
    active: ActiveLogin,
    status: "failed" | "cancelled",
    error: MachineAccountsErrorCode | undefined,
    shouldTerminate: boolean,
  ): Promise<void> {
    if (active.settled) return;
    active.settled = true;
    clearTimeout(active.timer);
    if (active.exitDrainTimer) {
      clearTimeout(active.exitDrainTimer);
      active.exitDrainTimer = undefined;
    }
    if (shouldTerminate && active.child) await this.terminate(active.child).catch(() => {});
    if (active.stagingDir && existsSync(active.stagingDir)) {
      try { rmSync(active.stagingDir, { recursive: true, force: true }); } catch {}
      active.stagingDir = undefined;
    }
    if (!active.isReauth && active.accountDir && existsSync(active.accountDir)) {
      try { this.opts.store.removeAccountDirUnsafe(active.pool, active.accountId); } catch {}
      if (active.pool === "claude" && active.homeDir) await this.opts.store.cleanupClaudeKeychain(active.homeDir);
    }
    this.finishSettled(active, status, error);
  }
}

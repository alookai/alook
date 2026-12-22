import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { EventEmitter } from "node:events";
import {
  agySpawnSpec, isAgyVersionAtLeast, killProcessTree,
  resolveClaudeCommand, resolveCliBinary, resolveCodexCommand,
  resolveSpawnSpec, scrubbedProbeEnv, spawnAgentProcess,
} from "@alook/agent-driver/host";
import type { MachineAccountLoginFlow, MachineAccountsErrorCode } from "@alook/shared";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import {
  parseOpenCodeCredentialInput, validateAgyCreds, validateClaudeAuth,
  validateCodexAuth, validateDevinAuth, validateOpenCodeAuthJson,
  writePrivateAtomic,
} from "./account-credentials.js";
import {
  applyAccountEnvToBase, buildPoolIsolationEnv, linkClaudeUserExtras,
  MIN_AGY_ACCOUNT_VERSION, mirrorCodexConfigToml, seedAgyNonSecretConfig,
} from "./account-env.js";
import { AccountStoreError, DEFAULT_ACCOUNT_ID, MAX_ACCOUNTS, type AccountPool, type AccountStore } from "./account-store.js";

const execFileAsync = promisify(execFile);
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const URL_RE = /https?:\/\/[^\s"'<>]+/i;
const SENSITIVE_URL_PARAM_RE = /(?:^|[?&#])(?:code|access_token|id_token|refresh_token|token)=/i;
const LOCALHOST_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const DEVICE_CODE_RE = /(?<![A-Za-z0-9-])(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{4}-[A-Z0-9]{4,5}(?![A-Za-z0-9-])/;
const NEEDS_CODE_RE = /(?:paste|enter|input|submit).{0,40}(?:code|token|api[ _-]?key|url|callback)|authorization code/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const OPENCODE_AUTH_URL = "https://opencode.ai/auth";

export interface LoginChildProcess extends EventEmitter {
  pid?: number;
  stdin: {
    write: (chunk: string) => unknown; end?: () => unknown;
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    destroyed?: boolean; writable?: boolean; writableEnded?: boolean;
  } | null;
  stdout: EventEmitter | null;
  stderr: EventEmitter | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
}

type LoginSpawnFn = (command: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv; shell?: boolean }) => LoginChildProcess;
type LoginErr = { ok: false; code: MachineAccountsErrorCode; error: string };

interface ActiveLogin {
  pool: AccountPool; accountId: string; isReauth: boolean; flow: MachineAccountLoginFlow; child: LoginChildProcess | null;
  stagingDir?: string; accountDir?: string; homeDir?: string; label?: string;
  timer: ReturnType<typeof setTimeout>; done: Promise<MachineAccountLoginFlow>;
  resolveDone: (flow: MachineAccountLoginFlow) => void; settled: boolean;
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
  private readonly readClaudeKeychain: (service: string) => Promise<string | null> | string | null;
  private readonly activeLogins = new Map<AccountPool, ActiveLogin>();
  private readonly startingPools = new Set<AccountPool>();

  constructor(private readonly opts: {
    store: AccountStore; spawn?: LoginSpawnFn;
    terminateProcess?: (child: LoginChildProcess) => Promise<void> | void;
    probeAgyVersion?: () => Promise<string | null> | string | null;
    readClaudeKeychain?: (serviceName: string) => Promise<string | null> | string | null;
    resolveCommand?: (pool: AccountPool) => string | undefined;
    hostHomeDir?: string; platform?: NodeJS.Platform; timeoutMs?: number;
    onUpdate?: (pool: AccountPool, flow: MachineAccountLoginFlow) => void;
    onCompleted?: (pool: AccountPool, accountId: string) => void;
    onAgyVersionObserved?: (version: string | null) => void;
  }) {
    this.hostHomeDir = opts.hostHomeDir ?? opts.store.hostHomeDir;
    this.platform = opts.platform ?? process.platform;
    this.timeoutMs = opts.timeoutMs ?? 5 * 60_000;
    this.spawn = opts.spawn ?? ((cmd, args, o) => spawnAgentProcess(cmd, args, { cwd: o.cwd ?? process.cwd(), env: sanitizeChildEnv(o.env), shell: o.shell }) as unknown as LoginChildProcess);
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
            version = (await execFileAsync(spec.command, spec.args, { encoding: "utf8", timeout: 5_000, shell: spec.shell, windowsHide: true, env: scrubbedProbeEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: "true", CI: "1" }) })).stdout.trim() || null;
          } catch {}
        }
      }
      opts.onAgyVersionObserved?.(version);
      return version;
    };
    this.readClaudeKeychain = opts.readClaudeKeychain ?? (async (service) => {
      try { return (await execFileAsync("security", ["find-generic-password", "-s", service, "-w"], { encoding: "utf8", timeout: 3_000, env: scrubbedProbeEnv() })).stdout.trim() || null; }
      catch { return null; }
    });
  }

  probeAgyVersion(): Promise<string | null> { return this.probeAgy(); }

  private resolvePoolSpawn(pool: AccountPool, args: string[]): { command: string; args: string[]; shell: boolean } | null {
    const deps = { homeDir: this.hostHomeDir };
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
      return { env: applyAccountEnvToBase(baseEnv, buildPoolIsolationEnv("claude", homeDir, { mode: "login" })), accountDir, homeDir };
    }
    const stagingDir = this.opts.store.createStagingDir(pool);
    if (pool === "agy") seedAgyNonSecretConfig(this.hostHomeDir, stagingDir, this.platform);
    else if (pool === "devin" || pool === "opencode") {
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
      const baseArgs = pool === "claude" ? ["auth", "login"]
        : pool === "codex" ? ["login", "--device-auth"]
        : pool === "agy" ? ["login", "--no-browser"]
        : pool === "devin" ? ["auth", "login", "--force-manual-token-flow"]
        : ["auth", "list"];
      const spawnSpec = this.resolvePoolSpawn(pool, baseArgs);
      if (!spawnSpec) return { ok: false, code: "LOGIN_START_FAILED", error: `${pool} CLI is not installed on this machine` };
      if (pool === "agy") {
        const ver = await this.probeAgy();
        if (!ver || !isAgyVersionAtLeast(ver, MIN_AGY_ACCOUNT_VERSION)) {
          const min = MIN_AGY_ACCOUNT_VERSION.join(".");
          return { ok: false, code: "AGY_VERSION_UNSUPPORTED", error: ver ? `Antigravity multi-account login requires agy >= ${min} (found ${ver})` : `Antigravity multi-account login requires agy >= ${min}` };
        }
      }

      const accountId = opts.accountId ?? this.opts.store.generateAccountId();
      const prep = this.preparePoolEnv(pool, accountId);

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
          pool, accountId, isReauth, flow, child: null, label: opts.label, done, resolveDone, settled: false,
          stagingDir: prep.stagingDir,
          timer: setTimeout(() => { void this.abortAndSettle(active, "failed", "LOGIN_TIMEOUT", false); }, this.timeoutMs),
        };
        active.timer.unref?.();
        this.activeLogins.set(pool, active);
        this.opts.onUpdate?.(pool, { ...flow });
        return { ok: true, flow: { ...flow }, accountId };
      }

      let child: LoginChildProcess;
      try {
        child = this.spawn(spawnSpec.command, spawnSpec.args, { env: prep.env, shell: spawnSpec.shell });
        child.stdin?.on?.("error", () => {});
      } catch {
        if (prep.stagingDir) rmSync(prep.stagingDir, { recursive: true, force: true });
        if (!isReauth && prep.accountDir) try { this.opts.store.removeAccountDirUnsafe(pool, accountId); } catch {}
        return { ok: false, code: "LOGIN_START_FAILED", error: `Failed to launch ${pool} login process` };
      }

      const flow: MachineAccountLoginFlow = { flowId: `flow_${randomBytes(6).toString("hex")}`, status: "pending" };
      let resolveDone!: (result: MachineAccountLoginFlow) => void;
      const done = new Promise<MachineAccountLoginFlow>((r) => { resolveDone = r; });
      const active: ActiveLogin = {
        pool, accountId, isReauth, flow, child, label: opts.label, done, resolveDone, settled: false,
        stagingDir: prep.stagingDir, accountDir: prep.accountDir, homeDir: prep.homeDir,
        timer: setTimeout(() => { void this.abortAndSettle(active, "failed", "LOGIN_TIMEOUT", true); }, this.timeoutMs),
      };
      active.timer.unref?.();
      this.activeLogins.set(pool, active);

      const makeStreamHandler = () => {
        let buf = "";
        return (chunk: unknown) => {
          if (active.settled) return;
          buf += String(chunk).replace(ANSI_ESCAPE_RE, "");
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
            if (NEEDS_CODE_RE.test(line) && active.flow.status !== "awaiting_code") {
              active.flow.status = "awaiting_code";
              changed = true;
            }
          }
          if (buf && NEEDS_CODE_RE.test(buf) && active.flow.status !== "awaiting_code") {
            active.flow.status = "awaiting_code";
            changed = true;
          }
          if (changed) this.opts.onUpdate?.(pool, { ...active.flow });
        };
      };

      child.stdout?.on("data", makeStreamHandler());
      child.stderr?.on("data", makeStreamHandler());
      child.once("error", () => { void this.abortAndSettle(active, "failed", `${pool} login process failed`, false); });
      child.once("close", (code: number | null) => { void this.handleClose(active, code); });
      return { ok: true, flow: { ...flow }, accountId };
    } finally {
      this.startingPools.delete(pool);
    }
  }

  private async handleClose(active: ActiveLogin, code: number | null): Promise<void> {
    if (active.settled) return;
    if (code !== 0) return void (await this.abortAndSettle(active, "failed", `${active.pool} login exited with code ${code ?? "unknown"}`, false));
    try {
      const check = active.pool === "claude"
        ? await validateClaudeAuth(active.homeDir!, this.platform, this.readClaudeKeychain)
        : active.pool === "codex" ? validateCodexAuth(active.stagingDir!)
        : active.pool === "agy" ? validateAgyCreds(active.stagingDir!)
        : validateDevinAuth(active.stagingDir!, this.platform);
      if (!check.ok) return void (await this.abortAndSettle(active, "failed", check.error, false));
      if (active.stagingDir) {
        const promoted = this.opts.store.promoteStagingDir(active.pool, active.stagingDir, active.accountId);
        active.stagingDir = undefined;
        active.accountDir = this.opts.store.accountDir(active.pool, active.accountId);
        if (active.pool === "codex") mirrorCodexConfigToml(this.hostHomeDir, promoted, this.platform);
      }
      this.opts.store.addOrUpdateAccount(active.pool, { id: active.accountId, ...(active.label ? { label: active.label } : {}), ...(check.email ? { email: check.email } : {}) });
      this.finishSettled(active, "completed");
      this.opts.onCompleted?.(active.pool, active.accountId);
    } catch { await this.abortAndSettle(active, "failed", `Failed to finalize ${active.pool} account`, false); }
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
    const stdin = active.child?.stdin;
    if (!stdin || stdin.destroyed || stdin.writable === false || stdin.writableEnded) return { ok: false, code: "LOGIN_CODE_FAILED", error: `Login process for ${pool} is not accepting code input` };
    try {
      stdin.write(`${cleaned}\n`);
      return { ok: true };
    } catch { return { ok: false, code: "LOGIN_CODE_FAILED", error: `Failed to submit authorization code for ${pool}` }; }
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

  private finishSettled(active: ActiveLogin, status: "completed" | "failed" | "cancelled", error?: string): void {
    active.settled = true;
    clearTimeout(active.timer);
    if (this.activeLogins.get(active.pool) === active) this.activeLogins.delete(active.pool);
    active.flow.status = status;
    if (error) active.flow.error = error.slice(0, 300);
    const finalFlow = { ...active.flow };
    this.opts.onUpdate?.(active.pool, finalFlow);
    active.resolveDone(finalFlow);
  }

  private async abortAndSettle(active: ActiveLogin, status: "failed" | "cancelled", error: string | undefined, shouldTerminate: boolean): Promise<void> {
    if (active.settled) return;
    active.settled = true;
    clearTimeout(active.timer);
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

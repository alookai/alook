/**
 * Agent process spawn + process-tree termination with SIGKILL escalation.
 *
 * These two live together on purpose: they're opposite ends of the SAME
 * contract. `spawnAgentProcess` is the ONLY way a driver may start an agent
 * CLI — it always spawns `detached` on POSIX, making the child the leader of
 * its own process group (pgid = pid). `killProcessTree` snapshots that exact
 * root's descendants before signaling, then retains authority over the root
 * group plus any captured subprocess groups that detached from it. This keeps
 * independently-grouped MCP servers / tools from becoming orphans.
 *
 * BackendAdapter files must NOT call `child_process.spawn` directly for the agent CLI
 * — always go through `spawnAgentProcess` here, so the detached contract
 * can't be silently skipped by a new (or edited) driver.
 *
 * On POSIX, SIGTERM is a request and we escalate the process group to SIGKILL
 * after a grace window. On Windows, a kill-on-close Job Object holds the whole
 * tree even after a `.cmd`/runtime root exits; explicit stop uses `taskkill`
 * against that supervisor and the kernel job closes over any remaining child.
 */
import { execFileSync, spawn, type ChildProcess } from "child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { win32 } from "node:path";
import type { JsonObject } from "../contract.js";
import { Utf8TextDecoder } from "./utf8-lines.js";
import { assertSafeWindowsShellArgs, quoteWindowsShimCommand, scrubAgentSpawnEnv, scrubbedProbeEnv } from "./probe.js";
import {
  buildWindowsSupervisorBaseEnv,
  copyWindowsEnvironment,
  resolveWindowsJobAssemblyPath,
  WINDOWS_JOB_ASSEMBLY_ENV,
  WINDOWS_JOB_BOOTSTRAP,
  WINDOWS_JOB_ENV_CHUNK_PREFIX,
  WINDOWS_JOB_ENV_CHUNK_SIZE,
  WINDOWS_JOB_ENV_COUNT_ENV,
  WINDOWS_JOB_NODE_ENV,
  WINDOWS_JOB_PAYLOAD_ENV,
  WINDOWS_JOB_RUNNER,
  WINDOWS_JOB_RUNNER_ENV,
  WINDOWS_JOB_STDIN_PIPE_ENV,
  WINDOWS_JOB_TRACE_ENV,
  WINDOWS_RUNNER_SPAWN_ERROR_PREFIX,
} from "./windows-job-supervisor.js";

export { buildWindowsSupervisorBaseEnv, resolveWindowsJobAssemblyPath, WINDOWS_RUNNER_SPAWN_ERROR_PREFIX };

export const SPAWN_FAILURE_STAGES = ["supervisor_powershell", "target_binary", "cwd"] as const;
export type SpawnFailureStage = (typeof SPAWN_FAILURE_STAGES)[number];

export interface SpawnFailureDetails {
  readonly spawnStage: SpawnFailureStage;
  readonly errno?: string;
}

const SPAWN_ERRNO_RE = /^[A-Z0-9_]{1,32}$/;
const DEFINITIVE_SPAWN_ERRNOS = new Set(["ENOENT", "EACCES", "EPERM", "EISDIR", "ENOTDIR"]);
const spawnFailureDetailsByError = new WeakMap<object, SpawnFailureDetails>();

export function isSpawnFailureStage(value: unknown): value is SpawnFailureStage {
  return value === "supervisor_powershell" || value === "target_binary" || value === "cwd";
}

export function normalizeSpawnErrno(code: unknown): string | undefined {
  if (typeof code !== "string") return undefined;
  const normalized = code.trim().toUpperCase();
  return SPAWN_ERRNO_RE.test(normalized) ? normalized : undefined;
}

export function isDefinitiveSpawnErrno(errno: string | undefined): boolean {
  return Boolean(errno && DEFINITIVE_SPAWN_ERRNOS.has(errno));
}

export function toSpawnFailureJsonDetails(details: SpawnFailureDetails): JsonObject {
  return {
    spawnStage: details.spawnStage,
    ...(details.errno ? { errno: details.errno } : {}),
  };
}

export function getSpawnFailureDetails(error: unknown): SpawnFailureDetails | undefined {
  return error && typeof error === "object" ? spawnFailureDetailsByError.get(error) : undefined;
}

function inspectCwdFailure(cwd: string): string | undefined {
  try {
    const stat = statSync(cwd);
    if (!stat.isDirectory()) return "ENOTDIR";
    const mode = process.platform === "win32"
      ? fsConstants.R_OK
      : fsConstants.R_OK | fsConstants.X_OK;
    accessSync(cwd, mode);
    return undefined;
  } catch (error) {
    return normalizeSpawnErrno((error as NodeJS.ErrnoException | undefined)?.code) ?? "ENOENT";
  }
}

export function classifySpawnError(
  error: unknown,
  cwd: string,
  defaultStage: "supervisor_powershell" | "target_binary",
): SpawnFailureDetails {
  const existing = getSpawnFailureDetails(error);
  if (existing) return existing;
  const rawErrno = error && typeof error === "object"
    ? normalizeSpawnErrno((error as NodeJS.ErrnoException).code)
    : undefined;
  const cwdErrno = inspectCwdFailure(cwd);
  const details: SpawnFailureDetails = cwdErrno
    ? { spawnStage: "cwd", errno: rawErrno ?? cwdErrno }
    : { spawnStage: defaultStage, ...(rawErrno ? { errno: rawErrno } : {}) };
  if (error && typeof error === "object") spawnFailureDetailsByError.set(error, details);
  return details;
}

export function classifySpawnErrorIfErrno(
  error: unknown,
  cwd: string,
  defaultStage: "supervisor_powershell" | "target_binary",
): SpawnFailureDetails | undefined {
  const existing = getSpawnFailureDetails(error);
  if (existing) return existing;
  const rawErrno = error && typeof error === "object"
    ? normalizeSpawnErrno((error as NodeJS.ErrnoException).code)
    : undefined;
  return rawErrno ? classifySpawnError(error, cwd, defaultStage) : undefined;
}

export function parseWindowsRunnerSpawnErrorMarker(line: string): SpawnFailureDetails | null {
  if (!line.startsWith(WINDOWS_RUNNER_SPAWN_ERROR_PREFIX)) return null;
  try {
    const parsed = JSON.parse(line.slice(WINDOWS_RUNNER_SPAWN_ERROR_PREFIX.length)) as Record<string, unknown>;
    if (!isSpawnFailureStage(parsed?.stage)) return null;
    const errno = normalizeSpawnErrno(parsed.errno);
    return { spawnStage: parsed.stage, ...(errno ? { errno } : {}) };
  } catch {
    return null;
  }
}

interface RunnerStderrStream {
  on(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
}

export function attachWindowsRunnerStderrConsumer(
  stream: RunnerStderrStream | null | undefined,
  handlers: {
    onSpawnError: (details: SpawnFailureDetails) => void;
    onVisibleText: (text: string) => void;
  },
): void {
  if (!stream) return;
  const decoder = new Utf8TextDecoder();
  let pending = "";
  const emitLines = (lines: readonly string[]) => {
    const visibleLines: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = parseWindowsRunnerSpawnErrorMarker(trimmed);
      if (parsed) {
        handlers.onSpawnError(parsed);
        continue;
      }
      visibleLines.push(trimmed);
    }
    const visible = visibleLines.join("\n");
    if (visible) handlers.onVisibleText(visible);
  };
  const push = (text: string) => {
    if (!text) return;
    pending += text;
    const parts = pending.split(/\r?\n/);
    pending = parts.pop() ?? "";
    if (parts.length > 0) emitLines(parts);
  };
  const flush = () => {
    const tail = decoder.end();
    if (tail) push(tail);
    if (!pending) return;
    const remaining = pending;
    pending = "";
    emitLines([remaining]);
  };
  stream.on("data", (chunk: Uint8Array | string) => {
    push(decoder.write(chunk));
  });
  stream.on("end", flush);
  (stream as { on: (event: string, listener: () => void) => unknown }).on("close", flush);
}

export function formatSpawnFailureMessage(details: SpawnFailureDetails, fallback = "Failed to start runtime"): string {
  const suffix = details.errno
    ? `stage=${details.spawnStage}, errno=${details.errno}`
    : `stage=${details.spawnStage}`;
  return `${fallback} (${suffix})`;
}

const WINDOWS_SUPERVISED_MIN_TIMEOUT_MS = 30_000;

export function supervisedProcessTimeoutMs(
  posixMs: number,
  platform: NodeJS.Platform = process.platform,
): number {
  return platform === "win32"
    ? Math.max(posixMs, WINDOWS_SUPERVISED_MIN_TIMEOUT_MS)
    : posixMs;
}

const POLL_MS = 100;
const FORCE_EXIT_WAIT_MS = 2_000;
const TASKKILL_WAIT_MS = 2_000;
const POSIX_TREE_CAPTURE_TIMEOUT_MS = 1_000;
const POSIX_TREE_CAPTURE_MAX_BUFFER = 1_048_576;

/**
 * Standard grace before SIGKILL when the manager stops a running session.
 * Every session-level stop path (logical stop, forced stop,
 * the process-lane stop fallback) shares this so the "how long
 * before we kill it hard" answer is one number, not three drifting ones.
 *
 * MUST stay strictly below `daemonStart.ts`'s `STOP_GRACE_MS` (the window
 * `alook daemon stop` gives the DAEMON before SIGKILLing it). The daemon's
 * SIGTERM handler awaits `manager.stopAll()`, which awaits these per-session
 * kills — so if the two windows were equal, an agent CLI that ignores SIGTERM
 * would still be inside its own grace when the outer SIGKILL lands, killing
 * the daemon before it ever escalates to SIGKILL on the child. The child is
 * detached (its own process group), so it would survive as an orphan.
 */
export const SESSION_STOP_GRACE_MS = 2000;
const DEFAULT_GRACE_MS = SESSION_STOP_GRACE_MS;
const isPosix = process.platform !== "win32";
const windowsProcesses = new Map<number, { closed: boolean }>();

interface AgentSpawnOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Run through a shell — needed on Windows for `.cmd`/`.bat` shims. */
  shell?: boolean;
  /**
   * stdin disposition. Default `"pipe"` for persistent stdio transports. A
   * one-shot adapter that proves it never reads stdin may opt into `"ignore"`.
   * stdout/stderr stay piped regardless for protocol output and diagnostics.
   */
  stdin?: "pipe" | "ignore";
  traceDirectory?: string;
}

/**
 * The only sanctioned way to spawn an agent CLI child process. Always pipes
 * stdio and (on POSIX) spawns `detached` so the child becomes its own
 * process-group leader — required for `killProcessTree`'s group signal to
 * actually reach it (and its grandchildren) instead of silently no-oping.
 * See the module doc comment above for why this must be the single spawn
 * entry point rather than each driver calling `child_process.spawn` itself.
 */
export function spawnAgentProcess(command: string, args: string[], opts: AgentSpawnOptions): ChildProcess {
  const childEnv = scrubAgentSpawnEnv(opts.env);
  let proc: ChildProcess;
  if (!isPosix) {
    if (opts.shell) assertSafeWindowsShellArgs(command, args);
    const encodedTargetEnv = Buffer.from(JSON.stringify(copyWindowsEnvironment(childEnv))).toString("base64");
    const environment = buildWindowsSupervisorBaseEnv(process.env);
    let chunks = 0;
    for (let offset = 0; offset < encodedTargetEnv.length; offset += WINDOWS_JOB_ENV_CHUNK_SIZE) {
      environment[`${WINDOWS_JOB_ENV_CHUNK_PREFIX}${chunks++}`] = encodedTargetEnv.slice(offset, offset + WINDOWS_JOB_ENV_CHUNK_SIZE);
    }
    const payload = Buffer.from(JSON.stringify({ command: opts.shell ? quoteWindowsShimCommand(command) : command, args, cwd: opts.cwd, shell: opts.shell ? (process.env.comspec || "cmd.exe") : false })).toString("base64");
    const stdin = opts.stdin ?? "pipe";
    const stdinProxy = stdin === "pipe" ? new PassThrough() : undefined;
    const stdinPipe = stdinProxy
      ? `\\\\.\\pipe\\alook-agent-${process.pid}-${randomUUID()}`
      : undefined;
    let stdinSocket: Socket | undefined;
    const stdinServer = stdinProxy
      ? createServer((socket) => {
          stdinSocket = socket;
          stdinServer?.close();
          socket.once("close", () => {
            if (stdinSocket === socket) stdinSocket = undefined;
          });
          socket.once("error", (err) => stdinProxy.destroy(err));
          stdinProxy.pipe(socket);
        })
      : undefined;
    stdinProxy?.once("close", () => {
      if (!stdinProxy.writableFinished) stdinSocket?.destroy();
    });
    stdinServer?.once("error", (err) => stdinProxy?.destroy(err));
    if (stdinPipe) stdinServer?.listen(stdinPipe);
    const env: NodeJS.ProcessEnv = {
      ...environment,
      [WINDOWS_JOB_NODE_ENV]: process.execPath,
      [WINDOWS_JOB_PAYLOAD_ENV]: payload,
      [WINDOWS_JOB_RUNNER_ENV]: WINDOWS_JOB_RUNNER,
      [WINDOWS_JOB_TRACE_ENV]: opts.traceDirectory,
      [WINDOWS_JOB_ASSEMBLY_ENV]: resolveWindowsJobAssemblyPath(process.env),
      [WINDOWS_JOB_STDIN_PIPE_ENV]: stdinPipe,
      [WINDOWS_JOB_ENV_COUNT_ENV]: String(chunks),
    };
    try {
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
      const powershell = systemRoot ? win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
      proc = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-Command", WINDOWS_JOB_BOOTSTRAP], {
        cwd: opts.cwd,
        // PowerShell receives NUL for stdin so its host cannot consume or
        // block the persistent protocol pipe before running the bootstrap.
        stdio: ["ignore", "pipe", "pipe"],
        env,
        windowsHide: true,
      });
    } catch (error) {
      stdinServer?.close();
      stdinProxy?.destroy();
      classifySpawnError(error, opts.cwd, "supervisor_powershell");
      throw error;
    }
    if (stdinProxy) Object.defineProperty(proc, "stdin", { value: stdinProxy });
    const closeStdinBridge = () => {
      if (stdinServer?.listening) stdinServer.close();
      stdinSocket?.destroy();
      stdinProxy?.destroy();
    };
    proc.once("error", (error) => {
      classifySpawnError(error, opts.cwd, "supervisor_powershell");
      closeStdinBridge();
    });
    proc.once("exit", closeStdinBridge);
    if (proc.pid) {
      const pid = proc.pid;
      const completion = { closed: false };
      windowsProcesses.set(pid, completion);
      proc.once("close", () => {
        completion.closed = true;
        if (windowsProcesses.get(pid) === completion) windowsProcesses.delete(pid);
      });
    }
  } else {
    try {
      proc = spawn(command, args, {
        cwd: opts.cwd,
        // stdout/stderr always piped (we read stream-json/JSON-RPC); stdin defaults
        // to pipe for persistent transports. See AgentSpawnOptions.stdin.
        stdio: [opts.stdin ?? "pipe", "pipe", "pipe"],
        env: childEnv,
        shell: false,
        detached: isPosix,
      });
    } catch (error) {
      classifySpawnError(error, opts.cwd, "target_binary");
      throw error;
    }
  }
  proc.stdin?.on("error", () => {});
  return proc;
}

function isValidExternalPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1;
}

export function isAlive(pid: number): boolean {
  if (!isValidExternalPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isProcessGroupAlive(pid: number): boolean {
  if (!isPosix || !isValidExternalPid(pid)) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

interface PosixTreeTargets {
  readonly pids: readonly number[];
  readonly processGroups: readonly number[];
}

/** Capture one exact-root subtree before any signal can break its PPID links. */
function capturePosixTreeTargets(rootPid: number, rootOwnsProcessGroup: boolean): PosixTreeTargets {
  const fallback = (): PosixTreeTargets => ({
    pids: [rootPid],
    processGroups: rootOwnsProcessGroup ? [rootPid] : [],
  });
  let output: string;
  try {
    output = execFileSync("ps", ["-axo", "pid=,ppid=,pgid="], {
      encoding: "utf8",
      env: scrubbedProbeEnv(),
      timeout: POSIX_TREE_CAPTURE_TIMEOUT_MS,
      maxBuffer: POSIX_TREE_CAPTURE_MAX_BUFFER,
    });
  } catch {
    return fallback();
  }

  const processGroupsByPid = new Map<number, number>();
  const children = new Map<number, number[]>();
  for (const line of output.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const pgid = Number(match[3]);
    if (!isValidExternalPid(pid) || !Number.isSafeInteger(ppid) || !Number.isSafeInteger(pgid)) {
      continue;
    }
    processGroupsByPid.set(pid, pgid);
    const siblings = children.get(ppid);
    if (siblings) siblings.push(pid);
    else children.set(ppid, [pid]);
  }

  const pids = new Set<number>([rootPid]);
  const pending = [rootPid];
  for (let index = 0; index < pending.length; index += 1) {
    const parent = pending[index]!;
    for (const child of children.get(parent) ?? []) {
      if (pids.has(child)) continue;
      pids.add(child);
      pending.push(child);
    }
  }

  // Signal a captured PGID only when its group leader is itself in the exact
  // root subtree. Every captured PID is also signalled directly, preserving
  // authority without ever broadening termination to an unrelated group.
  const processGroups = new Set<number>();
  if (rootOwnsProcessGroup) processGroups.add(rootPid);
  for (const targetPid of pids) {
    const pgid = processGroupsByPid.get(targetPid);
    if (pgid && pids.has(pgid)) processGroups.add(pgid);
  }
  return { pids: [...pids], processGroups: [...processGroups] };
}

function posixTargetsAreAlive(targets: PosixTreeTargets): boolean {
  return targets.processGroups.some(isProcessGroupAlive) || targets.pids.some(isAlive);
}

function signalPosixTargets(targets: PosixTreeTargets, signal: NodeJS.Signals): void {
  for (const pgid of targets.processGroups) {
    if (!isValidExternalPid(pgid)) continue;
    try {
      process.kill(-pgid, signal);
    } catch {
      // An already-dead group is safe to ignore. Direct PID signals below are
      // still required because group-signal failure is not proof of PID exit.
    }
  }
  for (const pid of targets.pids) {
    if (!isValidExternalPid(pid)) continue;
    try {
      process.kill(pid, signal);
    } catch {
    }
  }
}

class WindowsTreeExitError extends Error {}

function taskkillTree(pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const killer = spawn("taskkill.exe", ["/pid", String(pid), "/t", "/f"], {
      env: scrubbedProbeEnv(),
      stdio: "ignore",
      windowsHide: true,
    });
    let settled = false;
    const settle = (result: "resolve" | "reject", error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result === "resolve") resolve();
      else reject(error);
    };
    const timer = setTimeout(() => {
      killer.kill();
      settle("reject", new Error(`Windows process-tree termination timed out after ${TASKKILL_WAIT_MS}ms`));
    }, TASKKILL_WAIT_MS);
    timer.unref?.();
    killer.once("error", (error) => {
      settle("reject", new Error(`failed to launch Windows process-tree termination: ${error.message}`));
    });
    killer.once("close", (code, signal) => {
      if (code === 0) {
        settle("resolve");
        return;
      }
      settle(
        "reject",
        new WindowsTreeExitError(`Windows process-tree termination failed (exit=${String(code)}, signal=${String(signal)})`),
      );
    });
  });
}

async function killWindowsProcessTree(pid: number): Promise<void> {
  const completion = windowsProcesses.get(pid);
  if (!isAlive(pid) && !completion) return;
  // A single /T /F call snapshots and terminates the complete tree while the
  // wrapper pid is still alive. Killing the wrapper first would orphan the
  // actual runtime and make a later tree walk unable to discover it. Windows
  // has no safe recursive graceful-signal primitive, so start this immediately;
  // the controller separately owns the public force deadline.
  let terminationError: WindowsTreeExitError | undefined;
  if (isAlive(pid)) {
    try {
      await taskkillTree(pid);
    } catch (error) {
      if (!(error instanceof WindowsTreeExitError)) throw error;
      terminationError = error;
    }
  }
  const deadline = Date.now() + FORCE_EXIT_WAIT_MS;
  while ((isAlive(pid) || completion?.closed === false) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  if (isAlive(pid)) throw terminationError ?? new Error(`Windows process tree ${pid} remained alive after taskkill completed`);
  if (completion?.closed === false) throw new Error(`Windows process tree ${pid} did not close within ${FORCE_EXIT_WAIT_MS}ms`);
}

/**
 * Terminate `pid` and its descendants: POSIX process-group signals with force
 * escalation after `graceMs`, or immediate Windows job-supervisor teardown.
 * Owned Windows supervisors must also close their process and stdio handles.
 */
export async function killProcessTree(
  pid: number,
  opts?: { graceMs?: number },
): Promise<void> {
  if (!isValidExternalPid(pid)) return;
  if (!isPosix) {
    await killWindowsProcessTree(pid);
    return;
  }

  const rootOwnsProcessGroup = isProcessGroupAlive(pid);
  if (!rootOwnsProcessGroup && !isAlive(pid)) return;

  // Capture descendants before TERM can make the root exit and reparent an
  // escaped MCP subgroup. The snapshot remains the sole termination authority
  // through force escalation; no later global process-table scan is used.
  const targets = capturePosixTreeTargets(pid, rootOwnsProcessGroup);
  const targetIsAlive = () => posixTargetsAreAlive(targets);

  const graceMs = opts?.graceMs ?? DEFAULT_GRACE_MS;
  signalPosixTargets(targets, "SIGTERM");

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!targetIsAlive()) return;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }

  if (targetIsAlive()) {
    signalPosixTargets(targets, "SIGKILL");
    const forceDeadline = Date.now() + FORCE_EXIT_WAIT_MS;
    while (targetIsAlive() && Date.now() < forceDeadline) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    if (targetIsAlive()) throw new Error(`POSIX process tree ${pid} remained alive after SIGKILL`);
  }
}

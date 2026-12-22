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
import { createServer, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { win32 } from "node:path";
import { assertSafeWindowsShellArgs, quoteWindowsShimCommand, scrubAgentSpawnEnv, scrubbedProbeEnv } from "./probe.js";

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
const WINDOWS_JOB_NODE_ENV = "ALOOK_WINDOWS_JOB_NODE";
const WINDOWS_JOB_PAYLOAD_ENV = "ALOOK_WINDOWS_JOB_PAYLOAD";
const WINDOWS_JOB_RUNNER_ENV = "ALOOK_WINDOWS_JOB_RUNNER";
const WINDOWS_JOB_STDIN_PIPE_ENV = "ALOOK_WINDOWS_JOB_STDIN_PIPE";
const WINDOWS_JOB_TRACE_ENV = "ALOOK_WINDOWS_JOB_TRACE";
const WINDOWS_JOB_ENV_COUNT_ENV = "ALOOK_WINDOWS_JOB_ENV_COUNT";
const WINDOWS_JOB_ENV_CHUNK_PREFIX = "ALOOK_WINDOWS_JOB_ENV_CHUNK_";
const WINDOWS_JOB_ENV_CHUNK_SIZE = 16_384;
const WINDOWS_JOB_PRIVATE_ENV = /^ALOOK_WINDOWS_JOB_(?:NODE|PAYLOAD|RUNNER|STDIN_PIPE|TRACE|ENV_COUNT|ENV_CHUNK_[0-9]+)$/i;

function copyWindowsEnvironment(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = Object.create(null);
  for (const key in input) {
    if (WINDOWS_JOB_PRIVATE_ENV.test(key)) continue;
    const value = input[key];
    if (value === undefined) continue;
    const text = `${value}`;
    if (key.includes("\0") || text.includes("\0")) {
      throw Object.assign(new TypeError("Environment keys and values must not contain null bytes"), { code: "ERR_INVALID_ARG_VALUE" });
    }
    result[key] = text;
  }
  return result;
}

// The tracked Windows child is a PowerShell supervisor that owns a kill-on-close
// Job Object. It creates the inner Node process suspended, gives it the
// supervisor's raw output handles, assigns it to the job, and only then
// resumes it. Every descendant inherits the job, so the kernel retains tree
// authority after a `.cmd` shell or runtime root exits. Persistent protocol
// stdin uses a dedicated named pipe: PowerShell must not own that pipe because
// its host can block while probing stdin before it runs the bootstrap.
const WINDOWS_JOB_RUNNER = String.raw`
const traceDirectory = process.env.ALOOK_WINDOWS_JOB_TRACE;
const mark = (stage, childPid) => {
  if (!traceDirectory) return;
  try {
    const nanoseconds = process.hrtime.bigint().toString();
    const { writeFileSync, renameSync } = require('node:fs');
    const { join } = require('node:path');
    const path = join(traceDirectory, stage + '.json');
    writeFileSync(path + '.tmp', JSON.stringify({ stage, pid: process.pid, childPid, clock: 'node-hrtime', nanoseconds, node: process.version, platform: process.platform, arch: process.arch }));
    renameSync(path + '.tmp', path);
  } catch {}
};
mark('runner-enter');
const { spawn } = require('node:child_process');
const { connect } = require('node:net');
const p = JSON.parse(Buffer.from(process.env.ALOOK_WINDOWS_JOB_PAYLOAD, 'base64').toString('utf8'));
const pipe = process.env.ALOOK_WINDOWS_JOB_STDIN_PIPE;
const privateEnvironment = ${WINDOWS_JOB_PRIVATE_ENV};
const targetEnv = (() => {
  try {
    const countText = process.env.${WINDOWS_JOB_ENV_COUNT_ENV};
    if (!/^[1-9][0-9]*$/.test(countText ?? '')) throw new Error();
    const count = Number(countText);
    if (!Number.isSafeInteger(count) || count < 1) throw new Error();
    const chunks = [];
    for (let index = 0; index < count; index++) {
      const value = process.env['${WINDOWS_JOB_ENV_CHUNK_PREFIX}' + index];
      if (typeof value !== 'string' || value.length < 1 || value.length > ${WINDOWS_JOB_ENV_CHUNK_SIZE} || (index < count - 1 && value.length !== ${WINDOWS_JOB_ENV_CHUNK_SIZE})) throw new Error();
      chunks.push(value);
    }
    const encoded = chunks.join('');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) throw new Error();
    const { TextDecoder } = require('node:util');
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
    const result = Object.create(null);
    for (const [key, value] of Object.entries(input)) {
      if (typeof value !== 'string' || key.includes('\0') || value.includes('\0') || privateEnvironment.test(key)) throw new Error();
      result[key] = value;
    }
    return result;
  } catch {
    throw new Error('Invalid Windows target environment');
  }
})();
for (const key of Object.keys(process.env)) if (privateEnvironment.test(key)) delete process.env[key];
const run = stdin => {
  const c = spawn(p.command, p.args, { cwd: p.cwd, env: targetEnv, shell: p.shell, stdio: [stdin, 'inherit', 'inherit'], windowsHide: true });
  c.once('spawn', () => { mark('target-spawn', c.pid); if (stdin !== 'ignore') stdin.unref() });
  c.once('error', e => { console.error(e); process.exitCode = 1 });
  c.once('exit', (code, signal) => { process.exitCode = signal ? 1 : (code ?? 1) });
};
if (pipe) {
  const input = connect(pipe);
  input.once('connect', () => run(input));
  input.once('error', e => { console.error(e); process.exitCode = 1 });
} else run('ignore');
`;

const WINDOWS_JOB_BOOTSTRAP = String.raw`
$ErrorActionPreference = "Stop"
$traceDirectory = $env:ALOOK_WINDOWS_JOB_TRACE
if ($traceDirectory) {
  try {
    $ticks = [Diagnostics.Stopwatch]::GetTimestamp().ToString([Globalization.CultureInfo]::InvariantCulture)
    $frequency = [Diagnostics.Stopwatch]::Frequency.ToString([Globalization.CultureInfo]::InvariantCulture)
    $highResolution = [Diagnostics.Stopwatch]::IsHighResolution.ToString().ToLowerInvariant()
    $path = [IO.Path]::Combine($traceDirectory, 'ps-enter.json')
    $record = '{"stage":"ps-enter","pid":' + $PID + ',"clock":"windows-qpc-stopwatch","ticks":"' + $ticks + '","frequency":"' + $frequency + '","highResolution":' + $highResolution + '}'
    [IO.File]::WriteAllText($path + '.tmp', $record)
    [IO.File]::Move($path + '.tmp', $path)
  } catch {}
}
$jobEnvironment = @{}
foreach ($entry in [Environment]::GetEnvironmentVariables().GetEnumerator()) {
  if ([regex]::IsMatch([string]$entry.Key, '${WINDOWS_JOB_PRIVATE_ENV.source}', [Text.RegularExpressions.RegexOptions]::IgnoreCase)) {
    $jobEnvironment[[string]$entry.Key] = [string]$entry.Value
    [Environment]::SetEnvironmentVariable([string]$entry.Key, $null)
  }
}
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class AlookAgentJob {
  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentProcessId();

  public static void Mark(string directory, string stage, uint childPid, long capturedTicks) {
    if (String.IsNullOrEmpty(directory)) return;
    try {
      long ticks = capturedTicks == 0 ? System.Diagnostics.Stopwatch.GetTimestamp() : capturedTicks;
      var culture = System.Globalization.CultureInfo.InvariantCulture;
      string path = System.IO.Path.Combine(directory, stage + ".json");
      string record = "{\"stage\":\"" + stage + "\",\"pid\":" + GetCurrentProcessId().ToString(culture)
        + ",\"childPid\":" + childPid.ToString(culture) + ",\"clock\":\"windows-qpc-stopwatch\",\"ticks\":\"" + ticks.ToString(culture)
        + "\",\"frequency\":\"" + System.Diagnostics.Stopwatch.Frequency.ToString(culture)
        + "\",\"highResolution\":" + System.Diagnostics.Stopwatch.IsHighResolution.ToString().ToLowerInvariant() + "}";
      System.IO.File.WriteAllText(path + ".tmp", record);
      System.IO.File.Move(path + ".tmp", path);
    } catch {}
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct BasicLimits {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct IoCounters {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct ExtendedLimits {
    public BasicLimits BasicLimitInformation;
    public IoCounters IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct BasicAccountingInformation {
    public long TotalUserTime;
    public long TotalKernelTime;
    public long ThisPeriodTotalUserTime;
    public long ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount;
    public uint TotalProcesses;
    public uint ActiveProcesses;
    public uint TotalTerminatedProcesses;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct StartupInfo {
    public uint Size;
    public IntPtr Reserved;
    public IntPtr Desktop;
    public IntPtr Title;
    public uint X;
    public uint Y;
    public uint XSize;
    public uint YSize;
    public uint XCountChars;
    public uint YCountChars;
    public uint FillAttribute;
    public uint Flags;
    public ushort ShowWindow;
    public ushort Reserved2Size;
    public IntPtr Reserved2;
    public IntPtr StdInput;
    public IntPtr StdOutput;
    public IntPtr StdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct ProcessInformation {
    public IntPtr Process;
    public IntPtr Thread;
    public uint ProcessId;
    public uint ThreadId;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateJobObject(IntPtr attributes, string name);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetInformationJobObject(
    IntPtr job,
    int informationClass,
    ref ExtendedLimits information,
    uint informationLength
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool QueryInformationJobObject(
    IntPtr job,
    int informationClass,
    ref BasicAccountingInformation information,
    uint informationLength,
    IntPtr returnLength
  );

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CreateProcessW(
    string applicationName,
    StringBuilder commandLine,
    IntPtr processAttributes,
    IntPtr threadAttributes,
    bool inheritHandles,
    uint creationFlags,
    IntPtr environment,
    string currentDirectory,
    ref StartupInfo startupInfo,
    out ProcessInformation processInformation
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr GetStdHandle(int standardHandle);

  [DllImport("kernel32.dll")]
  private static extern IntPtr GetCurrentProcess();

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool DuplicateHandle(
    IntPtr sourceProcess,
    IntPtr sourceHandle,
    IntPtr targetProcess,
    out IntPtr targetHandle,
    uint desiredAccess,
    bool inheritHandle,
    uint options
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint ResumeThread(IntPtr thread);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateProcess(IntPtr process, uint exitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr handle);

  private static IntPtr CreateKillOnCloseJob() {
    const uint KillOnJobClose = 0x00002000;
    const int ExtendedLimitInformation = 9;
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObject failed");
    var limits = new ExtendedLimits();
    limits.BasicLimitInformation.LimitFlags = KillOnJobClose;
    if (!SetInformationJobObject(job, ExtendedLimitInformation, ref limits, (uint)Marshal.SizeOf(limits))) {
      int error = Marshal.GetLastWin32Error();
      CloseHandle(job);
      throw new Win32Exception(error, "SetInformationJobObject failed");
    }
    return job;
  }

  private static string QuoteArgument(string value) {
    if (value.Length == 0) return "\"\"";
    if (value.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return value;
    var quoted = new StringBuilder("\"");
    int backslashes = 0;
    foreach (char character in value) {
      if (character == '\\') {
        backslashes++;
      } else if (character == '"') {
        quoted.Append('\\', backslashes * 2 + 1);
        quoted.Append('"');
        backslashes = 0;
      } else {
        quoted.Append('\\', backslashes);
        quoted.Append(character);
        backslashes = 0;
      }
    }
    quoted.Append('\\', backslashes * 2);
    quoted.Append('"');
    return quoted.ToString();
  }

  private static IntPtr DuplicateStandardHandle(int standardHandle) {
    const uint DuplicateSameAccess = 0x00000002;
    IntPtr source = GetStdHandle(standardHandle);
    if (source == IntPtr.Zero || source == new IntPtr(-1))
      throw new Win32Exception(Marshal.GetLastWin32Error(), "GetStdHandle failed");
    IntPtr current = GetCurrentProcess();
    IntPtr duplicate;
    if (!DuplicateHandle(
      current,
      source,
      current,
      out duplicate,
      0,
      true,
      DuplicateSameAccess
    )) throw new Win32Exception(Marshal.GetLastWin32Error(), "DuplicateHandle failed");
    return duplicate;
  }

  private static void TerminateAndDrainJob(IntPtr job) {
    const int BasicAccounting = 1;
    if (!TerminateJobObject(job, 1))
      throw new Win32Exception(Marshal.GetLastWin32Error(), "TerminateJobObject failed");
    DateTime deadline = DateTime.UtcNow.AddSeconds(5);
    while (true) {
      var accounting = new BasicAccountingInformation();
      if (!QueryInformationJobObject(
        job,
        BasicAccounting,
        ref accounting,
        (uint)Marshal.SizeOf(accounting),
        IntPtr.Zero
      )) throw new Win32Exception(Marshal.GetLastWin32Error(), "QueryInformationJobObject failed");
      if (accounting.ActiveProcesses == 0) return;
      if (DateTime.UtcNow >= deadline)
        throw new TimeoutException("Windows process job did not drain within 5000ms");
      Thread.Sleep(10);
    }
  }

  public static int RunNode(string nodePath, string runner, string traceDirectory) {
    const uint CreateSuspended = 0x00000004;
    const uint StartfUseStdHandles = 0x00000100;
    const uint Infinite = 0xffffffff;
    const uint WaitFailed = 0xffffffff;
    IntPtr stdInput = DuplicateStandardHandle(-10);
    IntPtr stdOutput = IntPtr.Zero;
    IntPtr stdError = IntPtr.Zero;
    IntPtr job = IntPtr.Zero;
    var startup = new StartupInfo();
    startup.Size = (uint)Marshal.SizeOf(startup);
    startup.Flags = StartfUseStdHandles;
    var commandLine = new StringBuilder(
      QuoteArgument(nodePath) + " -e " + QuoteArgument(runner)
    );
    ProcessInformation child;
    try {
      stdOutput = DuplicateStandardHandle(-11);
      stdError = DuplicateStandardHandle(-12);
      startup.StdInput = stdInput;
      startup.StdOutput = stdOutput;
      startup.StdError = stdError;
      job = CreateKillOnCloseJob();
      if (!CreateProcessW(
        nodePath,
        commandLine,
        IntPtr.Zero,
        IntPtr.Zero,
        true,
        CreateSuspended,
        IntPtr.Zero,
        null,
        ref startup,
        out child
      )) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcessW failed");
      bool assigned = false;
      try {
        long createdTicks = String.IsNullOrEmpty(traceDirectory) ? 0 : System.Diagnostics.Stopwatch.GetTimestamp();
        if (!AssignProcessToJobObject(job, child.Process))
          throw new Win32Exception(Marshal.GetLastWin32Error(), "AssignProcessToJobObject failed");
        assigned = true;
        Mark(traceDirectory, "native-created", child.ProcessId, createdTicks);
        if (ResumeThread(child.Thread) == uint.MaxValue)
          throw new Win32Exception(Marshal.GetLastWin32Error(), "ResumeThread failed");
        Mark(traceDirectory, "native-resumed", child.ProcessId, 0);
        if (WaitForSingleObject(child.Process, Infinite) == WaitFailed)
          throw new Win32Exception(Marshal.GetLastWin32Error(), "WaitForSingleObject failed");
        uint exitCode;
        if (!GetExitCodeProcess(child.Process, out exitCode))
          throw new Win32Exception(Marshal.GetLastWin32Error(), "GetExitCodeProcess failed");
        if (!CloseHandle(child.Thread))
          throw new Win32Exception(Marshal.GetLastWin32Error(), "CloseHandle child thread failed");
        child.Thread = IntPtr.Zero;
        if (!CloseHandle(child.Process))
          throw new Win32Exception(Marshal.GetLastWin32Error(), "CloseHandle child process failed");
        child.Process = IntPtr.Zero;
        TerminateAndDrainJob(job);
        return unchecked((int)exitCode);
      } catch {
        if (!assigned && child.Process != IntPtr.Zero) TerminateProcess(child.Process, 1);
        throw;
      } finally {
        if (child.Thread != IntPtr.Zero) CloseHandle(child.Thread);
        if (child.Process != IntPtr.Zero) CloseHandle(child.Process);
      }
    } finally {
      if (job != IntPtr.Zero) CloseHandle(job);
      if (stdError != IntPtr.Zero) CloseHandle(stdError);
      if (stdOutput != IntPtr.Zero) CloseHandle(stdOutput);
      CloseHandle(stdInput);
    }
  }
}
"@
[AlookAgentJob]::Mark($traceDirectory, 'add-type-ready', 0, 0)
foreach ($entry in $jobEnvironment.GetEnumerator()) {
  [Environment]::SetEnvironmentVariable([string]$entry.Key, [string]$entry.Value)
}
$exitCode = [AlookAgentJob]::RunNode($env:ALOOK_WINDOWS_JOB_NODE, $env:ALOOK_WINDOWS_JOB_RUNNER, $traceDirectory)
exit $exitCode
`;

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
export function buildWindowsSupervisorBaseEnv(parentEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return copyWindowsEnvironment(scrubbedProbeEnv(undefined, parentEnv));
}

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
          socket.once("error", () => stdinProxy.destroy());
          stdinProxy.pipe(socket);
        })
      : undefined;
    stdinProxy?.once("close", () => {
      if (!stdinProxy.writableFinished) stdinSocket?.destroy();
    });
    stdinServer?.once("error", () => stdinProxy?.destroy());
    if (stdinPipe) stdinServer?.listen(stdinPipe);
    const env: NodeJS.ProcessEnv = {
      ...environment,
      [WINDOWS_JOB_NODE_ENV]: process.execPath,
      [WINDOWS_JOB_PAYLOAD_ENV]: payload,
      [WINDOWS_JOB_RUNNER_ENV]: WINDOWS_JOB_RUNNER,
      [WINDOWS_JOB_TRACE_ENV]: opts.traceDirectory,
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
      throw error;
    }
    if (stdinProxy) Object.defineProperty(proc, "stdin", { value: stdinProxy });
    const closeStdinBridge = () => {
      if (stdinServer?.listening) stdinServer.close();
      stdinSocket?.destroy();
      stdinProxy?.destroy();
    };
    proc.once("error", closeStdinBridge);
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
    proc = spawn(command, args, {
      cwd: opts.cwd,
      // stdout/stderr always piped (we read stream-json/JSON-RPC); stdin defaults
      // to pipe for persistent transports. See AgentSpawnOptions.stdin.
      stdio: [opts.stdin ?? "pipe", "pipe", "pipe"],
      env: childEnv,
      shell: false,
      detached: isPosix,
    });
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

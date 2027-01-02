import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { readEnvValueCaseInsensitive, scrubbedProbeEnv } from "./probe.js";

export const WINDOWS_JOB_NODE_ENV = "ALOOK_WINDOWS_JOB_NODE";
export const WINDOWS_JOB_PAYLOAD_ENV = "ALOOK_WINDOWS_JOB_PAYLOAD";
export const WINDOWS_JOB_RUNNER_ENV = "ALOOK_WINDOWS_JOB_RUNNER";
export const WINDOWS_JOB_STDIN_PIPE_ENV = "ALOOK_WINDOWS_JOB_STDIN_PIPE";
export const WINDOWS_JOB_TRACE_ENV = "ALOOK_WINDOWS_JOB_TRACE";
export const WINDOWS_JOB_ASSEMBLY_ENV = "ALOOK_WINDOWS_JOB_ASSEMBLY";
export const WINDOWS_JOB_ENV_COUNT_ENV = "ALOOK_WINDOWS_JOB_ENV_COUNT";
export const WINDOWS_JOB_ENV_CHUNK_PREFIX = "ALOOK_WINDOWS_JOB_ENV_CHUNK_";
export const WINDOWS_JOB_ENV_CHUNK_SIZE = 16_384;
export const WINDOWS_RUNNER_SPAWN_ERROR_PREFIX = "__ALOOK_SPAWN_ERROR__ ";
const WINDOWS_JOB_PRIVATE_ENV =
  /^ALOOK_WINDOWS_JOB_(?:NODE|PAYLOAD|RUNNER|STDIN_PIPE|TRACE|ASSEMBLY|ENV_COUNT|ENV_CHUNK_[0-9]+)$/i;

export function copyWindowsEnvironment(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = Object.create(null);
  for (const key in input) {
    if (WINDOWS_JOB_PRIVATE_ENV.test(key)) continue;
    const value = input[key];
    if (value === undefined) continue;
    const text = `${value}`;
    if (key.includes("\0") || text.includes("\0")) {
      throw Object.assign(
        new TypeError("Environment keys and values must not contain null bytes"),
        { code: "ERR_INVALID_ARG_VALUE" },
      );
    }
    result[key] = text;
  }
  return result;
}

export function buildWindowsSupervisorBaseEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return copyWindowsEnvironment(scrubbedProbeEnv(undefined, parentEnv));
}

// The tracked Windows child is a PowerShell supervisor that owns a kill-on-close
// Job Object. It creates the inner Node process suspended, gives it the
// supervisor's raw output handles, assigns it to the job, and only then
// resumes it. Every descendant inherits the job, so the kernel retains tree
// authority after a `.cmd` shell or runtime root exits. Persistent protocol
// stdin uses a dedicated named pipe: PowerShell must not own that pipe because
// its host can block while probing stdin before it runs the bootstrap.
export const WINDOWS_JOB_RUNNER = String.raw`
const traceDirectory = process.env.ALOOK_WINDOWS_JOB_TRACE;
const mark = (stage, childPid) => {
  if (!traceDirectory) return;
  try {
    const nanoseconds = process.hrtime.bigint().toString();
    const { writeFileSync, renameSync } = require('node:fs');
    const { join } = require('node:path');
    const path = join(traceDirectory, stage + '.json');
    const record = {
      stage,
      pid: process.pid,
      childPid,
      clock: 'node-hrtime',
      nanoseconds,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    };
    writeFileSync(path + '.tmp', JSON.stringify(record));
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
      const tooShort = typeof value !== 'string' || value.length < 1;
      const badLen = !tooShort && (
        value.length > ${WINDOWS_JOB_ENV_CHUNK_SIZE}
        || (index < count - 1 && value.length !== ${WINDOWS_JOB_ENV_CHUNK_SIZE})
      );
      if (tooShort || badLen) throw new Error();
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
      const invalid = typeof value !== 'string'
        || key.includes('\0')
        || value.includes('\0')
        || privateEnvironment.test(key);
      if (invalid) throw new Error();
      result[key] = value;
    }
    return result;
  } catch {
    throw new Error('Invalid Windows target environment');
  }
})();
for (const key of Object.keys(process.env)) {
  if (privateEnvironment.test(key)) delete process.env[key];
}
const reportSpawnError = (e) => {
  const { statSync, accessSync, constants: fsConstants } = require('node:fs');
  const rawCode = typeof e?.code === 'string' ? e.code.trim().toUpperCase() : '';
  const errno = /^[A-Z0-9_]{1,32}$/.test(rawCode) ? rawCode : '';
  let stage = 'target_binary';
  try {
    const st = statSync(p.cwd);
    if (!st.isDirectory()) stage = 'cwd';
    else accessSync(p.cwd, fsConstants.R_OK);
  } catch {
    stage = 'cwd';
  }
  console.error('${WINDOWS_RUNNER_SPAWN_ERROR_PREFIX}' + JSON.stringify(errno ? { stage, errno } : { stage }));
  console.error(e);
  process.exitCode = 1;
};
const run = (stdin) => {
  let c;
  try {
    c = spawn(p.command, p.args, {
      cwd: p.cwd,
      env: targetEnv,
      shell: p.shell,
      stdio: [stdin, 'inherit', 'inherit'],
      windowsHide: true,
    });
  } catch (e) {
    if (stdin !== 'ignore') stdin.destroy();
    reportSpawnError(e);
    return;
  }
  c.once('spawn', () => {
    mark('target-spawn', c.pid);
    if (stdin !== 'ignore') stdin.unref();
  });
  c.once('error', (e) => {
    if (stdin !== 'ignore') stdin.destroy();
    reportSpawnError(e);
  });
  c.once('exit', (code, signal) => {
    process.exitCode = signal ? 1 : (code ?? 1);
  });
};
if (pipe) {
  const input = connect(pipe);
  input.once('connect', () => run(input));
  input.once('error', (e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else {
  run('ignore');
}
`;

const WINDOWS_JOB_CSHARP_SOURCE = String.raw`using System;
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
      long ticks = capturedTicks == 0
        ? System.Diagnostics.Stopwatch.GetTimestamp()
        : capturedTicks;
      var culture = System.Globalization.CultureInfo.InvariantCulture;
      string path = System.IO.Path.Combine(directory, stage + ".json");
      string hiRes = System.Diagnostics.Stopwatch.IsHighResolution.ToString().ToLowerInvariant();
      string record = "{\"stage\":\"" + stage + "\",\"pid\":"
        + GetCurrentProcessId().ToString(culture)
        + ",\"childPid\":" + childPid.ToString(culture)
        + ",\"clock\":\"windows-qpc-stopwatch\",\"ticks\":\"" + ticks.ToString(culture)
        + "\",\"frequency\":\"" + System.Diagnostics.Stopwatch.Frequency.ToString(culture)
        + "\",\"highResolution\":" + hiRes + "}";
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
    if (job == IntPtr.Zero) {
      throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObject failed");
    }
    var limits = new ExtendedLimits();
    limits.BasicLimitInformation.LimitFlags = KillOnJobClose;
    uint size = (uint)Marshal.SizeOf(limits);
    if (!SetInformationJobObject(job, ExtendedLimitInformation, ref limits, size)) {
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
    if (source == IntPtr.Zero || source == new IntPtr(-1)) {
      throw new Win32Exception(Marshal.GetLastWin32Error(), "GetStdHandle failed");
    }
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
    )) {
      throw new Win32Exception(Marshal.GetLastWin32Error(), "DuplicateHandle failed");
    }
    return duplicate;
  }

  private static void TerminateAndDrainJob(IntPtr job) {
    const int BasicAccounting = 1;
    if (!TerminateJobObject(job, 1)) {
      throw new Win32Exception(Marshal.GetLastWin32Error(), "TerminateJobObject failed");
    }
    DateTime deadline = DateTime.UtcNow.AddSeconds(5);
    while (true) {
      var accounting = new BasicAccountingInformation();
      if (!QueryInformationJobObject(
        job,
        BasicAccounting,
        ref accounting,
        (uint)Marshal.SizeOf(accounting),
        IntPtr.Zero
      )) {
        throw new Win32Exception(Marshal.GetLastWin32Error(), "QueryInformationJobObject failed");
      }
      if (accounting.ActiveProcesses == 0) return;
      if (DateTime.UtcNow >= deadline) {
        throw new TimeoutException("Windows process job did not drain within 5000ms");
      }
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
      )) {
        throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcessW failed");
      }
      bool assigned = false;
      try {
        long createdTicks = String.IsNullOrEmpty(traceDirectory)
          ? 0
          : System.Diagnostics.Stopwatch.GetTimestamp();
        if (!AssignProcessToJobObject(job, child.Process)) {
          throw new Win32Exception(Marshal.GetLastWin32Error(), "AssignProcessToJobObject failed");
        }
        assigned = true;
        Mark(traceDirectory, "native-created", child.ProcessId, createdTicks);
        if (ResumeThread(child.Thread) == uint.MaxValue) {
          throw new Win32Exception(Marshal.GetLastWin32Error(), "ResumeThread failed");
        }
        Mark(traceDirectory, "native-resumed", child.ProcessId, 0);
        if (WaitForSingleObject(child.Process, Infinite) == WaitFailed) {
          throw new Win32Exception(Marshal.GetLastWin32Error(), "WaitForSingleObject failed");
        }
        uint exitCode;
        if (!GetExitCodeProcess(child.Process, out exitCode)) {
          throw new Win32Exception(Marshal.GetLastWin32Error(), "GetExitCodeProcess failed");
        }
        if (!CloseHandle(child.Thread)) {
          throw new Win32Exception(Marshal.GetLastWin32Error(), "CloseHandle child thread failed");
        }
        child.Thread = IntPtr.Zero;
        if (!CloseHandle(child.Process)) {
          throw new Win32Exception(Marshal.GetLastWin32Error(), "CloseHandle child process failed");
        }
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
}`;

export const WINDOWS_JOB_BOOTSTRAP = String.raw`
$ErrorActionPreference = "Stop"
$traceDirectory = $env:ALOOK_WINDOWS_JOB_TRACE
if ($traceDirectory) {
  try {
    $culture = [Globalization.CultureInfo]::InvariantCulture
    $ticks = [Diagnostics.Stopwatch]::GetTimestamp().ToString($culture)
    $frequency = [Diagnostics.Stopwatch]::Frequency.ToString($culture)
    $highResolution = [Diagnostics.Stopwatch]::IsHighResolution.ToString().ToLowerInvariant()
    $path = [IO.Path]::Combine($traceDirectory, 'ps-enter.json')
    $record = '{"stage":"ps-enter","pid":' + $PID +
      ',"clock":"windows-qpc-stopwatch","ticks":"' + $ticks +
      '","frequency":"' + $frequency +
      '","highResolution":' + $highResolution + '}'
    [IO.File]::WriteAllText($path + '.tmp', $record)
    [IO.File]::Move($path + '.tmp', $path)
  } catch {}
}
$jobEnvironment = @{}
$privatePattern = '${WINDOWS_JOB_PRIVATE_ENV.source}'
$ignoreCase = [Text.RegularExpressions.RegexOptions]::IgnoreCase
foreach ($entry in [Environment]::GetEnvironmentVariables().GetEnumerator()) {
  if ([regex]::IsMatch([string]$entry.Key, $privatePattern, $ignoreCase)) {
    $jobEnvironment[[string]$entry.Key] = [string]$entry.Value
    [Environment]::SetEnvironmentVariable([string]$entry.Key, $null)
  }
}
$jobSource = @"
${WINDOWS_JOB_CSHARP_SOURCE}
"@
$assemblyPath = $jobEnvironment['${WINDOWS_JOB_ASSEMBLY_ENV}']
$jobEnvironment.Remove('${WINDOWS_JOB_ASSEMBLY_ENV}')
$loaded = $false
if ($assemblyPath) {
  try {
    $sidType = [Security.Principal.SecurityIdentifier]
    $allowedSids = @($sidType::new('S-1-5-18'), $sidType::new('S-1-5-32-544'))
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
      if ($null -ne $identity.User) {
        $allowedSids += $identity.User
      }
      if ($null -ne $identity.Owner) {
        $allowedSids += $identity.Owner
      }
    } finally {
      $identity.Dispose()
    }
    $creatorOwnerSid = $sidType::new('S-1-3-0')
    $reparse = [IO.FileAttributes]::ReparsePoint
    $fsr = [Security.AccessControl.FileSystemRights]
    $writeMask = [int](
      $fsr::WriteData -bor $fsr::AppendData -bor $fsr::WriteAttributes -bor
      $fsr::WriteExtendedAttributes -bor $fsr::Delete -bor $fsr::DeleteSubdirectoriesAndFiles -bor
      $fsr::ChangePermissions -bor $fsr::TakeOwnership
    ) -bor 0x50000000
    $isSafeAcl = {
      param($acl)
      if ($null -eq $acl) {
        return $false
      }
      $owner = $acl.GetOwner($sidType)
      if (($null -eq $owner) -or -not ($allowedSids -contains $owner)) {
        return $false
      }
      $rules = $acl.GetAccessRules($true, $true, $sidType)
      if ($null -eq $rules -or $rules.Count -eq 0) {
        return $false
      }
      foreach ($rule in $rules) {
        if ($rule.AccessControlType -ne 'Allow') {
          continue
        }
        $ref = $rule.IdentityReference
        if (($allowedSids -contains $ref) -or ($ref -eq $creatorOwnerSid)) {
          continue
        }
        if (([int]$rule.FileSystemRights -band $writeMask) -ne 0) {
          return $false
        }
      }
      return $true
    }
    $isSafeDir = {
      param([string]$dirPath)
      if (([IO.File]::GetAttributes($dirPath) -band $reparse) -ne 0) {
        return $false
      }
      return (& $isSafeAcl ([IO.Directory]::GetAccessControl($dirPath)))
    }
    $tryLoadAssembly = {
      param([string]$filePath)
      if (-not [IO.File]::Exists($filePath)) {
        return 'missing'
      }
      try {
        if (([IO.File]::GetAttributes($filePath) -band $reparse) -ne 0) {
          return 'unsafe'
        }
        $stream = [IO.FileStream]::new(
          $filePath,
          [IO.FileMode]::Open,
          [IO.FileAccess]::Read,
          [IO.FileShare]'Read, Delete'
        )
        try {
          if (-not (& $isSafeAcl $stream.GetAccessControl())) {
            return 'unsafe'
          }
          $ms = [IO.MemoryStream]::new()
          try {
            $stream.CopyTo($ms)
            [byte[]]$bytes = $ms.ToArray()
          } finally {
            $ms.Dispose()
          }
        } finally {
          $stream.Dispose()
        }
        if ($null -eq $bytes -or $bytes.Length -eq 0) {
          return 'invalid'
        }
        if (('AlookAgentJob' -as [type]) -eq $null) {
          [void][Reflection.Assembly]::Load($bytes)
        }
        if (('AlookAgentJob' -as [type]) -ne $null) {
          return 'loaded'
        }
        return 'invalid'
      } catch {
        if ($_.Exception.GetBaseException() -is [UnauthorizedAccessException]) {
          return 'unsafe'
        }
        return 'invalid'
      }
    }
    $assemblyDir = [IO.Path]::GetDirectoryName($assemblyPath)
    $cacheDir = if ($assemblyDir) { [IO.Path]::GetDirectoryName($assemblyDir) } else { $null }
    $alookDir = if ($cacheDir) { [IO.Path]::GetDirectoryName($cacheDir) } else { $null }
    $localBase = if ($alookDir) { [IO.Path]::GetDirectoryName($alookDir) } else { $null }
    if ($localBase -and $alookDir -and $cacheDir -and $assemblyDir) {
      $dirsSafe = [IO.Directory]::Exists($localBase) -and (& $isSafeDir $localBase)
      $ancestor = [IO.Path]::GetDirectoryName($localBase)
      while ($dirsSafe -and $ancestor) {
        if (([IO.File]::GetAttributes($ancestor) -band $reparse) -ne 0) {
          $dirsSafe = $false
          break
        }
        $ancestor = [IO.Path]::GetDirectoryName($ancestor)
      }
      if ($dirsSafe) {
        foreach ($dir in @($alookDir, $cacheDir, $assemblyDir)) {
          if (-not [IO.Directory]::Exists($dir)) {
            [void][IO.Directory]::CreateDirectory($dir)
          }
          if (-not (& $isSafeDir $dir)) {
            $dirsSafe = $false
            break
          }
        }
      }
      if ($dirsSafe) {
        $canCache = $true
        $replaceExisting = $false
        $status = & $tryLoadAssembly $assemblyPath
        if ($status -eq 'loaded') {
          $loaded = $true
        } elseif ($status -eq 'unsafe') {
          $canCache = $false
        } elseif ($status -eq 'invalid') {
          $replaceExisting = $true
        }
        if (-not $loaded -and $canCache) {
          $tmpSuffix = [Guid]::NewGuid().ToString('N').Substring(0, 8)
          $tmpAssembly = "$assemblyPath.$PID.$tmpSuffix.dll"
          try {
            Add-Type -TypeDefinition $jobSource -OutputAssembly $tmpAssembly
            if ((& $tryLoadAssembly $tmpAssembly) -eq 'loaded') {
              $loaded = $true
              $stalePath = $null
              try {
                if ($replaceExisting -and [IO.File]::Exists($assemblyPath)) {
                  $stalePath = "$assemblyPath.stale.$PID.$tmpSuffix"
                  [IO.File]::Move($assemblyPath, $stalePath)
                }
                [IO.File]::Move($tmpAssembly, $assemblyPath)
              } catch {}
              if ($stalePath -and [IO.File]::Exists($stalePath)) {
                try {
                  [IO.File]::Delete($stalePath)
                } catch {}
              }
            }
          } finally {
            if ([IO.File]::Exists($tmpAssembly)) {
              try {
                [IO.File]::Delete($tmpAssembly)
              } catch {}
            }
          }
        }
      }
    }
  } catch {}
}
if (-not $loaded) {
  Add-Type -TypeDefinition $jobSource
}
[AlookAgentJob]::Mark($traceDirectory, 'add-type-ready', 0, 0)
foreach ($entry in $jobEnvironment.GetEnumerator()) {
  [Environment]::SetEnvironmentVariable([string]$entry.Key, [string]$entry.Value)
}
$exitCode = [AlookAgentJob]::RunNode(
  $env:ALOOK_WINDOWS_JOB_NODE,
  $env:ALOOK_WINDOWS_JOB_RUNNER,
  $traceDirectory
)
exit $exitCode
`;

function isSafeWindowsCacheBase(dir: string | undefined): dir is string {
  return Boolean(
    dir
    && /^[A-Za-z]:[\\/]/.test(dir)
    && !/(?:^|[\\/])\.\.(?:$|[\\/])/.test(dir)
    && !dir.includes("\0")
    && !/[\r\n]/.test(dir),
  );
}

function windowsJobAssemblyHash(safeArch: string): string {
  return createHash("sha256")
    .update(WINDOWS_JOB_CSHARP_SOURCE)
    .update("\0")
    .update(safeArch)
    .digest("hex")
    .slice(0, 16);
}

export function resolveWindowsJobAssemblyPath(
  parentEnv: NodeJS.ProcessEnv = process.env,
  arch: string = process.arch,
): string | undefined {
  const localAppData = readEnvValueCaseInsensitive(parentEnv, "LOCALAPPDATA");
  const userProfile = readEnvValueCaseInsensitive(parentEnv, "USERPROFILE");
  const baseDir = isSafeWindowsCacheBase(localAppData)
    ? win32.join(localAppData, "alook", "cache", "win-job")
    : isSafeWindowsCacheBase(userProfile)
      ? win32.join(userProfile, "AppData", "Local", "alook", "cache", "win-job")
      : undefined;
  if (!baseDir) return undefined;
  const safeArch = arch.replace(/[^A-Za-z0-9_-]/g, "") || "unknown";
  const hash = windowsJobAssemblyHash(safeArch);
  return win32.join(baseDir, `alook-agent-job-${hash}-${safeArch}.dll`);
}

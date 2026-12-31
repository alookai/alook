import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { scrubbedProbeEnv } from "./probe.js";
import { asRecord, readEnvCaseInsensitive } from "./utils.js";

const execFileAsync = promisify(execFile);

export const WINDOWS_CREDENTIAL_TIMEOUT_MS = 3_000;
const WINDOWS_CREDENTIAL_MAX_BUFFER = 64 * 1024;

const WINDOWS_DPAPI_UNPROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$rawPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:WIN_DPAPI_PATH_B64))",
  "if (-not [System.IO.File]::Exists($rawPath)) { exit 3 }",
  "Add-Type -AssemblyName System.Security",
  "$bytes = [System.IO.File]::ReadAllBytes($rawPath)",
  "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($plain))",
].join("; ");

const WINDOWS_CRED_READ_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$src = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class AlookWinCredRead {
  private const uint CRED_TYPE_GENERIC = 1;
  private const int ERROR_NOT_FOUND = 1168;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public long LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credentialPtr);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern void CredFree(IntPtr buffer);

  private static string DecodeBlob(IntPtr ptr, uint size) {
    if (ptr == IntPtr.Zero || size == 0) return "";
    byte[] bytes = new byte[size];
    Marshal.Copy(ptr, bytes, 0, (int)size);
    if (size >= 2 && size % 2 == 0) {
      int zeroOdd = 0;
      for (int i = 1; i < bytes.Length; i += 2) {
        if (bytes[i] == 0) zeroOdd++;
      }
      if (zeroOdd >= bytes.Length / 4) {
        return Encoding.Unicode.GetString(bytes).TrimEnd('\0');
      }
    }
    return Encoding.UTF8.GetString(bytes).TrimEnd('\0');
  }

  public static string ReadFirst(string service, string account) {
    string[] targets = string.IsNullOrEmpty(account)
      ? new[] { service }
      : new[] { service, service + ":" + account, account + ":" + service, service + "/" + account };
    foreach (string target in targets) {
      IntPtr ptr;
      if (!CredRead(target, CRED_TYPE_GENERIC, 0, out ptr)) {
        int err = Marshal.GetLastWin32Error();
        if (err == ERROR_NOT_FOUND) continue;
        throw new System.ComponentModel.Win32Exception(err);
      }
      try {
        CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
        if (!string.IsNullOrEmpty(account) && !string.IsNullOrEmpty(cred.UserName)
          && !string.Equals(cred.UserName, account, StringComparison.OrdinalIgnoreCase)) {
          continue;
        }
        return DecodeBlob(cred.CredentialBlob, cred.CredentialBlobSize);
      } finally {
        CredFree(ptr);
      }
    }
    return null;
  }
}
'@
if (('AlookWinCredRead' -as [type]) -eq $null) {
  Add-Type -TypeDefinition $src
}
$secret = [AlookWinCredRead]::ReadFirst($env:WIN_CRED_SERVICE, $env:WIN_CRED_ACCOUNT)
if ($null -eq $secret) { exit 3 }
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::Out.Write($secret)
`;

export function resolveWindowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = readEnvCaseInsensitive(env, "SystemRoot") ?? readEnvCaseInsensitive(env, "WINDIR");
  return systemRoot
    ? win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
}

function isNotFoundExit(error: unknown): boolean {
  const record = asRecord(error);
  return record?.code === 3;
}

export async function readWindowsDpapiFile(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  try {
    await access(filePath, constants.R_OK);
  } catch (error) {
    if (asRecord(error)?.code === "ENOENT") return null;
    throw new Error("Windows DPAPI credential file is inaccessible");
  }
  const powershell = resolveWindowsPowerShellPath(env);
  const childEnv = scrubbedProbeEnv(
    { WIN_DPAPI_PATH_B64: Buffer.from(filePath, "utf8").toString("base64") },
    env,
  );
  try {
    const { stdout } = await execFileAsync(
      powershell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-Command", WINDOWS_DPAPI_UNPROTECT_SCRIPT],
      {
        env: childEnv,
        timeout: WINDOWS_CREDENTIAL_TIMEOUT_MS,
        maxBuffer: WINDOWS_CREDENTIAL_MAX_BUFFER,
        windowsHide: true,
        encoding: "utf8",
      },
    );
    return stdout.trim() || null;
  } catch (error) {
    if (isNotFoundExit(error)) return null;
    throw new Error("Windows DPAPI credential read failed");
  }
}

export async function readWindowsGenericCredential(
  service: string,
  account = "",
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const powershell = resolveWindowsPowerShellPath(env);
  const childEnv = scrubbedProbeEnv(
    { WIN_CRED_SERVICE: service, WIN_CRED_ACCOUNT: account },
    env,
  );
  try {
    const { stdout } = await execFileAsync(
      powershell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-Command", WINDOWS_CRED_READ_SCRIPT],
      {
        env: childEnv,
        timeout: WINDOWS_CREDENTIAL_TIMEOUT_MS,
        maxBuffer: WINDOWS_CREDENTIAL_MAX_BUFFER,
        windowsHide: true,
        encoding: "utf8",
      },
    );
    return stdout.trim() || null;
  } catch (error) {
    if (isNotFoundExit(error)) return null;
    throw new Error("Windows Credential Manager read failed");
  }
}

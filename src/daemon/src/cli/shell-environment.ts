import windowsShellEnvironment from "./windows-shell-environment.json";
import { spawn } from "node:child_process";
import * as path from "node:path";
import { userInfo } from "node:os";
import { readPathEnv, sanitizeChildEnv } from "@alook/shared/child-env";

const MARKER = "__ALOOK_ENV_V1__";
const MAX_BYTES = 1024 * 1024;
const BASE_KEYS = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM", "ZDOTDIR", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "SSH_AUTH_SOCK", "SystemRoot", "WINDIR", "COMSPEC", "USERPROFILE", "USERNAME", "USERDOMAIN", "ALLUSERSPROFILE", "PUBLIC", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"];

export function shellEnvironmentCommand(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const baseline: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (BASE_KEYS.some((allowed) => allowed.toLowerCase() === key.toLowerCase())) baseline[key] = value;
  }
  if (platform === "win32") {
    const root = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
    baseline.Path = path.win32.join(root, "System32");
    const script = windowsShellEnvironment.join("; ");
    return { file: path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], env: baseline };
  }
  baseline.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
  const shell = env.SHELL || userInfo().shell || "/bin/sh";
  if (!path.isAbsolute(shell)) throw new Error("environment_unavailable");
  baseline.SHELL = shell;
  return { file: shell, args: ["-ic", `printf '${MARKER}\\000'; exec /usr/bin/env -0`], argv0: "-" + path.basename(shell), env: baseline };
}

export function parseShellEnvironment(stdout: Buffer, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const marker = Buffer.from(MARKER + (platform === "win32" ? "" : "\0"));
  const offset = stdout.lastIndexOf(marker);
  if (offset < 0) throw new Error("environment_unavailable");
  const data = stdout.subarray(offset + marker.length).toString("utf8");
  const entries: Array<[string, unknown]> = platform === "win32"
    ? Object.entries(JSON.parse(data))
    : data.split("\0").filter(Boolean).map((entry) => {
      const split = entry.indexOf("=");
      if (split <= 0) throw new Error("environment_unavailable");
      return [entry.slice(0, split), entry.slice(split + 1)];
    });
  const result: NodeJS.ProcessEnv = Object.create(null);
  for (const [key, value] of entries) {
    if (!key || /[=\0]/.test(key) || typeof value !== "string" || value.includes("\0")) throw new Error("environment_unavailable");
    result[platform === "win32" ? key.toUpperCase() : key] = value;
  }
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const pathValue = readPathEnv(result);
  if (
    !pathValue
    || !result[platform === "win32" ? "USERPROFILE" : "HOME"]
    || pathValue.split(pathApi.delimiter).some((entry) => !pathApi.isAbsolute(entry.replace(/^"(.*)"$/, "$1")))
  ) {
    throw new Error("environment_unavailable");
  }
  return result;
}

export async function readShellEnvironment(options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; timeoutMs?: number; spawnProcess?: typeof spawn } = {}): Promise<NodeJS.ProcessEnv> {
  const platform = options.platform ?? process.platform;
  const command = shellEnvironmentCommand(options.env ?? process.env, platform);
  return await new Promise((resolve, reject) => {
    const child = (options.spawnProcess ?? spawn)(command.file, command.args, { env: command.env, argv0: command.argv0, detached: platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: "timeout" | "output_limit" | undefined;
    const fail = (cause: "timeout" | "output_limit"): void => {
      if (failure) return;
      failure = cause;
      if (Number.isSafeInteger(child.pid) && (child.pid ?? 0) > 1) {
        const pid = child.pid!;
        if (platform === "win32") {
          const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", env: sanitizeChildEnv(process.env) });
          killer.on("error", () => child.kill());
        } else {
          try { process.kill(-pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
        }
      }
    };
    const timeout = setTimeout(() => fail("timeout"), options.timeoutMs ?? 5000);
    child.stdout.on("data", (data: Buffer) => {
      bytes += data.length;
      if (bytes > MAX_BYTES) fail("output_limit");
      else chunks.push(data);
    });
    child.once("error", () => { clearTimeout(timeout); reject(new Error("environment_unavailable", { cause: failure ?? "child_error" })); });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (failure || code !== 0) { reject(new Error("environment_unavailable", { cause: failure ?? "exit" })); return; }
      try { resolve(parseShellEnvironment(Buffer.concat(chunks), platform)); }
      catch { reject(new Error("environment_unavailable", { cause: "parse" })); }
    });
  });
}

function normalizePathEntryKey(entry: string, platform: NodeJS.Platform): string {
  const unquoted = entry.trim().replace(/^"(.*)"$/, "$1");
  if (platform !== "win32") {
    return unquoted.length > 1 ? unquoted.replace(/\/+$/, "") : unquoted;
  }
  const lowered = unquoted.replace(/\//g, "\\").toLowerCase();
  return /^[a-z]:\\+$/.test(lowered) ? lowered.slice(0, 3) : lowered.replace(/\\+$/, "");
}

function splitPathEntries(raw: string | undefined, delimiter: string): string[] {
  return raw ? raw.split(delimiter).map((part) => part.trim()).filter(Boolean) : [];
}

export function mergeFreshPathIntoEnv(
  targetEnv: NodeJS.ProcessEnv,
  freshEnv: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const delimiter = platform === "win32" ? path.win32.delimiter : path.posix.delimiter;
  const freshEntries = splitPathEntries(readPathEnv(freshEnv), delimiter);
  if (freshEntries.length === 0) return false;

  const existingEntries = splitPathEntries(readPathEnv(targetEnv), delimiter);
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const entry of existingEntries) {
    const key = normalizePathEntryKey(entry, platform);
    if (!key) continue;
    seen.add(key);
    merged.push(entry);
  }
  let added = 0;
  for (const entry of freshEntries) {
    const key = normalizePathEntryKey(entry, platform);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
    added += 1;
  }
  if (added === 0) return false;

  const matchingKeys = Object.keys(targetEnv).filter((key) => key.toUpperCase() === "PATH");
  const canonicalKey = matchingKeys.find((key) => (targetEnv[key]?.length ?? 0) > 0)
    ?? matchingKeys[0]
    ?? (platform === "win32" ? "Path" : "PATH");
  for (const key of matchingKeys) {
    delete targetEnv[key];
  }
  targetEnv[canonicalKey] = merged.join(delimiter);
  return true;
}

interface RefreshPathFromShellOptions {
  targetEnv?: NodeJS.ProcessEnv;
  extraTargetEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  readEnvironment?: typeof readShellEnvironment;
}

export async function refreshProcessPathFromShell(
  options: RefreshPathFromShellOptions = {},
): Promise<boolean> {
  const targetEnv = options.targetEnv ?? process.env;
  const platform = options.platform ?? process.platform;
  try {
    const readEnv = options.readEnvironment ?? readShellEnvironment;
    const freshEnv = await readEnv({
      env: targetEnv,
      platform,
      timeoutMs: options.timeoutMs ?? 5_000,
    });
    const mergedPrimary = mergeFreshPathIntoEnv(targetEnv, freshEnv, platform);
    const mergedExtra = options.extraTargetEnv
      ? mergeFreshPathIntoEnv(options.extraTargetEnv, freshEnv, platform)
      : false;
    return mergedPrimary || mergedExtra;
  } catch {
    return false;
  }
}

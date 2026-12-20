import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import { execFileSync } from "node:child_process";
import { sanitizeChildEnv } from "@alook/shared/child-env";

const FINGERPRINT_DOMAIN_PREFIX = "alook:device-fingerprint:v1:";
const COMMAND_TIMEOUT_MS = 3_000;
const MACOS_UUID_RE = /"IOPlatformUUID"\s*=\s*"([^"]+)"/;
const WINDOWS_GUID_RE = /MachineGuid\s+REG_[A-Z_]+\s+([^\r\n]+)/i;

export interface DeviceFingerprintDeps {
  platform?: NodeJS.Platform;
  readFile?: (filePath: string) => string;
  execCommand?: (command: string, args: string[]) => string;
}

export function hashDeviceUuid(rawUuid: string): string | undefined {
  const normalized = rawUuid.trim().toLowerCase();
  if (!normalized) return undefined;
  return crypto
    .createHash("sha256")
    .update(`${FINGERPRINT_DOMAIN_PREFIX}${normalized}`)
    .digest("hex");
}

export function parseMacOsPlatformUuid(output: string): string | undefined {
  const match = MACOS_UUID_RE.exec(output);
  const raw = match?.[1]?.trim();
  return raw ? raw : undefined;
}

export function parseWindowsMachineGuid(output: string): string | undefined {
  const match = WINDOWS_GUID_RE.exec(output);
  const raw = match?.[1]?.trim();
  return raw ? raw : undefined;
}

function defaultExecCommand(command: string, args: string[]): string {
  return execFileSync(command, args, {
    encoding: "utf8",
    env: sanitizeChildEnv(process.env),
    timeout: COMMAND_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
}

function defaultReadFile(filePath: string): string {
  return fs.readFileSync(filePath, "utf8");
}

export function resolveDeviceFingerprint(deps: DeviceFingerprintDeps = {}): string | undefined {
  const platform = deps.platform ?? process.platform;
  const readFile = deps.readFile ?? defaultReadFile;
  const execCommand = deps.execCommand ?? defaultExecCommand;

  try {
    if (platform === "darwin") {
      for (const binary of ["/usr/sbin/ioreg", "ioreg"]) {
        try {
          const output = execCommand(binary, ["-rd1", "-c", "IOPlatformExpertDevice"]);
          const uuid = parseMacOsPlatformUuid(output);
          if (uuid) return hashDeviceUuid(uuid);
        } catch {
          // Try next ioreg path or fall through to undefined.
        }
      }
      return undefined;
    }

    if (platform === "linux") {
      for (const candidate of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        try {
          const raw = readFile(candidate);
          const hashed = hashDeviceUuid(raw);
          if (hashed) return hashed;
        } catch {
          // Try next machine-id candidate or fall through to undefined.
        }
      }
      return undefined;
    }

    if (platform === "win32") {
      const output = execCommand("reg", [
        "query",
        "HKLM\\SOFTWARE\\Microsoft\\Cryptography",
        "/v",
        "MachineGuid",
      ]);
      const guid = parseWindowsMachineGuid(output);
      return guid ? hashDeviceUuid(guid) : undefined;
    }

    return undefined;
  } catch {
    return undefined;
  }
}

let cachedResolved = false;
let cachedFingerprint: string | undefined;

export function readDeviceFingerprint(): string | undefined {
  if (!cachedResolved) {
    cachedResolved = true;
    cachedFingerprint = resolveDeviceFingerprint();
  }
  return cachedFingerprint;
}

export function readHostFingerprint(): string {
  const hw = readDeviceFingerprint();
  if (hw) return hw;
  return hashDeviceUuid(`${os.hostname()}|${os.platform()}|${os.arch()}`)!;
}

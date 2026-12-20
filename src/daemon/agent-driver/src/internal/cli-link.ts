/**
 * Agent-facing CLI name decoupling — via the filesystem, not a forwarding script.
 *
 * The agent always invokes a stable `cliName` (e.g. `alook`). We make that name
 * resolve to the host's real CLI entrypoint by placing a link in a per-launch
 * `bin` dir that gets prepended to PATH:
 *
 *   - POSIX: a symlink `bin/<cliName> -> hostCliPath`. The kernel execs straight
 *     through, so NO wrapper script and NO shell escaping. REQUIRES hostCliPath
 *     to be a self-executable entrypoint (shebang + executable bit) — an npm
 *     `bin` symlink satisfies this. A host needing an interpreter prefix must
 *     ship its own self-exec wrapper as hostCliPath.
 *   - Windows: a symlink/hardlink named `.exe` pointing at a `.js` is NOT a valid
 *     executable (PE-format mismatch), so for interpreted CLIs we keep a `.cmd`
 *     shim for cmd/PowerShell and a POSIX launcher for Git Bash. Only the Bash
 *     launcher disables MSYS argument conversion, preserving literal CLI refs.
 *
 * With no hostCliPath (the mock), neither is created — `cliName` stays
 * unresolved and invoking it fails with command-not-found (the mock never calls
 * back to a host).
 *
 * See `docs/design-exec-env.md`.
 */
import * as fs from "fs";
import * as path from "path";

interface WriteCliLinkOptions {
  proxyConfigPath?: string;
  envPrefix?: string;
}

const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function unlinkIfExists(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

function resolveConfigEnvKey(
  proxyConfigPath: string,
  envPrefix: string,
  platform: NodeJS.Platform,
): string {
  const configEnvKey = `${envPrefix}_PROXY_CONFIG`;
  if (!SAFE_ENV_KEY_RE.test(configEnvKey)) {
    throw new Error(`Invalid proxy config env key: ${configEnvKey}`);
  }
  const unsafeRe = platform === "win32" ? /[\r\n\0"]/ : /[\r\n\0]/;
  if (unsafeRe.test(proxyConfigPath)) {
    throw new Error("Refusing unsafe proxyConfigPath for CLI wrapper");
  }
  return configEnvKey;
}

export function writeWindowsBashEnv(binDir: string, cliName: string, envPrefix: string, previous: string | undefined): string {
  const startup = path.join(binDir, `${cliName}.bash-env`).replaceAll("\\", "/");
  const envValue = startup.replace(/[\\$`]/g, "\\$&");
  const source = previous && previous !== envValue && previous.replaceAll("\\", "/") !== startup
    ? `. ${shellQuote(previous.replaceAll("\\", "/"))}\n` : "";
  fs.writeFileSync(startup, source + `export ${shellQuote(`${envPrefix}_CLI=${path.join(binDir, cliName).replaceAll("\\", "/")}`)}\n`);
  return envValue;
}

export function writeCliLink(
  stateDir: string,
  cliName: string,
  hostCliPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
  options?: WriteCliLinkOptions,
): string {
  const binDir = path.join(stateDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });

  if (!hostCliPath) return binDir;

  const proxyConfigPath = options?.proxyConfigPath;
  const configEnvKey = proxyConfigPath
    ? resolveConfigEnvKey(proxyConfigPath, options?.envPrefix ?? "ALOOK", platform)
    : undefined;

  if (platform === "win32") {
    const cmdFile = path.join(binDir, `${cliName}.cmd`);
    unlinkIfExists(cmdFile);
    const executable = /\.(?:c|m)?js$/i.test(hostCliPath)
      ? `"${process.execPath}" "${hostCliPath}"`
      : `"${hostCliPath}"`;
    const body = proxyConfigPath && configEnvKey
      ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "${configEnvKey}=${proxyConfigPath.replaceAll("%", "%%")}"\r\n${executable} %*\r\nexit /b %ERRORLEVEL%\r\n`
      : `@echo off\r\n${executable} %*\r\n`;
    fs.writeFileSync(cmdFile, body);
    const bashExecutable = /\.(?:c|m)?js$/i.test(hostCliPath)
      ? `${shellQuote(process.execPath.replaceAll("\\", "/"))} ${shellQuote(hostCliPath.replaceAll("\\", "/"))}`
      : shellQuote(hostCliPath.replaceAll("\\", "/"));
    const bashPrefix = proxyConfigPath && configEnvKey
      ? `${configEnvKey}=${shellQuote(proxyConfigPath.replaceAll("\\", "/"))} `
      : "";
    const bashPath = path.join(binDir, cliName);
    unlinkIfExists(bashPath);
    fs.writeFileSync(
      bashPath,
      `#!/bin/sh\n${bashPrefix}MSYS2_ARG_CONV_EXCL='*' exec ${bashExecutable} "$@"\n`,
      { mode: 0o755 },
    );
    return binDir;
  }

  const linkPath = path.join(binDir, cliName);
  unlinkIfExists(linkPath);
  if (proxyConfigPath && configEnvKey) {
    fs.writeFileSync(
      linkPath,
      `#!/bin/sh\n${configEnvKey}=${shellQuote(proxyConfigPath)} exec ${shellQuote(hostCliPath)} "$@"\n`,
      { mode: 0o755, flag: "wx" },
    );
    if (process.platform !== "win32") fs.chmodSync(linkPath, 0o755);
    return binDir;
  }
  try {
    fs.symlinkSync(hostCliPath, linkPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  return binDir;
}

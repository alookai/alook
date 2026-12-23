/**
 * Agent-facing CLI name decoupling and per-launch proxy-config wrapper.
 *
 * The agent always invokes a stable `cliName` (e.g. `alook`) from a per-launch
 * `bin` dir prepended to PATH:
 *
 *   - POSIX: when `proxyConfigPath` is set or `hostCliPath` is a JS entrypoint,
 *     writes a `0o755` `/bin/sh` wrapper injecting `<PREFIX>_PROXY_CONFIG` (if
 *     configured) and explicitly exec'ing `process.execPath` for JS entrypoints
 *     (never relying on `#!/usr/bin/env node`); otherwise creates a symlink
 *     `bin/<cliName> -> hostCliPath`.
 *   - Windows: writes a `.cmd` shim for cmd/PowerShell (using `%~dp0..\<file>`
 *     when `proxyConfigPath` sits directly in `stateDir` for OEM codepage
 *     safety) and a POSIX launcher for Git Bash with `MSYS2_ARG_CONV_EXCL='*'`.
 *
 * With no hostCliPath (mock mode), no link or wrapper is created.
 *
 * See `docs/design-exec-env.md`.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function assertNonSymlinkDir(dirPath: string): void {
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Refusing non-directory or symlinked directory: ${dirPath}`);
}

function ensureNonSymlinkDir(dirPath: string): void {
  try {
    assertNonSymlinkDir(dirPath);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  fs.mkdirSync(dirPath, { recursive: true });
  assertNonSymlinkDir(dirPath);
}

export function writeFileAtomicNoFollow(
  filePath: string,
  content: string,
  mode: number,
  replaceSymlink = false,
): void {
  const parentDir = path.dirname(filePath);
  assertNonSymlinkDir(parentDir);
  try {
    const st = fs.lstatSync(filePath);
    if (st.isDirectory() || (st.isSymbolicLink() && !replaceSymlink) || (!st.isFile() && !st.isSymbolicLink())) {
      throw new Error(`Refusing to overwrite non-regular path: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const tmpPath = path.join(parentDir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = fs.openSync(tmpPath, flags, mode);
    if (process.platform !== "win32") fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, content, "utf8");
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
    renamed = true;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    if (!renamed) { try { fs.unlinkSync(tmpPath); } catch {} }
  }
}

function escapeWindowsBatchValue(value: string, label: string): string {
  if (/[\r\n\0"]/.test(value)) throw new Error(`Refusing unsafe ${label} for Windows wrapper`);
  return value.replaceAll("%", "%%");
}

function formatWindowsProxyConfigValue(stateDir: string, proxyConfigPath: string): string {
  const normDir = path.win32.normalize(stateDir).replace(/[\\/]+$/, "");
  const normParent = path.win32.normalize(path.win32.dirname(proxyConfigPath)).replace(/[\\/]+$/, "");
  const base = path.win32.basename(proxyConfigPath);
  if (normParent === normDir && /^[\x20-\x7E]+$/.test(base) && !/[\\/:*?"<>|%]/.test(base)) {
    return `%~dp0..\\${base}`;
  }
  return escapeWindowsBatchValue(proxyConfigPath, "proxyConfigPath");
}

function resolveProxyConfig(
  options: { proxyConfigPath?: string; envPrefix?: string } | undefined,
  platform: NodeJS.Platform,
): { path: string; envKey: string } | null {
  const cfgPath = options?.proxyConfigPath;
  if (!cfgPath) return null;
  const envKey = `${options.envPrefix ?? "ALOOK"}_PROXY_CONFIG`;
  if (!SAFE_ENV_KEY_RE.test(envKey)) throw new Error(`Invalid proxy config env key: ${envKey}`);
  if ((platform === "win32" ? /[\r\n\0"]/ : /[\r\n\0]/).test(cfgPath)) {
    throw new Error("Refusing unsafe proxyConfigPath for CLI wrapper");
  }
  return { path: cfgPath, envKey };
}

export function writeWindowsBashEnv(binDir: string, cliName: string, envPrefix: string, previous: string | undefined): string {
  const startup = path.join(binDir, `${cliName}.bash-env`).replaceAll("\\", "/");
  const envValue = startup.replace(/[\\$`]/g, "\\$&");
  const source = previous && previous !== envValue && previous.replaceAll("\\", "/") !== startup
    ? `. ${shellQuote(previous.replaceAll("\\", "/"))}\n` : "";
  writeFileAtomicNoFollow(startup, source + `export ${shellQuote(`${envPrefix}_CLI=${path.join(binDir, cliName).replaceAll("\\", "/")}`)}\n`, 0o644);
  return envValue;
}

export function writeCliLink(
  stateDir: string,
  cliName: string,
  hostCliPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
  options?: { proxyConfigPath?: string; envPrefix?: string },
): string {
  ensureNonSymlinkDir(stateDir);
  const binDir = path.join(stateDir, "bin");
  ensureNonSymlinkDir(binDir);
  if (!hostCliPath) return binDir;

  const proxyConfig = resolveProxyConfig(options, platform);

  if (platform === "win32") {
    const safeHost = escapeWindowsBatchValue(hostCliPath, "hostCliPath");
    const isJsHost = /\.(?:c|m)?js$/i.test(hostCliPath);
    const safeExec = escapeWindowsBatchValue(process.execPath, "process.execPath");
    let executable: string;
    if (isJsHost && /[^\x20-\x7E]/.test(hostCliPath)) {
      const launcherName = `${cliName}.launcher.cjs`;
      writeFileAtomicNoFollow(
        path.join(binDir, launcherName),
        `const r = require("node:child_process").spawnSync(process.execPath, [${JSON.stringify(hostCliPath)}, ...process.argv.slice(2)], { stdio: "inherit" });\nif (r.error) throw r.error;\nprocess.exit(r.status ?? 1);\n`,
        0o644,
      );
      executable = `"${safeExec}" "%~dp0${launcherName}"`;
    } else {
      executable = isJsHost ? `"${safeExec}" "${safeHost}"` : `"${safeHost}"`;
    }
    const body = proxyConfig
      ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "${proxyConfig.envKey}=${formatWindowsProxyConfigValue(stateDir, proxyConfig.path)}"\r\n${executable} %*\r\nexit /b %ERRORLEVEL%\r\n`
      : `@echo off\r\n${executable} %*\r\n`;
    writeFileAtomicNoFollow(path.join(binDir, `${cliName}.cmd`), body, 0o755);
    const bashExecutable = isJsHost
      ? `${shellQuote(process.execPath.replaceAll("\\", "/"))} ${shellQuote(hostCliPath.replaceAll("\\", "/"))}`
      : shellQuote(hostCliPath.replaceAll("\\", "/"));
    const bashPrefix = proxyConfig ? `${proxyConfig.envKey}=${shellQuote(proxyConfig.path.replaceAll("\\", "/"))} ` : "";
    writeFileAtomicNoFollow(path.join(binDir, cliName), `#!/bin/sh\n${bashPrefix}MSYS2_ARG_CONV_EXCL='*' exec ${bashExecutable} "$@"\n`, 0o755, true);
    return binDir;
  }

  const linkPath = path.join(binDir, cliName);
  const isJsHost = /\.(?:c|m)?js$/i.test(hostCliPath);
  if (proxyConfig || isJsHost) {
    const posixExec = isJsHost
      ? `${shellQuote(process.execPath)} ${shellQuote(hostCliPath)}`
      : shellQuote(hostCliPath);
    const prefix = proxyConfig ? `${proxyConfig.envKey}=${shellQuote(proxyConfig.path)} ` : "";
    writeFileAtomicNoFollow(linkPath, `#!/bin/sh\n${prefix}exec ${posixExec} "$@"\n`, 0o755, true);
    return binDir;
  }
  const tmpLink = path.join(binDir, `.${cliName}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.symlinkSync(hostCliPath, tmpLink);
    fs.renameSync(tmpLink, linkPath);
  } catch (err) {
    try { fs.unlinkSync(tmpLink); } catch {}
    throw err;
  }
  return binDir;
}

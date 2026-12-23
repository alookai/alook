import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { writeCliLink, writeWindowsBashEnv } from "./cli-link.js";

const tmpDirs: string[] = [];
function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "clilink-"));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("writeCliLink (POSIX symlink)", () => {
  it("creates a symlink bin/<cliName> -> hostCliPath for native non-JS binaries", () => {
    const stateDir = mkTmp();
    const host = path.join(stateDir, "real-cli");
    fs.writeFileSync(host, "#!/bin/sh\n", { mode: 0o755 });

    const binDir = writeCliLink(stateDir, "alook", host, "linux");
    const link = path.join(binDir, "alook");

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(host));
  });

  it("is idempotent (unlink-then-link) across repeated launches", () => {
    const stateDir = mkTmp();
    const host = path.join(stateDir, "real-cli");
    fs.writeFileSync(host, "#!/bin/sh\n", { mode: 0o755 });

    const binDir = writeCliLink(stateDir, "alook", host, "linux");
    expect(() => writeCliLink(stateDir, "alook", host, "linux")).not.toThrow();
    expect(fs.lstatSync(path.join(binDir, "alook")).isSymbolicLink()).toBe(true);
  });

  it("wraps JS entrypoints on POSIX via process.execPath even without proxyConfigPath", () => {
    const stateDir = mkTmp();
    const hostDir = path.join(stateDir, "slot 'no-proxy' dir");
    fs.mkdirSync(hostDir, { recursive: true });
    const host = path.join(hostDir, "index.mjs");
    fs.writeFileSync(
      host,
      "#!/usr/bin/env node\nconsole.log(JSON.stringify({ ok: true, args: process.argv.slice(2) }));\n",
      { mode: 0o755 },
    );

    const binDir = writeCliLink(stateDir, "alook", host, "linux");
    const wrapper = path.join(binDir, "alook");
    expect(fs.lstatSync(wrapper).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(wrapper, "utf8")).toBe(
      `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${host.replaceAll("'", "'\\''")}' "$@"\n`,
    );
    if (process.platform !== "win32") {
      expect(fs.statSync(wrapper).mode & 0o777).toBe(0o755);
      const emptyBin = path.join(stateDir, "empty-bin");
      fs.mkdirSync(emptyBin, { recursive: true });
      const out = execFileSync("/usr/bin/env", ["-i", `PATH=${emptyBin}`, wrapper, "--version"], { encoding: "utf8" }).trim();
      expect(JSON.parse(out)).toEqual({ ok: true, args: ["--version"] });
    }
  });

  it("creates no link in mock mode (no hostCliPath), only the bin dir", () => {
    const stateDir = mkTmp();
    const binDir = writeCliLink(stateDir, "alook", undefined, "linux");
    expect(fs.existsSync(binDir)).toBe(true);
    expect(fs.existsSync(path.join(binDir, "alook"))).toBe(false);
  });
});

describe("writeCliLink (Windows .cmd shim)", () => {
  it.each(["index.js", "index.cjs", "index.MJS"])("runs %s with the daemon's Node executable", filename => {
    const stateDir = mkTmp();
    const host = `C:\\host with spaces\\${filename}`;
    const binDir = writeCliLink(stateDir, "alook", host, "win32");
    expect(fs.readFileSync(path.join(binDir, "alook.cmd"), "utf8"))
      .toBe(`@echo off\r\n"${process.execPath}" "${host}" %*\r\n`);
  });

  it("writes a .cmd shim forwarding to hostCliPath", () => {
    const stateDir = mkTmp();
    const host = "C:\\host\\alook.exe";
    const binDir = writeCliLink(stateDir, "alook", host, "win32");
    const cmd = path.join(binDir, "alook.cmd");
    expect(fs.existsSync(cmd)).toBe(true);
    const body = fs.readFileSync(cmd, "utf8");
    expect(body).toContain(`"${host}" %*`);
    expect(fs.readFileSync(path.join(binDir, "alook"), "utf8"))
      .toBe("#!/bin/sh\nMSYS2_ARG_CONV_EXCL='*' exec 'C:/host/alook.exe' \"$@\"\n");
    expect(fs.lstatSync(path.join(binDir, "alook")).isSymbolicLink()).toBe(false);
  });

  it("quotes shell metacharacters in the Bash launcher without changing arguments", () => {
    const binDir = writeCliLink(mkTmp(), "house", "C:\\host's $directory\\index.js", "win32");
    const body = fs.readFileSync(path.join(binDir, "house"), "utf8");
    expect(body).toContain("'C:/host'\\''s $directory/index.js' \"$@\"");
  });

  it("sources an existing Bash startup file before selecting the shell's launcher", () => {
    const binDir = path.join(mkTmp(), "bin");
    fs.mkdirSync(binDir);
    const startup = writeWindowsBashEnv(binDir, "house", "HOUSE", "C:\\user's home\\startup.sh");
    expect(fs.readFileSync(startup, "utf8")).toBe(`. 'C:/user'\\''s home/startup.sh'\nexport 'HOUSE_CLI=${binDir.replaceAll("\\", "/")}/house'\n`);
    expect(() => writeWindowsBashEnv(binDir, "house", "HOUSE", startup)).not.toThrow();
    expect(fs.readFileSync(startup, "utf8")).not.toContain(`. '${startup}'`);
  });

  it("creates no shim in mock mode on Windows", () => {
    const stateDir = mkTmp();
    const binDir = writeCliLink(stateDir, "alook", undefined, "win32");
    expect(fs.existsSync(path.join(binDir, "alook.cmd"))).toBe(false);
  });
});

describe("writeCliLink (proxyConfigPath wrapper)", () => {
  it("writes a 0o755 POSIX wrapper replacing prior symlinks and quoting spaces/quotes", () => {
    const stateDir = mkTmp();
    const priorNative = path.join(stateDir, "prior-native-cli");
    const host = path.join(stateDir, "host's cli.js");
    const cfg = path.join(stateDir, "cfg's dir", "proxy-config.json");
    fs.writeFileSync(priorNative, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(host, "#!/usr/bin/env node\n", { mode: 0o755 });

    writeCliLink(stateDir, "house", priorNative, "linux");
    expect(fs.lstatSync(path.join(stateDir, "bin", "house")).isSymbolicLink()).toBe(true);

    const binDir = writeCliLink(stateDir, "house", host, "linux", { proxyConfigPath: cfg, envPrefix: "HOUSE" });
    const wrapper = path.join(binDir, "house");
    expect(fs.lstatSync(wrapper).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(wrapper, "utf8")).toBe(
      `#!/bin/sh\nHOUSE_PROXY_CONFIG='${cfg.replaceAll("'", "'\\''")}' exec '${process.execPath.replaceAll("'", "'\\''")}' '${host.replaceAll("'", "'\\''")}' "$@"\n`,
    );
    if (process.platform !== "win32") expect(fs.statSync(wrapper).mode & 0o777).toBe(0o755);

    const nativeHost = path.join(stateDir, "native-bin");
    fs.writeFileSync(nativeHost, "#!/bin/sh\n", { mode: 0o755 });
    const nativeBinDir = writeCliLink(stateDir, "native", nativeHost, "linux", { proxyConfigPath: cfg, envPrefix: "HOUSE" });
    expect(fs.readFileSync(path.join(nativeBinDir, "native"), "utf8")).toBe(
      `#!/bin/sh\nHOUSE_PROXY_CONFIG='${cfg.replaceAll("'", "'\\''")}' exec '${nativeHost.replaceAll("'", "'\\''")}' "$@"\n`,
    );
  });

  it.skipIf(process.platform === "win32")("executes POSIX JS wrapper via process.execPath without node on PATH while preserving proxy env", () => {
    const stateDir = mkTmp();
    const hostDir = path.join(stateDir, "slot 'with' spaces");
    fs.mkdirSync(hostDir, { recursive: true });
    const host = path.join(hostDir, "index.mjs");
    const cfg = path.join(stateDir, "cfg dir", "proxy-config.json");
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    fs.writeFileSync(cfg, JSON.stringify({ proxyUrl: "http://127.0.0.1:9" }), "utf8");
    fs.writeFileSync(
      host,
      "#!/usr/bin/env node\nconsole.log(JSON.stringify({ cfg: process.env.ALOOK_PROXY_CONFIG, args: process.argv.slice(2) }));\n",
      { mode: 0o755 },
    );

    const binDir = writeCliLink(stateDir, "alook", host, process.platform, { proxyConfigPath: cfg, envPrefix: "ALOOK" });
    const wrapper = path.join(binDir, "alook");
    const emptyBin = path.join(stateDir, "empty-bin");
    fs.mkdirSync(emptyBin, { recursive: true });
    const out = execFileSync("/usr/bin/env", ["-i", `PATH=${emptyBin}`, wrapper, "status", "--json"], { encoding: "utf8" }).trim();
    expect(JSON.parse(out)).toEqual({ cfg, args: ["status", "--json"] });
  });

  it("writes Windows .cmd with OEM-safe %~dp0 relative path inside stateDir, % escaping outside stateDir and in hostCliPath, and Git Bash launcher", () => {
    const stateDir = mkTmp();
    const host = "C:\\host%1\\index.js";
    const escapedExec = process.execPath.replaceAll("%", "%%");

    const relCfg = path.join(stateDir, "proxy-config.json");
    const binDirRel = writeCliLink(stateDir, "house", host, "win32", { proxyConfigPath: relCfg, envPrefix: "HOUSE" });
    expect(fs.readFileSync(path.join(binDirRel, "house.cmd"), "utf8")).toBe(
      `@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "HOUSE_PROXY_CONFIG=%~dp0..\\proxy-config.json"\r\n"${escapedExec}" "C:\\host%%1\\index.js" %*\r\nexit /b %ERRORLEVEL%\r\n`,
    );

    const extCfg = "C:\\Users\\dev\\cfg%1\\alook's\\proxy-config.json";
    const binDir = writeCliLink(stateDir, "house", host, "win32", { proxyConfigPath: extCfg, envPrefix: "HOUSE" });
    expect(fs.readFileSync(path.join(binDir, "house.cmd"), "utf8")).toBe(
      `@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "HOUSE_PROXY_CONFIG=C:\\Users\\dev\\cfg%%1\\alook's\\proxy-config.json"\r\n"${escapedExec}" "C:\\host%%1\\index.js" %*\r\nexit /b %ERRORLEVEL%\r\n`,
    );
    expect(fs.readFileSync(path.join(binDir, "house"), "utf8")).toBe(
      `#!/bin/sh\nHOUSE_PROXY_CONFIG='C:/Users/dev/cfg%1/alook'\\''s/proxy-config.json' MSYS2_ARG_CONV_EXCL='*' exec '${process.execPath.replaceAll("\\", "/")}' 'C:/host%1/index.js' "$@"\n`,
    );
  });

  it.each([
    { label: "newline in proxyConfigPath on linux", platform: "linux" as const, host: "/opt/alook", cfg: "/tmp/a\nb", envPrefix: "ALOOK" },
    { label: "CR in proxyConfigPath on win32", platform: "win32" as const, host: "C:\\a.exe", cfg: "C:\\a\rb", envPrefix: "ALOOK" },
    { label: "quote in proxyConfigPath on win32", platform: "win32" as const, host: "C:\\a.exe", cfg: 'C:\\a"b', envPrefix: "ALOOK" },
    { label: "quote in hostCliPath on win32", platform: "win32" as const, host: 'C:\\a"b.exe', cfg: undefined, envPrefix: "ALOOK" },
    { label: "newline in hostCliPath on win32", platform: "win32" as const, host: "C:\\a\nb.exe", cfg: undefined, envPrefix: "ALOOK" },
    { label: "invalid envPrefix", platform: "linux" as const, host: "/opt/alook", cfg: "/tmp/cfg.json", envPrefix: "BAD-PREFIX" },
  ])("rejects $label", ({ platform, host, cfg, envPrefix }) => {
    expect(() => writeCliLink(mkTmp(), "alook", host, platform, cfg ? { proxyConfigPath: cfg, envPrefix } : undefined)).toThrow();
  });

  it.skipIf(process.platform === "win32")("rejects symlinked binDir without modifying target outside stateDir", () => {
    const stateDir = mkTmp();
    const outsideDir = mkTmp();
    const sentinel = path.join(outsideDir, "alook");
    fs.writeFileSync(sentinel, "untouched");
    fs.symlinkSync(outsideDir, path.join(stateDir, "bin"));
    expect(() => writeCliLink(stateDir, "alook", "/opt/alook", "linux", { proxyConfigPath: path.join(stateDir, "proxy-config.json") })).toThrow(/symlink/i);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("untouched");
  });

  it("replaces wrapper and symlink atomically across repeated calls without EEXIST", () => {
    const stateDir = mkTmp();
    const host = path.join(stateDir, "host-bin");
    const cfg = path.join(stateDir, "proxy-config.json");
    fs.writeFileSync(host, "#!/bin/sh\n", { mode: 0o755 });
    for (let i = 0; i < 10; i++) {
      const binDir = writeCliLink(stateDir, "alook", host, "linux", i % 2 === 0 ? { proxyConfigPath: cfg } : undefined);
      const entry = path.join(binDir, "alook");
      expect(fs.lstatSync(entry).isSymbolicLink()).toBe(i % 2 !== 0);
      if (i % 2 === 0 && process.platform !== "win32") expect(fs.statSync(entry).mode & 0o777).toBe(0o755);
    }
  });

  it("creates missing stateDir and uses pure-ASCII .cmd + UTF-8 .launcher.cjs for non-ASCII Windows hostCliPath", () => {
    const stateDir = path.join(mkTmp(), "uncreated", "wrapper");
    // cjk-fixture
    const nonAsciiHost = "C:\\Users\\dev\\用户-测试\\index.cjs";
    const relCfg = path.join(stateDir, "proxy-config.json");
    const binDir = writeCliLink(stateDir, "alook", nonAsciiHost, "win32", { proxyConfigPath: relCfg });
    const cmdBody = fs.readFileSync(path.join(binDir, "alook.cmd"), "utf8");
    const launcherBody = fs.readFileSync(path.join(binDir, "alook.launcher.cjs"), "utf8");
    expect(/^[\r\n\x20-\x7E]+$/.test(cmdBody)).toBe(true);
    expect(cmdBody).toContain('set "ALOOK_PROXY_CONFIG=%~dp0..\\proxy-config.json"');
    expect(cmdBody).toContain('"%~dp0alook.launcher.cjs" %*');
    expect(launcherBody).toContain(JSON.stringify(nonAsciiHost));
  });
});

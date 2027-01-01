import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { combineAbortSignals, prepareCliTransport, type CliTransportConfig } from "./cli-transport.js";
import { appendFallbackPathDir } from "./spawn-env.js";
import type { ClaudeConfig } from "../contract.js";
import type { AdapterLaunchContext } from "./adapter.js";
import { fakeLaunchContext, fakePrepared } from "../testing/adapter-fixture.js";

const tmpDirs: string[] = [];
function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clitransport-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function baseCtx(workingDirectory: string, overrides: Partial<AdapterLaunchContext> = {}): AdapterLaunchContext {
  return fakeLaunchContext("claude", workingDirectory, {
    prepared: fakePrepared({
      base: { PATH: "/host/bin", KEEP: "base" },
      platformProtected: {
        ALOOK_ID: "agent_1",
        ALOOK_CLI: "alook",
        ALOOK_LAUNCH_ID: "launch_1",
      },
      networkProtected: {
        ALOOK_PROXY_URL: "http://127.0.0.1:9/proxy",
        NO_PROXY: "127.0.0.1,localhost",
      },
      credentialSensitive: { ALOOK_PROXY_TOKEN_FILE: "/tmp/voucher" },
    }),
    ...overrides,
  });
}

describe("prepareCliTransport", () => {
  it("protects the runnable Windows launcher using the configured CLI prefix", async () => {
    const wd = mkTmp();
    const host = path.join(wd, "host with spaces.js");
    const ctx = baseCtx(wd, {
      prepared: {
        ...fakePrepared({ platformProtected: { HOUSE_CLI: host } }),
        executablePath: host,
      },
    });
    const cli: CliTransportConfig = { cliName: "house", envPrefix: "HOUSE", stateDirName: ".house" };
    const { stateDir, spawnEnv } = await prepareCliTransport(ctx, { HOUSE_CLI: "driver-override" }, cli, "win32");
    expect(spawnEnv.HOUSE_CLI).toBe(path.join(stateDir, "bin", "house.cmd").replaceAll("\\", "/"));
    expect(fs.existsSync(spawnEnv.HOUSE_CLI!)).toBe(true);
    expect(spawnEnv.BASH_ENV).toBe(path.join(stateDir, "bin", "house.bash-env").replaceAll("\\", "/"));
    expect(spawnEnv.MSYS2_ARG_CONV_EXCL).toBeUndefined();
  });

  it("retains the selected user's Bash startup file without globally disabling conversion", async () => {
    const wd = mkTmp();
    const ctx = baseCtx(wd, {
      config: { runtimeConfig: { model: { kind: "default" }, provider: { kind: "default" }, mode: "default", environment: { BASH_ENV: "C:/user startup.sh" } } },
      prepared: { ...fakePrepared({ base: { BASH_ENV: "C:/base.sh", MSYS2_ARG_CONV_EXCL: "--existing=" } }), executablePath: "C:/host.js" },
    });
    const { spawnEnv } = await prepareCliTransport(ctx, {}, undefined, "win32");
    expect(fs.readFileSync(spawnEnv.BASH_ENV!, "utf8")).toContain(". 'C:/user startup.sh'\n");
    expect(spawnEnv.MSYS2_ARG_CONV_EXCL).toBe("--existing=");
  });

  it("wraps POSIX JS entrypoints via process.execPath and points ALOOK_CLI at the wrapper even without proxy creds", async () => {
    const wd = mkTmp();
    const host = path.join(wd, "index.js");
    const ctx = baseCtx(wd, {
      prepared: {
        ...fakePrepared({ platformProtected: { ALOOK_CLI: host } }),
        executablePath: host,
      },
    });
    const { stateDir, spawnEnv } = await prepareCliTransport(ctx, {}, undefined, "linux");
    const wrapperPath = path.join(stateDir, "bin", "alook");
    expect(spawnEnv.ALOOK_CLI).toBe(wrapperPath);
    expect(fs.lstatSync(wrapperPath).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(wrapperPath, "utf8")).toBe(
      `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${host.replaceAll("'", "'\\''")}' "$@"\n`,
    );
    expect(spawnEnv.BASH_ENV).toBeUndefined();
  });

  it("prepends the per-launch bin dir to PATH", async () => {
    const { spawnEnv, stateDir } = await prepareCliTransport(baseCtx(mkTmp()), {}, undefined, "linux");
    const binDir = path.join(stateDir, "bin");
    expect(spawnEnv.PATH === binDir || spawnEnv.PATH?.startsWith(`${binDir}:`)).toBe(true);
  });

  it("injects the host-owned platform, network, and credential layers", async () => {
    const { spawnEnv, tokenFile } = await prepareCliTransport(baseCtx(mkTmp()), {}, undefined, "linux");
    expect(spawnEnv.ALOOK_ID).toBe("agent_1");
    expect(spawnEnv.ALOOK_CLI).toBe("alook");
    expect(spawnEnv.ALOOK_LAUNCH_ID).toBe("launch_1");
    expect(spawnEnv.ALOOK_PROXY_URL).toBe("http://127.0.0.1:9/proxy");
    expect(spawnEnv.ALOOK_PROXY_TOKEN_FILE).toBe(tokenFile);
  });

  it("provider-derived keys remain protected from driver and user environment", async () => {
    const runtimeConfig: ClaudeConfig = {
      model: { kind: "default" },
      provider: { kind: "custom_endpoint", apiUrl: "https://endpoint.test", apiKey: "sk_provider" },
      mode: "default",
      environment: { ANTHROPIC_API_KEY: "sk_user" },
    };
    const ctx = baseCtx(mkTmp(), { config: { runtimeConfig } });
    const { spawnEnv } = await prepareCliTransport(ctx, { ANTHROPIC_API_KEY: "sk_driver" }, undefined, "linux");
    expect(spawnEnv.ANTHROPIC_BASE_URL).toBe("https://endpoint.test");
    expect(spawnEnv.ANTHROPIC_API_KEY).toBe("sk_provider");
  });

  it("preserves non-colliding base, user, and driver values", async () => {
    const runtimeConfig: ClaudeConfig = {
      model: { kind: "default" },
      provider: { kind: "default" },
      mode: "default",
      environment: { USER_VALUE: "user" },
    };
    const { spawnEnv } = await prepareCliTransport(
      baseCtx(mkTmp(), { config: { runtimeConfig } }),
      { DRIVER_VALUE: "driver" },
      undefined,
      "linux",
    );
    expect(spawnEnv).toMatchObject({ KEEP: "base", USER_VALUE: "user", DRIVER_VALUE: "driver" });
  });

  it("sets the color and loopback defaults from protected layers", async () => {
    const { spawnEnv } = await prepareCliTransport(baseCtx(mkTmp()), {}, undefined, "linux");
    expect(spawnEnv.NO_COLOR).toBe("1");
    expect(spawnEnv.FORCE_COLOR).toBe("0");
    expect(spawnEnv.NO_PROXY).toContain("127.0.0.1");
    expect(spawnEnv.NO_PROXY).toContain("localhost");
  });

  it("keeps host identity protected from a driver override", async () => {
    const ctx = baseCtx(mkTmp(), {
      prepared: fakePrepared({ identityProtected: { GIT_AUTHOR_NAME: "Melisa" } }),
    });
    const { spawnEnv } = await prepareCliTransport(ctx, { GIT_AUTHOR_NAME: "Someone Else" }, undefined, "linux");
    expect(spawnEnv.GIT_AUTHOR_NAME).toBe("Melisa");
  });

  it("creates a symlink when hostCliPath is set without proxy credentials, and a 0o755 wrapper + 0o600 proxy-config.json when both are set", async () => {
    const wd = mkTmp();
    const host = path.join(wd, "real.js");
    fs.writeFileSync(host, "#!/usr/bin/env node\n", { mode: 0o755 });
    const cli: CliTransportConfig = { cliName: "alook", envPrefix: "ALOOK", stateDirName: ".alook", hostCliPath: host };

    const withCreds = await prepareCliTransport(baseCtx(wd), {}, cli, "linux");
    const wrapperPath = path.join(withCreds.stateDir, "bin", "alook");
    const configPath = path.join(withCreds.stateDir, "proxy-config.json");
    expect(fs.lstatSync(wrapperPath).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(wrapperPath, "utf8")).toContain(`ALOOK_PROXY_CONFIG='${configPath}'`);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual({
      proxyUrl: "http://127.0.0.1:9/proxy",
      tokenFile: "/tmp/voucher",
    });
    if (process.platform !== "win32") {
      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(wrapperPath).mode & 0o777).toBe(0o755);
    }
    expect(withCreds.spawnEnv.ALOOK_CLI).toBe(wrapperPath);
    expect(withCreds.injectedEnv.ALOOK_CLI).toBe(wrapperPath);
    for (const env of [withCreds.spawnEnv, withCreds.injectedEnv]) {
      expect(env).not.toHaveProperty("ALOOK_PROXY_URL");
      expect(env).not.toHaveProperty("ALOOK_PROXY_TOKEN_FILE");
      expect(env).not.toHaveProperty("ALOOK_PROXY_CONFIG");
    }

    const nativeHost = path.join(wd, "real-bin");
    fs.writeFileSync(nativeHost, "#!/bin/sh\n", { mode: 0o755 });
    const nativeCli: CliTransportConfig = { cliName: "alook", envPrefix: "ALOOK", stateDirName: ".alook", hostCliPath: nativeHost };
    const withoutCreds = await prepareCliTransport(
      baseCtx(wd, { prepared: fakePrepared({ base: { ALOOK_PROXY_CONFIG: "/stale.json", alook_proxy_config: "/stale2.json" } }) }),
      {},
      nativeCli,
      "linux",
    );
    expect(fs.lstatSync(path.join(withoutCreds.stateDir, "bin", "alook")).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(configPath)).toBe(false);
    for (const env of [withoutCreds.spawnEnv, withoutCreds.injectedEnv]) {
      expect(env).not.toHaveProperty("ALOOK_PROXY_CONFIG");
      expect(env).not.toHaveProperty("alook_proxy_config");
    }
  });

  it("strips case-insensitive proxy env vars from spawnEnv and injectedEnv on POSIX and win32 when hostCliPath + proxy creds are present", async () => {
    const wd = mkTmp();
    const host = path.join(wd, "host.js");
    fs.writeFileSync(host, "#!/usr/bin/env node\n", { mode: 0o755 });
    for (const plat of ["linux", "win32"] as const) {
      const ctx = baseCtx(wd, {
        prepared: {
          ...fakePrepared({
            base: {
              PATH: "/host/bin",
              alook_proxy_url: "http://leaked-base",
              alook_proxy_token_file: "/leaked-base",
              alook_proxy_config: "/leaked-base.json",
            },
            platformProtected: { ALOOK_ID: "agent_1", ALOOK_CLI: host },
            credentialSensitive: {
              ALOOK_PROXY_URL: "http://127.0.0.1:9/proxy",
              ALOOK_PROXY_TOKEN_FILE: "/tmp/vch_1",
            },
          }),
          executablePath: host,
        },
      });
      const { stateDir, spawnEnv, injectedEnv } = await prepareCliTransport(
        ctx,
        { ALOOK_PROXY_CONFIG: "/driver-leaked.json" },
        undefined,
        plat,
      );
      const expectedCli = plat === "win32"
        ? path.join(stateDir, "bin", "alook.cmd").replaceAll("\\", "/")
        : path.join(stateDir, "bin", "alook");
      expect(spawnEnv.ALOOK_CLI).toBe(expectedCli);
      expect(injectedEnv.ALOOK_CLI).toBe(expectedCli);
      for (const env of [spawnEnv, injectedEnv]) {
        const proxyKeys = Object.keys(env).filter((k) => k.toUpperCase().startsWith("ALOOK_PROXY_"));
        expect(proxyKeys).toEqual([]);
      }
    }
  });

  it.skipIf(process.platform === "win32")("refuses to write proxy-config.json through a symlinked file or stateDir", async () => {
    const wd = mkTmp();
    const host = path.join(wd, "host.js");
    const victim = path.join(wd, "victim.txt");
    fs.writeFileSync(host, "#!/usr/bin/env node\n", { mode: 0o755 });
    fs.writeFileSync(victim, "untouched");
    const stateDir = path.join(wd, ".alook");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.symlinkSync(victim, path.join(stateDir, "proxy-config.json"));

    const ctx = baseCtx(wd, {
      prepared: {
        ...fakePrepared({
          credentialSensitive: {
            ALOOK_PROXY_URL: "http://127.0.0.1:9/proxy",
            ALOOK_PROXY_TOKEN_FILE: "/tmp/vch_1",
          },
        }),
        executablePath: host,
      },
    });
    await expect(prepareCliTransport(ctx, {}, undefined, "linux")).rejects.toThrow(/non-regular|symlink/i);
    expect(fs.readFileSync(victim, "utf8")).toBe("untouched");

    const wd2 = mkTmp();
    const realDir = mkTmp();
    fs.symlinkSync(realDir, path.join(wd2, ".alook"));
    await expect(prepareCliTransport(baseCtx(wd2, {
      prepared: {
        ...fakePrepared({
          credentialSensitive: {
            ALOOK_PROXY_URL: "http://127.0.0.1:9/proxy",
            ALOOK_PROXY_TOKEN_FILE: "/tmp/vch_1",
          },
        }),
        executablePath: host,
      },
    }), {}, undefined, "linux")).rejects.toThrow(/symlink/i);

    const wd3 = mkTmp();
    const outsideConfig = path.join(realDir, "proxy-config.json");
    fs.writeFileSync(outsideConfig, '{"keep":true}\n');
    fs.symlinkSync(realDir, path.join(wd3, ".alook"));
    await expect(prepareCliTransport(baseCtx(wd3, { prepared: fakePrepared() }), {}, undefined, "linux")).rejects.toThrow(/symlink/i);
    expect(fs.readFileSync(outsideConfig, "utf8")).toBe('{"keep":true}\n');

    const wd4 = mkTmp();
    const outsideBin = mkTmp();
    const outsideTarget = path.join(outsideBin, "alook");
    fs.writeFileSync(outsideTarget, "untouched-bin");
    fs.mkdirSync(path.join(wd4, ".alook"), { recursive: true });
    fs.symlinkSync(outsideBin, path.join(wd4, ".alook", "bin"));
    await expect(prepareCliTransport(baseCtx(wd4, {
      prepared: {
        ...fakePrepared({
          credentialSensitive: {
            ALOOK_PROXY_URL: "http://127.0.0.1:9/proxy",
            ALOOK_PROXY_TOKEN_FILE: "/tmp/vch_1",
          },
        }),
        executablePath: host,
      },
    }), {}, undefined, "linux")).rejects.toThrow(/symlink/i);
    expect(fs.readFileSync(outsideTarget, "utf8")).toBe("untouched-bin");
  });

  it("falls back to networkProtected proxyUrl when credentialSensitive proxyUrl is whitespace-only and handles concurrent prepares atomically", async () => {
    const wd = mkTmp();
    const host = path.join(wd, "host.js");
    fs.writeFileSync(host, "#!/usr/bin/env node\n", { mode: 0o755 });
    const ctx = baseCtx(wd, {
      prepared: {
        ...fakePrepared({
          networkProtected: { ALOOK_PROXY_URL: "http://127.0.0.1:7777/proxy" },
          credentialSensitive: { ALOOK_PROXY_URL: "   ", ALOOK_PROXY_TOKEN_FILE: "/tmp/vch_1" },
        }),
        executablePath: host,
      },
    });
    const results = await Promise.all(Array.from({ length: 12 }, () => prepareCliTransport(ctx, {}, undefined, "linux")));
    const configPath = path.join(results[0]!.stateDir, "proxy-config.json");
    const wrapperPath = path.join(results[0]!.stateDir, "bin", "alook");
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual({
      proxyUrl: "http://127.0.0.1:7777/proxy",
      tokenFile: "/tmp/vch_1",
    });
    if (process.platform !== "win32") expect(fs.statSync(wrapperPath).mode & 0o777).toBe(0o755);
  });

  it.skipIf(process.platform === "win32")("proves end-to-end on POSIX: third-party subprocesses see 0 proxy env vars while alook and $ALOOK_CLI authenticate even under env -i", async () => {
    const wd = mkTmp();
    const hostDir = path.join(wd, "cli 'with' spaces");
    fs.mkdirSync(hostDir, { recursive: true });
    const hostCli = path.join(hostDir, "alook-host.mjs");
    const voucherFile = path.join(wd, "voucher.token");
    fs.writeFileSync(voucherFile, "vch_e2e_proof_token\n", { mode: 0o600 });
    fs.writeFileSync(
      hostCli,
      [
        `#!${process.execPath}`,
        `import { readFileSync } from "node:fs";`,
        `const cfgPath = process.env.ALOOK_PROXY_CONFIG;`,
        `if (!cfgPath) { console.error("missing_cfg"); process.exit(2); }`,
        `const { proxyUrl, tokenFile } = JSON.parse(readFileSync(cfgPath, "utf8"));`,
        `const voucher = readFileSync(tokenFile, "utf8").trim();`,
        `const res = await fetch(proxyUrl + "/ping", { headers: { authorization: "Bearer " + voucher } });`,
        `console.log(JSON.stringify({ status: res.status, body: await res.json(), directEnv: Boolean(process.env.ALOOK_PROXY_URL || process.env.ALOOK_PROXY_TOKEN_FILE) }));`,
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const server = http.createServer((req, res) => {
      if (req.url === "/ping" && req.headers.authorization === "Bearer vch_e2e_proof_token") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("missing server port");
      const ctx = baseCtx(wd, {
        prepared: {
          ...fakePrepared({
            base: { PATH: process.env.PATH },
            platformProtected: { ALOOK_ID: "agent_1", ALOOK_CLI: hostCli },
            credentialSensitive: {
              ALOOK_PROXY_URL: `http://127.0.0.1:${addr.port}`,
              ALOOK_PROXY_TOKEN_FILE: voucherFile,
            },
          }),
          executablePath: hostCli,
        },
      });
      const { stateDir, spawnEnv } = await prepareCliTransport(ctx, {}, undefined, process.platform);
      const binDir = path.join(stateDir, "bin");

      const thirdPartyFromSpawnEnv = (await execFileAsync(
        process.execPath,
        ["-e", 'console.log(JSON.stringify(Object.keys(process.env).filter(k => k.toUpperCase().includes("ALOOK_PROXY"))))'],
        { env: spawnEnv, encoding: "utf8" },
      )).stdout.trim();
      expect(JSON.parse(thirdPartyFromSpawnEnv)).toEqual([]);

      const viaAlookCliVar = (await execFileAsync("/bin/sh", ["-c", '"$ALOOK_CLI"'], { env: spawnEnv, encoding: "utf8" })).stdout.trim();
      expect(JSON.parse(viaAlookCliVar)).toEqual({ status: 200, body: { ok: true }, directEnv: false });

      const strippedPath = `${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`;
      const thirdPartyStripped = (await execFileAsync(
        "/usr/bin/env",
        ["-i", `PATH=${strippedPath}`, process.execPath, "-e", 'console.log(JSON.stringify(Object.keys(process.env).filter(k => k.toUpperCase().includes("ALOOK_PROXY"))))'],
        { encoding: "utf8" },
      )).stdout.trim();
      expect(JSON.parse(thirdPartyStripped)).toEqual([]);

      const viaStrippedPath = (await execFileAsync(
        "/usr/bin/env",
        ["-i", `PATH=${strippedPath}`, "/bin/sh", "-c", "alook"],
        { encoding: "utf8" },
      )).stdout.trim();
      expect(JSON.parse(viaStrippedPath)).toEqual({ status: 200, body: { ok: true }, directEnv: false });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("defaults hostCliPath from the prepared execution resource", async () => {
    const wd = mkTmp();
    const host = path.join(wd, "agent-cli.js");
    fs.writeFileSync(host, "#!/usr/bin/env node\n", { mode: 0o755 });
    const ctx = baseCtx(wd, { prepared: { ...fakePrepared(), executablePath: host } });
    const { stateDir } = await prepareCliTransport(ctx, {}, undefined, "linux");
    const wrapperPath = path.join(stateDir, "bin", "alook");
    expect(fs.lstatSync(wrapperPath).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(wrapperPath, "utf8")).toContain(`exec '${process.execPath}' '${host}' "$@"`);
  });

  it("does not write AGENTS.md for empty instructions", async () => {
    const wd = mkTmp();
    await prepareCliTransport(baseCtx(wd), {}, undefined, "linux");
    expect(fs.existsSync(path.join(wd, "AGENTS.md"))).toBe(false);
  });

  it("exposes exact Alook-injected layers in injectedEnv without leaking base, user, driver, or provider secrets", async () => {
    const wd = mkTmp();
    const runtimeConfig: ClaudeConfig = {
      model: { kind: "default" },
      provider: { kind: "custom_endpoint", apiUrl: "https://endpoint.test", apiKey: "sk_provider" },
      mode: "default",
      environment: { USER_SECRET: "from-user" },
    };
    const ctx = baseCtx(wd, {
      config: { runtimeConfig },
      prepared: fakePrepared({
        base: { PATH: "/host/bin", MY_SECRET_KEY: "do-not-leak" },
        hostStatic: { STATIC_ONLY: "static" },
        identityProtected: { GIT_AUTHOR_NAME: "Claudette" },
        platformProtected: { ALOOK_ID: "agent_1", ALOOK_CLI: "/opt/alook" },
        runtimeProtected: { ALOOK_SERVER_ID: "srv_1" },
        networkProtected: { NO_PROXY: "127.0.0.1,localhost" },
        credentialSensitive: { ALOOK_PROXY_URL: "http://127.0.0.1:9/proxy", ALOOK_PROXY_TOKEN_FILE: "/tmp/vch_1" },
      }),
    });
    const { stateDir, injectedEnv } = await prepareCliTransport(ctx, { DRIVER_ONLY: "driver" }, undefined, "linux");
    const expectedPosixPath = appendFallbackPathDir(
      { PATH: `${path.join(stateDir, "bin")}:/host/bin` },
      path.dirname(process.execPath),
      "linux",
    ).PATH!;
    expect(injectedEnv).toEqual({
      GIT_AUTHOR_NAME: "Claudette",
      ALOOK_ID: "agent_1",
      ALOOK_CLI: "/opt/alook",
      FORCE_COLOR: "0",
      NO_COLOR: "1",
      ALOOK_SERVER_ID: "srv_1",
      NO_PROXY: "127.0.0.1,localhost",
      PATH: expectedPosixPath,
      ALOOK_PROXY_URL: "http://127.0.0.1:9/proxy",
      ALOOK_PROXY_TOKEN_FILE: "/tmp/vch_1",
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
      GIT_EDITOR: "true",
      GIT_SEQUENCE_EDITOR: "true",
    });
    expect(injectedEnv).not.toHaveProperty("MY_SECRET_KEY");
    expect(injectedEnv).not.toHaveProperty("USER_SECRET");
    expect(injectedEnv).not.toHaveProperty("DRIVER_ONLY");
    expect(injectedEnv).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(injectedEnv).not.toHaveProperty("STATIC_ONLY");
  });

  it("includes BASH_ENV in injectedEnv on win32 when hostCliPath is set", async () => {
    const wd = mkTmp();
    const host = path.join(wd, "host.js");
    const ctx = baseCtx(wd, {
      prepared: {
        ...fakePrepared({
          base: { MY_SECRET_KEY: "keep-hidden" },
          platformProtected: { ALOOK_CLI: host },
          credentialSensitive: { ALOOK_PROXY_TOKEN_FILE: "C:/tmp/vch" },
        }),
        executablePath: host,
      },
    });
    const { spawnEnv, injectedEnv } = await prepareCliTransport(ctx, {}, undefined, "win32");
    expect(injectedEnv.BASH_ENV).toBe(spawnEnv.BASH_ENV);
    expect(injectedEnv.ALOOK_CLI).toBe(spawnEnv.ALOOK_CLI);
    expect(injectedEnv).not.toHaveProperty("MY_SECRET_KEY");
  });

  it("preserves mixed-case Windows Path from base in both spawnEnv.PATH and injectedEnv.PATH", async () => {
    const wd = mkTmp();
    const winBasePath = "C:\\Windows\\System32;C:\\nodejs";
    const ctx = baseCtx(wd, {
      prepared: fakePrepared({
        base: { Path: winBasePath, MY_SECRET_KEY: "keep-hidden" },
        networkProtected: {},
      }),
    });
    const { stateDir, spawnEnv, injectedEnv } = await prepareCliTransport(ctx, {}, undefined, "win32");
    const expectedPath = appendFallbackPathDir(
      { PATH: `${path.join(stateDir, "bin")};${winBasePath}` },
      path.dirname(process.execPath),
      "win32",
    ).PATH!;
    expect(spawnEnv.PATH).toBe(expectedPath);
    expect(injectedEnv.PATH).toBe(expectedPath);
    expect(spawnEnv).not.toHaveProperty("Path");
    expect(injectedEnv).not.toHaveProperty("Path");
    expect(injectedEnv).not.toHaveProperty("MY_SECRET_KEY");
  });

  it("aborts before or during mkdir when abortSignal is aborted", async () => {
    const wd = mkTmp();
    const ac = new AbortController();
    ac.abort();
    const ctx = baseCtx(wd, { abortSignal: ac.signal });
    await expect(prepareCliTransport(ctx, {}, undefined, "linux")).rejects.toThrow(/aborted/i);
    expect(fs.existsSync(path.join(wd, ".alook"))).toBe(false);

    const wd2 = mkTmp();
    const ac2 = new AbortController();
    const origMkdir = fs.promises.mkdir.bind(fs.promises);
    const mkdirSpy = vi.spyOn(fs.promises, "mkdir").mockImplementationOnce(async (...args) => {
      const res = await origMkdir(...args);
      ac2.abort();
      return res;
    });
    try {
      await expect(
        prepareCliTransport(baseCtx(wd2, { abortSignal: ac2.signal }), {}, undefined, "linux"),
      ).rejects.toThrow(/aborted/i);
      expect(fs.existsSync(path.join(wd2, ".alook", "proxy-config.json"))).toBe(false);
    } finally {
      mkdirSpy.mockRestore();
    }
  });

  it("combineAbortSignals handles missing signals and propagates aborts from either signal", () => {
    const a = new AbortController();
    const b = new AbortController();
    expect(combineAbortSignals(undefined, undefined)).toBeUndefined();
    expect(combineAbortSignals(undefined, b.signal)).toBe(b.signal);
    expect(combineAbortSignals(a.signal, undefined)).toBe(a.signal);

    const both1 = combineAbortSignals(a.signal, b.signal)!;
    expect(both1.aborted).toBe(false);
    a.abort();
    expect(both1.aborted).toBe(true);

    const c = new AbortController();
    const d = new AbortController();
    const both2 = combineAbortSignals(c.signal, d.signal)!;
    expect(both2.aborted).toBe(false);
    d.abort();
    expect(both2.aborted).toBe(true);
  });

  it("injects non-interactive git defaults into spawnEnv and injectedEnv without touching askpass or ssh", async () => {
    const wd = mkTmp();
    const { spawnEnv, injectedEnv } = await prepareCliTransport(baseCtx(wd), {}, undefined, "linux");
    for (const env of [spawnEnv, injectedEnv]) {
      expect(env.GIT_TERMINAL_PROMPT).toBe("0");
      expect(env.GCM_INTERACTIVE).toBe("never");
      expect(env.GIT_EDITOR).toBe("true");
      expect(env.GIT_SEQUENCE_EDITOR).toBe("true");
      expect(env).not.toHaveProperty("GIT_ASKPASS");
      expect(env).not.toHaveProperty("SSH_ASKPASS");
      expect(env).not.toHaveProperty("GIT_SSH_COMMAND");
    }
  });

  it("preserves explicit overrides with POSIX exact-case and win32 case-insensitive semantics", async () => {
    const wdPosix = mkTmp();
    const posixRuntime: ClaudeConfig = {
      model: { kind: "default" },
      provider: { kind: "default" },
      mode: "default",
      environment: { GIT_EDITOR: "code --wait", GIT_TERMINAL_PROMPT: "   " },
    };
    const posixCtx = baseCtx(wdPosix, {
      config: { runtimeConfig: posixRuntime },
      prepared: fakePrepared({
        base: {
          PATH: "/usr/bin",
          git_editor: "lowercase-ignored-on-posix",
          GCM_INTERACTIVE: "",
          GIT_SEQUENCE_EDITOR: "nano",
        },
      }),
    });
    const posix = await prepareCliTransport(posixCtx, {}, undefined, "linux");
    expect(posix.spawnEnv.GIT_EDITOR).toBe("code --wait");
    expect(posix.spawnEnv.GIT_SEQUENCE_EDITOR).toBe("nano");
    expect(posix.spawnEnv.GIT_TERMINAL_PROMPT).toBe("0");
    expect(posix.spawnEnv.GCM_INTERACTIVE).toBe("never");
    expect(posix.injectedEnv).not.toHaveProperty("GIT_EDITOR");
    expect(posix.injectedEnv).not.toHaveProperty("GIT_SEQUENCE_EDITOR");
    expect(posix.injectedEnv.GIT_TERMINAL_PROMPT).toBe("0");
    expect(posix.injectedEnv.GCM_INTERACTIVE).toBe("never");

    // On POSIX, lowercase git_editor must NOT suppress injecting canonical GIT_EDITOR.
    const wdLower = mkTmp();
    const lowerPosix = await prepareCliTransport(
      baseCtx(wdLower, { prepared: fakePrepared({ base: { git_editor: "vim" } }) }),
      {},
      undefined,
      "linux",
    );
    expect(lowerPosix.spawnEnv.GIT_EDITOR).toBe("true");
    expect(lowerPosix.injectedEnv.GIT_EDITOR).toBe("true");

    // On win32, mixed-case non-blank overrides are preserved with zero duplicate keys,
    // and mixed-case blank keys are removed and replaced with canonical defaults.
    const wdWin = mkTmp();
    const win = await prepareCliTransport(
      baseCtx(wdWin, {
        prepared: fakePrepared({
          base: {
            Path: "C:\\Windows\\System32",
            Git_Editor: "notepad.exe",
            git_terminal_prompt: "1",
            gcm_interactive: "   ",
            Git_Sequence_Editor: "",
          },
        }),
      }),
      {},
      undefined,
      "win32",
    );
    expect(win.spawnEnv.Git_Editor).toBe("notepad.exe");
    expect(win.spawnEnv).not.toHaveProperty("GIT_EDITOR");
    expect(win.spawnEnv.git_terminal_prompt).toBe("1");
    expect(win.spawnEnv).not.toHaveProperty("GIT_TERMINAL_PROMPT");
    expect(win.spawnEnv.GCM_INTERACTIVE).toBe("never");
    expect(win.spawnEnv).not.toHaveProperty("gcm_interactive");
    expect(win.spawnEnv.GIT_SEQUENCE_EDITOR).toBe("true");
    expect(win.spawnEnv).not.toHaveProperty("Git_Sequence_Editor");
    expect(win.injectedEnv).not.toHaveProperty("GIT_EDITOR");
    expect(win.injectedEnv).not.toHaveProperty("GIT_TERMINAL_PROMPT");
    expect(win.injectedEnv.GCM_INTERACTIVE).toBe("never");
    expect(win.injectedEnv.GIT_SEQUENCE_EDITOR).toBe("true");
  });

  it("real git subprocess resolves GIT_EDITOR and GIT_SEQUENCE_EDITOR to true without hanging", async () => {
    const wd = mkTmp();
    const { spawnEnv } = await prepareCliTransport(
      baseCtx(wd, {
        prepared: fakePrepared({
          base: {
            ...process.env,
            GIT_TERMINAL_PROMPT: undefined,
            GCM_INTERACTIVE: undefined,
            GIT_EDITOR: undefined,
            GIT_SEQUENCE_EDITOR: undefined,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: path.join(wd, "empty-gitconfig"),
          },
          identityProtected: {
            GIT_AUTHOR_NAME: "Test Author",
            GIT_AUTHOR_EMAIL: "author@example.com",
            GIT_COMMITTER_NAME: "Test Committer",
            GIT_COMMITTER_EMAIL: "committer@example.com",
          },
        }),
      }),
    );
    const git = (args: string[]) => execFileSync("git", args, {
      cwd: wd,
      env: spawnEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
      windowsHide: true,
    }).trim();

    git(["init"]);
    // Set failing/blocking repo-local editors to prove env defaults override them cleanly.
    git(["config", "core.editor", "exit 99"]);
    git(["config", "sequence.editor", "exit 99"]);
    expect(git(["var", "GIT_EDITOR"])).toBe("true");
    expect(git(["var", "GIT_SEQUENCE_EDITOR"])).toBe("true");

    fs.writeFileSync(path.join(wd, "file.txt"), "v1\n");
    git(["add", "file.txt"]);
    git(["commit", "-m", "initial"]);
    fs.writeFileSync(path.join(wd, "file.txt"), "v2\n");
    git(["add", "file.txt"]);
    git(["commit", "-m", "second"]);

    // Commit amend without -m invokes GIT_EDITOR; interactive rebase invokes GIT_SEQUENCE_EDITOR.
    git(["commit", "--amend"]);
    git(["rebase", "-i", "HEAD~1"]);
    expect(git(["rev-list", "--count", "HEAD"])).toBe("2");
  });
});

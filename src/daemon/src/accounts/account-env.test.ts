import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRuntimeConfig } from "@alook/shared";
import { CredentialBroker } from "../credentials/credential-proxy.js";
import { createDaemonTelemetry } from "../daemon/daemon-telemetry.js";
import { createLogger } from "../logger.js";
import { createDaemonAgentDriverHost } from "../manager/agent-driver-host.js";
import type { HostLaunchContext } from "../manager/host-context.js";
import { createWorkDriverHost } from "../work-threads/session-helpers.js";
import { applyAccountEnvToBase, createAccountEnvResolver, mirrorCodexConfigToml, resolveAccountEnvPatch } from "./account-env.js";
import { AccountStore, AccountStoreError } from "./account-store.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "account-env-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeContext(
  broker: CredentialBroker,
  overrides: Partial<HostLaunchContext> = {},
): HostLaunchContext {
  return {
    agentId: "agent_1",
    launchId: "launch_1",
    workingDirectory: makeTmp(),
    standingPrompt: "",
    prompt: "",
    agentCliPath: process.execPath,
    credentialProxy: {
      broker,
      proxyUrl: "http://127.0.0.1:9/proxy",
      runnerKey: "runner-test",
      capabilities: ["send", "read"],
    },
    config: {},
    ...overrides,
  };
}

describe("account-env & dual launch injection", () => {
  it("returns empty patch when Default account is active", () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    expect(resolveAccountEnvPatch(store, "claude")).toEqual({ pool: "claude", accountId: null, env: {}, stripKeys: [] });
    expect(resolveAccountEnvPatch(store, "codex-cli")).toEqual({ pool: "codex", accountId: null, env: {}, stripKeys: [] });
    expect(resolveAccountEnvPatch(store, "agy")).toEqual({ pool: "agy", accountId: null, env: {}, stripKeys: [] });
  });

  it("injects Claude account env into both agent-driver-host and work-threads, strips CLAUDE_CODE_OAUTH_TOKEN case-insensitively, and yields to custom_endpoint", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const { account, homeDir } = store.addOrUpdateAccount("claude", { id: "acc_c1", label: "Claude 1" });
    store.switchAccount("claude", account.id);
    const resolveAccountEnv = createAccountEnvResolver(store, { hostHomeDir: root });

    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "host-oauth-token");
    vi.stubEnv("claude_config_dir", "/stale/lowercase/dir");
    const broker = new CredentialBroker({ upstreamBaseUrl: "https://upstream.test", voucherDir: makeTmp() });

    // 1. Daemon bot launch (no custom endpoint) -> injects CLAUDE_CONFIG_DIR & strips lowercase collision + OAuth token
    const botCtx = makeContext(broker, {
      resolveAccountEnv,
      config: { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }) },
    });
    const botPrepared = await createDaemonAgentDriverHost(botCtx).prepareExecution({
      backend: "claude",
      launchId: "l1",
      workingDirectory: botCtx.workingDirectory,
    });
    expect(botPrepared.ok).toBe(true);
    if (!botPrepared.ok) return;
    expect(botPrepared.resource.environmentLayers.hostStatic).toEqual({ CLAUDE_CONFIG_DIR: homeDir });
    expect(botPrepared.resource.environmentLayers.base).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(botPrepared.resource.environmentLayers.base).not.toHaveProperty("claude_config_dir");
    await botPrepared.resource.release({ reason: "normal", signal: new AbortController().signal, deadlineAt: Date.now() + 100 });

    // 2. Daemon bot launch WITH custom provider -> does NOT override or strip
    const customCtx = makeContext(broker, {
      resolveAccountEnv,
      config: {
        runtimeConfig: {
          ...makeRuntimeConfig({ runtime: "claude" }),
          provider: { kind: "custom", apiUrl: "https://proxy.example", apiKey: "sk-custom" },
        },
      },
    });
    const customPrepared = await createDaemonAgentDriverHost(customCtx).prepareExecution({
      backend: "claude",
      launchId: "l2",
      workingDirectory: customCtx.workingDirectory,
    });
    expect(customPrepared.ok).toBe(true);
    if (!customPrepared.ok) return;
    expect(customPrepared.resource.environmentLayers.hostStatic).toEqual({});
    expect(customPrepared.resource.environmentLayers.base.CLAUDE_CODE_OAUTH_TOKEN).toBe("host-oauth-token");
    await customPrepared.resource.release({ reason: "normal", signal: new AbortController().signal, deadlineAt: Date.now() + 100 });

    // 3. Work thread launch (both with and without CLI credential)
    const patch = resolveAccountEnv("claude", { hasCustomEndpoint: false });
    const workHostWithCli = createWorkDriverHost("wt_1", {
      broker,
      proxyUrl: "http://127.0.0.1:9/proxy",
      machineKey: "cmk_test",
    }, patch);
    const workPrepared = await workHostWithCli.prepareExecution({
      backend: "claude",
      launchId: "w1",
      workingDirectory: root,
    });
    expect(workPrepared.ok).toBe(true);
    if (!workPrepared.ok) return;
    expect(workPrepared.resource.environmentLayers.hostStatic).toEqual({ CLAUDE_CONFIG_DIR: homeDir });
    expect(workPrepared.resource.environmentLayers.base).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(workPrepared.resource.environmentLayers.base).not.toHaveProperty("claude_config_dir");
    await workPrepared.resource.release({ reason: "normal", signal: new AbortController().signal, deadlineAt: Date.now() + 100 });

    const workHostDefault = createWorkDriverHost("wt_2", undefined, patch);
    const workDefaultPrepared = await workHostDefault.prepareExecution({
      backend: "claude",
      launchId: "w2",
      workingDirectory: root,
    });
    expect(workDefaultPrepared.ok).toBe(true);
    if (!workDefaultPrepared.ok) return;
    expect(workDefaultPrepared.resource.environmentLayers.base.CLAUDE_CONFIG_DIR).toBe(homeDir);
    expect(workDefaultPrepared.resource.environmentLayers.base).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    await workDefaultPrepared.resource.release({ reason: "normal", signal: new AbortController().signal, deadlineAt: Date.now() + 100 });
  });

  it("shares Codex pool across codex-cli/codex-app, strips API keys, copies config.toml atomically at 0600 without following symlinks", () => {
    const root = makeTmp();
    mkdirSync(join(root, ".codex"), { recursive: true });
    writeFileSync(join(root, ".codex", "config.toml"), 'cli_auth_credentials_store = "keyring"\napproval_policy = "never"\n');
    writeFileSync(join(root, ".codex", "auth.json"), JSON.stringify({ secret: "host-only" }));

    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const { account: codexAcct, homeDir: codexHome } = store.addOrUpdateAccount("codex", { id: "acc_x", label: "Codex Alt" });
    store.switchAccount("codex", codexAcct.id);

    const cliPatch = resolveAccountEnvPatch(store, "codex-cli", { hostHomeDir: root });
    const appPatch = resolveAccountEnvPatch(store, "codex-app", { hostHomeDir: root });
    expect(cliPatch).toEqual({
      pool: "codex",
      accountId: codexAcct.id,
      env: { CODEX_HOME: codexHome },
      stripKeys: ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "OPENAI_ORG_ID", "OPENAI_ORGANIZATION"],
    });
    expect(appPatch).toEqual(cliPatch);
    const mirroredToml = readFileSync(join(codexHome, "config.toml"), "utf8");
    expect(mirroredToml).toContain('cli_auth_credentials_store = "file"');
    expect(mirroredToml).not.toContain('"keyring"');
    expect(mirroredToml).toContain("approval_policy");
    expect(existsSync(join(codexHome, "auth.json"))).toBe(false);

    // Unchanged source skips rewriting config.toml (preserves inode); loosened mode or modified source rewrites it
    const tomlPath = join(codexHome, "config.toml");
    const beforeIno = statSync(tomlPath).ino;
    resolveAccountEnvPatch(store, "codex-cli", { hostHomeDir: root });
    expect(statSync(tomlPath).ino).toBe(beforeIno);
    if (process.platform !== "win32") {
      chmodSync(tomlPath, 0o644);
      expect(statSync(tomlPath).mode & 0o777).toBe(0o644);
      resolveAccountEnvPatch(store, "codex-cli", { hostHomeDir: root });
      expect(statSync(tomlPath).mode & 0o777).toBe(0o600);

      chmodSync(tomlPath, 0o400);
      expect(statSync(tomlPath).mode & 0o777).toBe(0o400);
      resolveAccountEnvPatch(store, "codex-cli", { hostHomeDir: root });
      expect(statSync(tomlPath).mode & 0o777).toBe(0o600);
    }
    writeFileSync(join(root, ".codex", "config.toml"), 'approval_policy = "on-request"\n');
    resolveAccountEnvPatch(store, "codex-cli", { hostHomeDir: root });
    expect(readFileSync(tomlPath, "utf8")).toContain('approval_policy = "on-request"');
    if (process.platform !== "win32") {
      expect(statSync(join(codexHome, "config.toml")).mode & 0o777).toBe(0o600);
    }

    // Refuses to overwrite a symlink at destination
    const victimFile = join(root, "victim.txt");
    writeFileSync(victimFile, "do-not-overwrite");
    const symTargetDir = makeTmp();
    symlinkSync(victimFile, join(symTargetDir, "config.toml"));
    mirrorCodexConfigToml(root, symTargetDir);
    expect(readFileSync(victimFile, "utf8")).toBe("do-not-overwrite");

    // Case-insensitive API key, base URL, and target key stripping + UTF-8 BOM stripping in config.toml
    const merged = applyAccountEnvToBase({ openai_api_key: "sk-x", openai_base_url: "https://proxy.test", codex_home: "/old" }, cliPatch);
    expect(merged).toEqual({ CODEX_HOME: codexHome });
    writeFileSync(join(root, ".codex", "config.toml"), '\uFEFFcli_auth_credentials_store = "keyring"\nmodel = "gpt-5"\n');
    mirrorCodexConfigToml(root, codexHome);
    const bomCleaned = readFileSync(join(codexHome, "config.toml"), "utf8");
    expect(bomCleaned.startsWith('cli_auth_credentials_store = "file"\n')).toBe(true);
    expect(bomCleaned.includes("\uFEFF")).toBe(false);

    const { account: agyAcct, homeDir: agyHome } = store.addOrUpdateAccount("agy", { id: "acc_g", label: "Agy Alt" });
    store.switchAccount("agy", agyAcct.id);
    const agyPatch = resolveAccountEnvPatch(store, "agy", { hostHomeDir: root, getAgyVersion: () => "1.5.16" });
    expect(agyPatch).toMatchObject({
      pool: "agy",
      accountId: agyAcct.id,
      env: { GEMINI_HOME: agyHome, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
    });
    expect(agyPatch.stripKeys).toEqual(expect.arrayContaining([
      "AGY_ENABLE_SHARED_SERVER",
      "AGY_ADC_AUTH",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_GEMINI_BASE_URL",
    ]));
    expect(agyPatch.stripPrefixes).toEqual(["ANTIGRAVITY_", "JETSKI_", "GOOGLE_CLOUD_", "GCLOUD_"]);
    const agyMerged = applyAccountEnvToBase({
      AGY_ENABLE_SHARED_SERVER: "1",
      ANTIGRAVITY_APP_DATA_DIR: "/host/agy",
      JETSKI_SESSION: "leak",
      PATH: "/usr/bin",
    }, agyPatch);
    expect(agyMerged).toEqual({
      PATH: "/usr/bin",
      GEMINI_HOME: agyHome,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    });
  });

  it("fails closed with AGY_VERSION_UNSUPPORTED when agy is downgraded below 1.5.16 after enrollment", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const { account } = store.addOrUpdateAccount("agy", { id: "acc_agy", label: "Agy" });
    store.switchAccount("agy", account.id);

    expect(() => resolveAccountEnvPatch(store, "agy", { hostHomeDir: root, getAgyVersion: () => "1.5.15" }))
      .toThrow(AccountStoreError);
    expect(() => resolveAccountEnvPatch(store, "agy", { hostHomeDir: root, getAgyVersion: () => null }))
      .toThrow(expect.objectContaining({ code: "AGY_VERSION_UNSUPPORTED" }));

    const broker = new CredentialBroker({ upstreamBaseUrl: "https://upstream.test", voucherDir: makeTmp() });
    const host = createDaemonAgentDriverHost(makeContext(broker, {
      resolveAccountEnv: createAccountEnvResolver(store, { hostHomeDir: root, getAgyVersion: () => "1.5.15" }),
      config: { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) },
    }));
    const prepared = await host.prepareExecution({ backend: "agy", launchId: "l_agy", workingDirectory: root });
    expect(prepared).toEqual({
      ok: false,
      error: expect.objectContaining({ code: "AGY_VERSION_UNSUPPORTED", retryable: false }),
    });
  });

  it("isolates Devin (POSIX XDG + Windows APPDATA) and OpenCode (XDG + OPENCODE_DB + empty OPENCODE_AUTH_CONTENT)", () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const { account: devinAcct, homeDir: devinHome } = store.addOrUpdateAccount("devin", { id: "acc_devin", label: "Devin Alt" });
    store.switchAccount("devin", devinAcct.id);

    const devinPosix = resolveAccountEnvPatch(store, "devin", { hostHomeDir: root, platform: "darwin" });
    expect(devinPosix).toEqual({
      pool: "devin",
      accountId: devinAcct.id,
      env: {
        XDG_DATA_HOME: join(devinHome, "data"),
        XDG_STATE_HOME: join(devinHome, "state"),
      },
      stripKeys: ["WINDSURF_API_KEY", "DEVIN_HOME"],
    });
    expect(existsSync(join(devinHome, "data"))).toBe(true);
    expect(existsSync(join(devinHome, "state"))).toBe(true);
    expect(applyAccountEnvToBase({ windsurf_api_key: "secret", DEVIN_HOME: "/host", KEEP: "1" }, devinPosix)).toEqual({
      KEEP: "1",
      XDG_DATA_HOME: join(devinHome, "data"),
      XDG_STATE_HOME: join(devinHome, "state"),
    });

    const devinWin = resolveAccountEnvPatch(store, "devin", { hostHomeDir: root, platform: "win32" });
    expect(devinWin.env).toEqual({
      APPDATA: join(devinHome, "data"),
      XDG_DATA_HOME: join(devinHome, "data"),
      XDG_STATE_HOME: join(devinHome, "state"),
    });

    const { account: ocAcct, homeDir: ocHome } = store.addOrUpdateAccount("opencode", { id: "acc_oc", label: "OpenCode Alt" });
    store.switchAccount("opencode", ocAcct.id);
    const ocLaunch = resolveAccountEnvPatch(store, "opencode", { hostHomeDir: root, platform: "linux" });
    expect(ocLaunch).toEqual({
      pool: "opencode",
      accountId: ocAcct.id,
      env: {
        XDG_DATA_HOME: join(ocHome, "data"),
        XDG_STATE_HOME: join(ocHome, "state"),
        OPENCODE_DB: "opencode.db",
        OPENCODE_AUTH_CONTENT: "",
      },
      stripKeys: ["OPENCODE_API_KEY"],
    });
    expect(applyAccountEnvToBase({
      OPENCODE_API_KEY: "sk-host",
      OPENCODE_AUTH_CONTENT: '{"openai":{"type":"api","key":"host"}}',
      OPENCODE_DB: "/other/custom.db",
    }, ocLaunch)).toEqual({
      XDG_DATA_HOME: join(ocHome, "data"),
      XDG_STATE_HOME: join(ocHome, "state"),
      OPENCODE_DB: "opencode.db",
      OPENCODE_AUTH_CONTENT: "",
    });
  });

  it("merges NO_PROXY cleanly, scopes SOCKS mirroring to agy across driver-host/work-threads/telemetry, and does not mutate work-thread baseEnv", async () => {
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("HTTPS_PROXY", "");
    vi.stubEnv("ALL_PROXY", "socks5h://127.0.0.1:1080");
    if (process.platform === "win32") {
      vi.stubEnv("NO_PROXY", "*.corp.local,10.0.0.0/8");
    } else {
      vi.stubEnv("NO_PROXY", "*.corp.local");
      vi.stubEnv("no_proxy", "10.0.0.0/8");
    }

    const broker = new CredentialBroker({ upstreamBaseUrl: "https://upstream.test", voucherDir: makeTmp() });
    const agyHost = createDaemonAgentDriverHost(makeContext(broker, {
      config: { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) },
    }));
    const agyPrep = await agyHost.prepareExecution({ backend: "agy", launchId: "l-agy", workingDirectory: makeTmp() });
    expect(agyPrep.ok).toBe(true);
    if (!agyPrep.ok) return;
    expect(agyPrep.resource.environmentLayers.base.HTTPS_PROXY).toBe("socks5h://127.0.0.1:1080");
    expect(agyPrep.resource.environmentLayers.networkProtected.NO_PROXY).toContain("*.corp.local");
    expect(agyPrep.resource.environmentLayers.networkProtected.NO_PROXY).toContain("10.0.0.0/8");
    expect(agyPrep.resource.environmentLayers.networkProtected.NO_PROXY).toContain("::1");
    await agyPrep.resource.release({ reason: "normal", signal: new AbortController().signal, deadlineAt: Date.now() + 100 });

    const claudeHost = createDaemonAgentDriverHost(makeContext(broker, {
      config: { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }) },
    }));
    const claudePrep = await claudeHost.prepareExecution({ backend: "claude", launchId: "l-claude", workingDirectory: makeTmp() });
    expect(claudePrep.ok).toBe(true);
    if (!claudePrep.ok) return;
    expect(claudePrep.resource.environmentLayers.base.HTTPS_PROXY || undefined).toBeUndefined();
    await claudePrep.resource.release({ reason: "normal", signal: new AbortController().signal, deadlineAt: Date.now() + 100 });

    // Work thread with & without CLI credential: clones baseEnv per prepareExecution and mirrors SOCKS only for agy
    const workAgyNoCli = createWorkDriverHost("wt_agy_nocli", undefined, undefined, "agy");
    const noCliPrep1 = await workAgyNoCli.prepareExecution({ backend: "agy", launchId: "w1", workingDirectory: makeTmp() });
    expect(noCliPrep1.ok).toBe(true);
    if (noCliPrep1.ok) {
      expect(noCliPrep1.resource.environmentLayers.base.HTTPS_PROXY).toBe("socks5h://127.0.0.1:1080");
      noCliPrep1.resource.environmentLayers.base.MUTATED = "1";
    }
    const noCliPrep2 = await workAgyNoCli.prepareExecution({ backend: "agy", launchId: "w2", workingDirectory: makeTmp() });
    expect(noCliPrep2.ok).toBe(true);
    if (noCliPrep2.ok) expect(noCliPrep2.resource.environmentLayers.base.MUTATED).toBeUndefined();

    const workAgyCli = createWorkDriverHost("wt_agy_cli", {
      broker, proxyUrl: "http://127.0.0.1:9/proxy", machineKey: "cmk_test",
    }, undefined, "agy");
    const cliPrep = await workAgyCli.prepareExecution({ backend: "agy", launchId: "w3", workingDirectory: makeTmp() });
    expect(cliPrep.ok).toBe(true);
    if (cliPrep.ok) {
      expect(cliPrep.resource.environmentLayers.base.HTTPS_PROXY).toBe("socks5h://127.0.0.1:1080");
      expect(cliPrep.resource.environmentLayers.networkProtected.NO_PROXY).toContain("*.corp.local");
      await cliPrep.resource.release({ reason: "normal", signal: new AbortController().signal, deadlineAt: Date.now() + 100 });
    }

    // Daemon telemetry injects mirrored SOCKS env for agy quota reads (both with & without prebuilt readOptions.env)
    const seenEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const telemetry = createDaemonTelemetry({
      opts: {
        providerQuotaReader: async (_backend, readOpts) => {
          seenEnvs.push(readOpts?.env);
          return null;
        },
      },
      workingDirectoryBase: makeTmp(),
      log: createLogger("test-proxy-telemetry"),
      isStopping: () => false,
      getManager: () => null,
      getChannel: () => null,
      getRouter: () => null,
    });
    telemetry.refreshMachineQuota("agy");
    await vi.waitFor(() => expect(seenEnvs).toHaveLength(1));
    expect(seenEnvs[0]?.HTTPS_PROXY).toBe("socks5h://127.0.0.1:1080");
    await telemetry.sealAndDrain();

    const activeEnv: NodeJS.ProcessEnv = { ALL_PROXY: "socks5h://127.0.0.1:1082" };
    const telemetryWithAcct = createDaemonTelemetry({
      opts: {
        providerQuotaReader: async (_backend, readOpts) => {
          seenEnvs.push(readOpts?.env);
          return null;
        },
      },
      workingDirectoryBase: makeTmp(),
      log: createLogger("test-proxy-telemetry-active"),
      isStopping: () => false,
      getManager: () => null,
      getChannel: () => null,
      getRouter: () => null,
      accountCoordinator: {
        resolveActiveQuotaReadTarget: () => ({ kind: "active", accountId: "acc_1", readOptions: { env: activeEnv } }),
        isActiveAccount: () => true,
        tagObservation: (_b, obs) => obs,
        observeActiveQuota: async () => false,
      },
    });
    telemetryWithAcct.refreshMachineQuota("agy");
    await vi.waitFor(() => expect(seenEnvs).toHaveLength(2));
    expect(seenEnvs[1]?.HTTPS_PROXY).toBe("socks5h://127.0.0.1:1082");
    await telemetryWithAcct.sealAndDrain();
  });
});

import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createPiSessionDependencies, loadPiSdkModule, type PiSdkModule, type PiSdkLoader, type PiModelRuntime } from "./session-deps.js";
import type { AdapterLaunchContext } from "../../internal/adapter.js";
import type { PiConfig } from "../../contract.js";
import { fakeLaunchContext, fakePrepared } from "../../testing/adapter-fixture.js";

const tmpDirs: string[] = [];
function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sdk-deps-"));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function baseCtx(overrides: Partial<AdapterLaunchContext> = {}): AdapterLaunchContext {
  return fakeLaunchContext("pi", mkTmp(), {
    prepared: fakePrepared({
      networkProtected: { ALOOK_PROXY_URL: "http://127.0.0.1:9/proxy" },
      credentialSensitive: { ALOOK_PROXY_TOKEN_FILE: "/tmp/voucher" },
    }),
    ...overrides,
  });
}

function piConfig(overrides: Partial<PiConfig> = {}): PiConfig {
  return {
    model: { kind: "default" },
    provider: { kind: "default" },
    ...overrides,
  };
}

/** A fake SDK module — never touches the real @earendil-works/pi-coding-agent. */
function fakeSdk(opts: {
  sessionDir?: string;
  sessionDirEntries?: string[];
  /** Simulate the real vendor barrel, which does NOT export getDefaultSessionDir. */
  omitGetDefaultSessionDir?: boolean;
  agentDir?: string;
} = {}): {
  loader: PiSdkLoader;
  setRuntimeApiKey: ReturnType<typeof vi.fn>;
  getModel: ReturnType<typeof vi.fn>;
  modelRuntime: PiModelRuntime;
  createModelRuntime: ReturnType<typeof vi.fn>;
  sessionManagerCreate: ReturnType<typeof vi.fn>;
  sessionManagerOpen: ReturnType<typeof vi.fn>;
  sessionManagerContinueRecent: ReturnType<typeof vi.fn>;
  getDefaultSessionDir: ReturnType<typeof vi.fn>;
  createBashToolDefinition: ReturnType<typeof vi.fn>;
  createAgentSession: ReturnType<typeof vi.fn>;
} {
  const setRuntimeApiKey = vi.fn().mockResolvedValue(undefined);
  const getModel = vi.fn().mockReturnValue({ provider: "google", id: "gemini-2.5-pro" });
  const sessionManagerCreate = vi.fn().mockReturnValue({ tag: "fresh" });
  const sessionManagerOpen = vi.fn().mockReturnValue({ tag: "opened" });
  const sessionManagerContinueRecent = vi.fn().mockReturnValue({ tag: "continued" });
  const sessionDir = opts.sessionDir ?? mkTmp();
  if (opts.sessionDirEntries) {
    for (const entry of opts.sessionDirEntries) {
      fs.writeFileSync(path.join(sessionDir, entry), "");
    }
  }
  const getDefaultSessionDir = vi.fn().mockReturnValue(sessionDir);
  const createBashToolDefinition = vi.fn().mockReturnValue({ name: "bash" });
  const createAgentSession = vi.fn().mockResolvedValue({ session: { sessionId: "sess-from-sdk" } });

  const modelRuntime: PiModelRuntime = { setRuntimeApiKey, getModel, getAvailable: async () => [] };
  const createModelRuntime = vi.fn().mockResolvedValue(modelRuntime);
  const sdk: PiSdkModule = {
    ModelRuntime: { create: createModelRuntime },
    SessionManager: {
      create: sessionManagerCreate,
      open: sessionManagerOpen,
      continueRecent: sessionManagerContinueRecent,
    },
    ...(opts.omitGetDefaultSessionDir ? {} : { getDefaultSessionDir }),
    ...(opts.agentDir ? { getAgentDir: () => opts.agentDir! } : {}),
    createBashToolDefinition,
    createAgentSession,
  };
  return {
    loader: async () => sdk,
    modelRuntime,
    createModelRuntime,
    setRuntimeApiKey,
    getModel,
    sessionManagerCreate,
    sessionManagerOpen,
    sessionManagerContinueRecent,
    getDefaultSessionDir,
    createBashToolDefinition,
    createAgentSession,
  };
}

describe("createPiSessionDependencies — buildSpawnEnv", () => {
  it("delegates to prepareCliTransport: writes proxy-config.json, strips proxy vars from child env, and prepends the wrapper bin dir to PATH", async () => {
    const wd = mkTmp();
    const host = path.join(wd, "host-alook.js");
    fs.writeFileSync(host, "#!/usr/bin/env node\n", { mode: 0o755 });
    const ctx = baseCtx({
      workingDirectory: wd,
      prepared: {
        ...fakePrepared({
          networkProtected: { ALOOK_PROXY_URL: "http://127.0.0.1:9/proxy" },
          credentialSensitive: { ALOOK_PROXY_TOKEN_FILE: "/tmp/voucher" },
        }),
        executablePath: host,
      },
    });
    const deps = createPiSessionDependencies(ctx, fakeSdk().loader);

    const env = await deps.buildSpawnEnv();

    expect(env).not.toHaveProperty("ALOOK_PROXY_URL");
    expect(env).not.toHaveProperty("ALOOK_PROXY_TOKEN_FILE");
    expect(env).not.toHaveProperty("ALOOK_PROXY_CONFIG");
    expect((env.PATH ?? "").split(path.delimiter)[0]).toContain(path.join(".alook", "bin"));
    expect(JSON.parse(fs.readFileSync(path.join(wd, ".alook", "proxy-config.json"), "utf8"))).toEqual({
      proxyUrl: "http://127.0.0.1:9/proxy",
      tokenFile: "/tmp/voucher",
    });
  });
});

describe("createPiSessionDependencies — createAgentSession", () => {
  it("starts a session with the same registry and auth storage used for model selection on registry-only SDKs", async () => {
    const fake = fakeSdk();
    const sdk = await fake.loader();
    const authStorage = { setRuntimeApiKey: vi.fn() };
    const model = { provider: "google", id: "gemini-2.5-pro" };
    const modelRegistry = { find: vi.fn(() => model), getAvailable: () => [] };
    const createRegistry = vi.fn(() => modelRegistry);
    const ctx = baseCtx({
      config: { runtimeConfig: piConfig({ provider: { kind: "builtin", providerId: "google", apiKey: "test-key" } }) },
    });
    const deps = createPiSessionDependencies(ctx, async () => ({
      ...sdk,
      ModelRuntime: undefined,
      AuthStorage: { create: () => authStorage },
      ModelRegistry: { create: createRegistry },
    }));

    await deps.createAgentSession({ cwd: ctx.workingDirectory, model: "google/gemini-2.5-pro", spawnEnv: {} });

    expect(createRegistry).toHaveBeenCalledExactlyOnceWith(authStorage);
    expect(authStorage.setRuntimeApiKey).toHaveBeenCalledExactlyOnceWith("google", "test-key");
    expect(modelRegistry.find).toHaveBeenCalledExactlyOnceWith("google", "gemini-2.5-pro");
    const options = fake.createAgentSession.mock.calls[0][0];
    expect(options.model).toBe(model);
    expect(options.authStorage).toBe(authStorage);
    expect(options.modelRegistry).toBe(modelRegistry);
    expect(options).not.toHaveProperty("modelRuntime");
  });

  it("rejects an SDK with neither ModelRuntime nor the registry pair before starting a session", async () => {
    const fake = fakeSdk();
    const ctx = baseCtx();
    const deps = createPiSessionDependencies(ctx, async () => ({
      ...await fake.loader(),
      ModelRuntime: undefined,
      AuthStorage: undefined,
      ModelRegistry: undefined,
    }));

    await expect(deps.createAgentSession({ cwd: ctx.workingDirectory, spawnEnv: {} })).rejects.toThrow(
      "Pi SDK is missing ModelRuntime or the AuthStorage and ModelRegistry pair",
    );
    expect(fake.createAgentSession).not.toHaveBeenCalled();
  });

  it("keeps the SDK default model and user credentials when neither is overridden", async () => {
    const fake = fakeSdk();
    const authStorage = { setRuntimeApiKey: vi.fn() };
    const modelRegistry = { find: vi.fn(), getAvailable: () => [] };
    const ctx = baseCtx();
    const deps = createPiSessionDependencies(ctx, async () => ({
      ...await fake.loader(),
      ModelRuntime: undefined,
      AuthStorage: { create: () => authStorage },
      ModelRegistry: { create: () => modelRegistry },
    }));

    await deps.createAgentSession({ cwd: ctx.workingDirectory, spawnEnv: {} });

    expect(authStorage.setRuntimeApiKey).not.toHaveBeenCalled();
    expect(modelRegistry.find).not.toHaveBeenCalled();
    expect(fake.createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      authStorage, modelRegistry, model: undefined,
    }));
  });

  it("waits for native runtime creation before credential, model or session access", async () => {
    const fake = fakeSdk();
    let release!: (runtime: PiModelRuntime) => void;
    fake.createModelRuntime.mockReturnValue(new Promise<PiModelRuntime>((resolve) => { release = resolve; }));
    const ctx = baseCtx({
      config: { runtimeConfig: piConfig({ provider: { kind: "builtin", providerId: "google", apiKey: "held-key" } }) },
    });
    const pending = createPiSessionDependencies(ctx, fake.loader).createAgentSession({
      cwd: ctx.workingDirectory, model: "google/gemini-2.5-pro", spawnEnv: {},
    });

    await vi.waitFor(() => expect(fake.createModelRuntime).toHaveBeenCalledOnce());
    expect(fake.setRuntimeApiKey).not.toHaveBeenCalled();
    expect(fake.getModel).not.toHaveBeenCalled();
    expect(fake.createAgentSession).not.toHaveBeenCalled();
    release(fake.modelRuntime);
    await pending;
    expect(fake.createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ modelRuntime: fake.modelRuntime }));
  });

  it("rejects failed runtime creation without creating an SDK session", async () => {
    const fake = fakeSdk();
    const failure = new Error("runtime creation failed");
    fake.createModelRuntime.mockRejectedValue(failure);
    const ctx = baseCtx();

    const createAuth = vi.fn();
    const load = async () => ({
      ...await fake.loader(),
      AuthStorage: { create: createAuth },
      ModelRegistry: { create: vi.fn() },
    });
    await expect(createPiSessionDependencies(ctx, load).createAgentSession({
      cwd: ctx.workingDirectory, model: "google/gemini-2.5-pro", spawnEnv: {},
    })).rejects.toBe(failure);
    expect(createAuth).not.toHaveBeenCalled();
    expect(fake.getModel).not.toHaveBeenCalled();
    expect(fake.createAgentSession).not.toHaveBeenCalled();
  });

  it("waits for runtime credential synchronization before selecting a model and creating a session", async () => {
    const fake = fakeSdk();
    let release!: () => void;
    fake.setRuntimeApiKey.mockReturnValue(new Promise<void>((resolve) => { release = resolve; }));
    const ctx = baseCtx({
      config: { runtimeConfig: piConfig({ provider: { kind: "builtin", providerId: "google", apiKey: "held-key" } }) },
    });
    const pending = createPiSessionDependencies(ctx, fake.loader).createAgentSession({
      cwd: ctx.workingDirectory, model: "google/gemini-2.5-pro", spawnEnv: {},
    });

    await vi.waitFor(() => expect(fake.setRuntimeApiKey).toHaveBeenCalledWith("google", "held-key"));
    expect(fake.getModel).not.toHaveBeenCalled();
    expect(fake.createAgentSession).not.toHaveBeenCalled();
    release();
    await pending;
    expect(fake.getModel).toHaveBeenCalledWith("google", "gemini-2.5-pro");
    const options = fake.createAgentSession.mock.calls[0][0];
    expect(options.modelRuntime).toBe(fake.modelRuntime);
    expect(options).not.toHaveProperty("authStorage");
    expect(options).not.toHaveProperty("modelRegistry");
  });

  it("preserves a credential synchronization failure without creating an SDK session", async () => {
    const fake = fakeSdk();
    const failure = new Error("credential synchronization failed");
    fake.setRuntimeApiKey.mockRejectedValue(failure);
    const ctx = baseCtx({
      config: { runtimeConfig: piConfig({ provider: { kind: "builtin", providerId: "google", apiKey: "rejected-key" } }) },
    });

    await expect(createPiSessionDependencies(ctx, fake.loader).createAgentSession({
      cwd: ctx.workingDirectory, model: "google/gemini-2.5-pro", spawnEnv: {},
    })).rejects.toBe(failure);
    expect(fake.getModel).not.toHaveBeenCalled();
    expect(fake.createAgentSession).not.toHaveBeenCalled();
  });

  it("keeps concurrent launch credentials in distinct runtimes from the same SDK module", async () => {
    const shared = fakeSdk();
    const first = fakeSdk();
    const second = fakeSdk();
    shared.createModelRuntime.mockResolvedValueOnce(first.modelRuntime).mockResolvedValueOnce(second.modelRuntime);
    const contexts = ["first-key", "second-key"].map((apiKey) => baseCtx({
      config: { runtimeConfig: piConfig({ provider: { kind: "builtin", providerId: "google", apiKey } }) },
    }));

    await Promise.all(contexts.map((ctx) => createPiSessionDependencies(ctx, shared.loader).createAgentSession({
      cwd: ctx.workingDirectory, model: "google/gemini-2.5-pro", spawnEnv: {},
    })));

    expect(shared.createModelRuntime).toHaveBeenCalledTimes(2);
    expect(first.setRuntimeApiKey).toHaveBeenCalledExactlyOnceWith("google", "first-key");
    expect(second.setRuntimeApiKey).toHaveBeenCalledExactlyOnceWith("google", "second-key");
    for (const [index, runtime] of [first.modelRuntime, second.modelRuntime].entries()) {
      const call = shared.createAgentSession.mock.calls.find(([options]) => options.cwd === contexts[index]!.workingDirectory);
      expect(call?.[0].modelRuntime).toBe(runtime);
    }
  });

  it("sets the runtime API key when the runtime config carries a pi-builtin provider", async () => {
    const fake = fakeSdk();
    const ctx = baseCtx({
      config: { runtimeConfig: piConfig({ provider: { kind: "builtin", providerId: "google", apiKey: "key-123" } }) },
    });
    const deps = createPiSessionDependencies(ctx, fake.loader);

    await deps.createAgentSession({ cwd: ctx.workingDirectory, spawnEnv: {} });

    expect(fake.setRuntimeApiKey).toHaveBeenCalledWith("google", "key-123");
  });

  it("does not set a runtime API key when there is no pi-builtin provider", async () => {
    const fake = fakeSdk();
    const ctx = baseCtx();
    const deps = createPiSessionDependencies(ctx, fake.loader);

    await deps.createAgentSession({ cwd: ctx.workingDirectory, spawnEnv: {} });

    expect(fake.setRuntimeApiKey).not.toHaveBeenCalled();
  });

  it("resolves a 'provider/id' model string via modelRuntime.getModel", async () => {
    const fake = fakeSdk();
    const ctx = baseCtx();
    const deps = createPiSessionDependencies(ctx, fake.loader);

    await deps.createAgentSession({ cwd: ctx.workingDirectory, model: "google/gemini-2.5-pro", spawnEnv: {} });

    expect(fake.getModel).toHaveBeenCalledWith("google", "gemini-2.5-pro");
    expect(fake.createAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: { provider: "google", id: "gemini-2.5-pro" }, modelRuntime: fake.modelRuntime }),
    );
  });

  it("omits model (lets the SDK pick its own default) for an unparsable model string", async () => {
    const fake = fakeSdk();
    const ctx = baseCtx();
    const deps = createPiSessionDependencies(ctx, fake.loader);

    await deps.createAgentSession({ cwd: ctx.workingDirectory, model: "not-a-provider-id-pair", spawnEnv: {} });

    expect(fake.getModel).not.toHaveBeenCalled();
    expect(fake.createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ model: undefined }));
  });

  it("resumes by id: sessionId + matching rollout file → SessionManager.open(file, sessionDir, cwd)", async () => {
    const sessionDir = mkTmp();
    const fake = fakeSdk({
      sessionDir,
      sessionDirEntries: ["2026-05-01_resume-me.jsonl", "2026-01-01_someone-else.jsonl"],
    });
    const ctx = baseCtx();
    const deps = createPiSessionDependencies(ctx, fake.loader);

    await deps.createAgentSession({ cwd: ctx.workingDirectory, sessionId: "resume-me", spawnEnv: {} });

    expect(fake.getDefaultSessionDir).toHaveBeenCalledWith(ctx.workingDirectory);
    expect(fake.sessionManagerOpen).toHaveBeenCalledWith(
      path.join(sessionDir, "2026-05-01_resume-me.jsonl"),
      sessionDir,
      ctx.workingDirectory,
    );
    expect(fake.sessionManagerCreate).not.toHaveBeenCalled();
    expect(fake.sessionManagerContinueRecent).not.toHaveBeenCalled();
  });

  it.each([false, true])("refuses missing history without creating an empty same-ID session (omitHelper=%s)", async (omitGetDefaultSessionDir) => {
    const fake = fakeSdk({ sessionDir: mkTmp(), omitGetDefaultSessionDir, agentDir: mkTmp() });
    const ctx = baseCtx();
    const deps = createPiSessionDependencies(ctx, fake.loader);
    await expect(deps.createAgentSession({ cwd: ctx.workingDirectory, sessionId: "missing", spawnEnv: {} })).rejects.toMatchObject({ code: "reset_required" });
    expect(fake.sessionManagerCreate).not.toHaveBeenCalled();
    expect(fake.sessionManagerOpen).not.toHaveBeenCalled();
    expect(fake.createAgentSession).not.toHaveBeenCalled();
  });

  it("no sessionId: uses SessionManager.create(cwd) — a fresh session, unchanged from prior behavior", async () => {
    const fake = fakeSdk();
    const ctx = baseCtx();
    const deps = createPiSessionDependencies(ctx, fake.loader);

    await deps.createAgentSession({ cwd: ctx.workingDirectory, spawnEnv: {} });

    expect(fake.sessionManagerCreate).toHaveBeenCalledWith(ctx.workingDirectory);
    expect(fake.sessionManagerOpen).not.toHaveBeenCalled();
    expect(fake.sessionManagerContinueRecent).not.toHaveBeenCalled();
  });

  it("passes a customTools bash tool whose spawnHook merges the given spawnEnv on top of the base env", async () => {
    const fake = fakeSdk();
    const ctx = baseCtx();
    const deps = createPiSessionDependencies(ctx, fake.loader);
    const spawnEnv = { ALOOK_PROXY_URL: "http://proxy" };

    await deps.createAgentSession({ cwd: ctx.workingDirectory, spawnEnv });

    expect(fake.createBashToolDefinition).toHaveBeenCalledWith(
      ctx.workingDirectory,
      expect.objectContaining({ spawnHook: expect.any(Function) }),
    );
    const { spawnHook } = fake.createBashToolDefinition.mock.calls[0][1] as {
      spawnHook: (c: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => { env: NodeJS.ProcessEnv };
    };
    const result = spawnHook({
      command: "ls",
      cwd: "/tmp",
      env: {
        PATH: "/usr/bin",
        ALOOK_ACCESS_CODE: "secret-access",
        ALOOK_LOCAL_BRIDGE_TOKEN: "secret-bridge",
        ALOOK_LOCAL_BRIDGE_TOKEN_PATH: "/tmp/bridge-tok",
        ALOOK_PAGE_SERVICE_KEY: "secret-page-key",
        ALOOK_MACHINE_KEY: "cmk_parent_secret",
        ALOOK_PROXY_TOKEN: "raw-proxy-tok",
        ALOOK_PROXY_CONFIG: "/tmp/parent-proxy-config.json",
      },
    });
    expect(result.env).toEqual({ PATH: "/usr/bin", ALOOK_PROXY_URL: "http://proxy" });
  });

  it("returns the sessionId from session.sessionId when createAgentSession doesn't return one directly", async () => {
    const fake = fakeSdk();
    const ctx = baseCtx();
    const deps = createPiSessionDependencies(ctx, fake.loader);

    const result = await deps.createAgentSession({ cwd: ctx.workingDirectory, spawnEnv: {} });

    expect(result.sessionId).toBe("sess-from-sdk");
  });

  it("throws a clear error when the SDK produces no sessionId at all", async () => {
    const fake = fakeSdk();
    fake.createAgentSession.mockResolvedValue({ session: {} });
    const ctx = baseCtx();
    const deps = createPiSessionDependencies(ctx, fake.loader);

    await expect(deps.createAgentSession({ cwd: ctx.workingDirectory, spawnEnv: {} })).rejects.toThrow(/sessionId/);
  });
});

describe("loadPiSdkModule — global-install fallback", () => {
  it("falls back to resolving + import()-ing the real install dir when the bare specifier isn't resolvable (never true in this test env)", async () => {
    // The package is never a real dependency of this workspace (see the
    // sibling detection tests in pi.test.ts), so `import("@earendil-works/
    // pi-coding-agent")` genuinely rejects here — this exercises the real
    // fallback path, not a mocked one.
    const pkgDir = path.join(mkTmp(), "lib", "node_modules", "@earendil-works", "pi-coding-agent");
    fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", main: "./dist/index.js" }));
    fs.writeFileSync(path.join(pkgDir, "dist", "index.js"), "export const MARKER = 'loaded-from-global-install';\n");

    vi.resetModules();
    vi.doMock("./paths.js", () => ({
      resolvePiSdkPackageDir: () => pkgDir,
      resolvePiSdkEntryPath: () => path.join(pkgDir, "dist", "index.js"),
    }));
    const fresh = await import("./session-deps.js");

    const sdk = (await fresh.loadPiSdkModule()) as unknown as { MARKER: string };
    expect(sdk.MARKER).toBe("loaded-from-global-install");

    vi.doUnmock("./paths.js");
    vi.resetModules();
  });

  it("throws a clear error when pi isn't found on PATH either", async () => {
    vi.resetModules();
    vi.doMock("./paths.js", () => ({
      resolvePiSdkPackageDir: () => undefined,
      resolvePiSdkEntryPath: () => undefined,
    }));
    const fresh = await import("./session-deps.js");

    await expect(fresh.loadPiSdkModule()).rejects.toThrow(/pi-coding-agent/);

    vi.doUnmock("./paths.js");
    vi.resetModules();
  });

  // Regression test: a failed load must NOT be memoized forever — a daemon
  // that started before the SDK was installed (or before PATH was fixed)
  // should be able to launch a pi agent on a later attempt without a
  // restart, once `resolvePiSdkPackageDir` starts succeeding.
  it("retries from scratch after a failed load instead of replaying the same rejection forever", async () => {
    const pkgDir = path.join(mkTmp(), "lib", "node_modules", "@earendil-works", "pi-coding-agent");
    fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", main: "./dist/index.js" }));
    fs.writeFileSync(path.join(pkgDir, "dist", "index.js"), "export const MARKER = 'loaded-from-global-install-retry';\n");

    vi.resetModules();
    let resolvable = false;
    vi.doMock("./paths.js", () => ({
      resolvePiSdkPackageDir: () => (resolvable ? pkgDir : undefined),
      resolvePiSdkEntryPath: () => (resolvable ? path.join(pkgDir, "dist", "index.js") : undefined),
    }));
    const fresh = await import("./session-deps.js");

    await expect(fresh.loadPiSdkModule()).rejects.toThrow(/pi-coding-agent/);

    resolvable = true;
    const sdk = (await fresh.loadPiSdkModule()) as unknown as { MARKER: string };
    expect(sdk.MARKER).toBe("loaded-from-global-install-retry");

    vi.doUnmock("./paths.js");
    vi.resetModules();
  });
});

describe("loadPiSdkModule — grafting the vendor's getDefaultSessionDir", () => {
  /**
   * Build a package whose barrel mirrors the real vendor shape: it re-exports
   * `SessionManager` from `core/session-manager.js` but NOT the sibling
   * `getDefaultSessionDir` in that same file. This is the layout that made
   * every Pi resume throw `sdk.getDefaultSessionDir is not a function`.
   */
  function writeVendorLikePackage(opts: { withDeepHelper: boolean }): string {
    const pkgDir = path.join(mkTmp(), "lib", "node_modules", "@earendil-works", "pi-coding-agent");
    fs.mkdirSync(path.join(pkgDir, "dist", "core"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", main: "./dist/index.js" }),
    );
    fs.writeFileSync(
      path.join(pkgDir, "dist", "core", "session-manager.js"),
      [
        "export const SessionManager = { create: () => 'sm' };",
        ...(opts.withDeepHelper
          ? ["export function getDefaultSessionDir(cwd) { return '/vendor-resolved/' + cwd; }"]
          : []),
      ].join("\n") + "\n",
    );
    // The barrel names its re-exports explicitly and omits the helper.
    fs.writeFileSync(
      path.join(pkgDir, "dist", "index.js"),
      "export { SessionManager } from './core/session-manager.js';\n",
    );
    return pkgDir;
  }

  async function loadFrom(pkgDir: string) {
    vi.resetModules();
    vi.doMock("./paths.js", () => ({
      resolvePiSdkPackageDir: () => pkgDir,
      resolvePiSdkEntryPath: () => path.join(pkgDir, "dist", "index.js"),
    }));
    const fresh = await import("./session-deps.js");
    const sdk = await fresh.loadPiSdkModule();
    vi.doUnmock("./paths.js");
    vi.resetModules();
    return sdk;
  }

  it("grafts getDefaultSessionDir from the deep module when the barrel omits it", async () => {
    const sdk = await loadFrom(writeVendorLikePackage({ withDeepHelper: true }));

    expect(typeof sdk.getDefaultSessionDir).toBe("function");
    // Came from the vendor's own function, not a reimplementation.
    expect(sdk.getDefaultSessionDir!("/work/repo")).toBe("/vendor-resolved//work/repo");
  });

  it("loads without throwing when the deep module has no helper either (leaves the fallback to resolvePiSessionDir)", async () => {
    const sdk = await loadFrom(writeVendorLikePackage({ withDeepHelper: false }));

    expect(sdk.getDefaultSessionDir).toBeUndefined();
    // Still a usable SDK — a missing helper must never fail the load.
    expect(sdk.SessionManager).toBeDefined();
  });

  it("loads without throwing when core/session-manager.js doesn't exist at all", async () => {
    const pkgDir = path.join(mkTmp(), "lib", "node_modules", "@earendil-works", "pi-coding-agent");
    fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", main: "./dist/index.js" }),
    );
    fs.writeFileSync(path.join(pkgDir, "dist", "index.js"), "export const SessionManager = { create: () => 'sm' };\n");

    const sdk = await loadFrom(pkgDir);

    expect(sdk.getDefaultSessionDir).toBeUndefined();
    expect(sdk.SessionManager).toBeDefined();
  });
});

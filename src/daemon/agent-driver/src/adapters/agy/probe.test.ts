import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agySpawnSpec,
  parseAgyAcpModelCatalog,
  probeAgy,
} from "./probe.js";
import { createAgentDriverSdk } from "../../index.js";
import { readEnvCaseInsensitive } from "../../internal/utils.js";

const directories: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function directory() { const path = mkdtempSync(join(tmpdir(), "alook-agy-probe-")); directories.push(path); return path; }

function writeFakeAgy(file: string, options: {
  version?: string;
  serverVersion?: string;
  help?: string;
  helpExitCode?: number;
  helpDelayMs?: number;
  hangHelp?: boolean;
  hangInitialize?: boolean;
  oversizeInitialize?: boolean;
  callsFile?: string;
  envFile?: string;
  geminiDirFile?: string;
  clientInfoFile?: string;
  sessionNewError?: string;
  sessionNewResult?: Record<string, unknown>;
  sessionNewResults?: Array<Record<string, unknown>>;
  sessionCounterFile?: string;
  supportClose?: boolean;
}) {
  const script = `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const callsFile = ${JSON.stringify(options.callsFile ?? "")};
const envFile = ${JSON.stringify(options.envFile ?? "")};
const geminiDirFile = ${JSON.stringify(options.geminiDirFile ?? "")};
const clientInfoFile = ${JSON.stringify(options.clientInfoFile ?? "")};
const sessionCounterFile = ${JSON.stringify(options.sessionCounterFile ?? "")};
const sessionNewResults = ${JSON.stringify(options.sessionNewResults ?? null)};
if (callsFile) fs.appendFileSync(callsFile, process.argv.slice(2).join(' ') + '\\n');
if (envFile) fs.appendFileSync(envFile, String(process.env.AGY_CLI_DISABLE_AUTO_UPDATE) + '\\n');
if (process.argv.includes('--version')) {
  console.log(${JSON.stringify(options.version ?? "1.5.17")});
  process.exit(0);
}
if (process.argv.includes('--help')) {
  const finishHelp = () => {
    process.stderr.write(${JSON.stringify(options.help ?? "ACP --process-per-session --stdio")});
    ${options.hangHelp
      ? "setInterval(() => {}, 1000);"
      : `process.exitCode = ${JSON.stringify(options.helpExitCode ?? 0)};`}
  };
  const delayMs = ${JSON.stringify(options.helpDelayMs ?? 0)};
  if (delayMs > 0) setTimeout(finishHelp, delayMs);
  else finishHelp();
} else if (process.argv[2] === 'acp') {
  const dirIndex = process.argv.indexOf('--gemini-dir');
  if (geminiDirFile && dirIndex !== -1) fs.appendFileSync(geminiDirFile, (process.argv[dirIndex + 1] || '') + '\\n');
  const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\\n');
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      if (clientInfoFile) fs.writeFileSync(clientInfoFile, JSON.stringify(msg.params?.clientInfo ?? null));
      if (${JSON.stringify(Boolean(options.hangInitialize))}) return;
      if (${JSON.stringify(Boolean(options.oversizeInitialize))}) {
        process.stdout.write('x'.repeat(1024 * 1024 + 16));
        return;
      }
      send({
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: ${JSON.stringify(options.serverVersion ?? options.version ?? "1.5.17")} },
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {}, ${options.supportClose === false ? "" : "close: {},"} } },
        },
      });
    } else if (msg.method === 'session/new') {
      const err = ${JSON.stringify(options.sessionNewError ?? null)};
      if (err) {
        send({ id: msg.id, error: { code: -32000, message: err } });
      } else {
        let sequencedResult = null;
        if (Array.isArray(sessionNewResults) && sessionCounterFile) {
          const prev = fs.existsSync(sessionCounterFile) ? Number(fs.readFileSync(sessionCounterFile, 'utf8').trim() || '0') : 0;
          fs.writeFileSync(sessionCounterFile, String(prev + 1));
          sequencedResult = sessionNewResults[Math.min(prev, sessionNewResults.length - 1)] ?? null;
        }
        send({ id: msg.id, result: sequencedResult ?? ${JSON.stringify(options.sessionNewResult ?? {
          sessionId: "probe-session",
          models: {
            currentModelId: "gemini-4-neon-high",
            availableModels: [
              { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
              { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
              { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
              { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
              { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
              { modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
            ],
          },
          configOptions: [
            {
              id: "model",
              category: "model",
              type: "select",
              currentValue: "gemini-4-neon",
              options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
                { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
              ],
            },
            {
              id: "thought_level",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
                { value: "xhigh", name: "Extra" },
              ],
            },
          ],
        })} });
      }
    } else if (msg.method === 'session/close') {
      send({ id: msg.id, result: {} });
    }
  });
}
`;
  writeFileSync(file, script, { mode: 0o755 });
}

describe("official agy entry", () => {
  it("respects explicit commands and prefers PATH over the official installation", () => {
    const home = directory();
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "agy"), "installed");
    const deps = { homeDir: home, which: () => "/path/agy" };
    expect(agySpawnSpec("/custom/cli", deps, "darwin")).toMatchObject({ command: "/custom/cli", shell: false });
    expect(agySpawnSpec(undefined, deps, "darwin")).toMatchObject({ command: "/path/agy" });
    expect(agySpawnSpec(undefined, { homeDir: home, which: () => null }, "darwin")).toMatchObject({ command: join(bin, "agy") });
  });
  it("finds the Windows native installation and supports explicit shim paths", () => {
    const home = directory();
    const bin = join(home, "AppData", "Local", "agy", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "agy.exe"), "installed");
    vi.stubEnv("LOCALAPPDATA", undefined);
    expect(agySpawnSpec(undefined, { homeDir: home, which: () => null }, "win32")).toMatchObject({ command: join(bin, "agy.exe"), shell: false });
    const redirected = join(directory(), "redirected local data");
    const entry = join(redirected, "agy", "bin", "agy.exe");
    mkdirSync(join(redirected, "agy", "bin"), { recursive: true });
    writeFileSync(entry, "redirected installation");
    vi.stubEnv("LOCALAPPDATA", redirected);
    expect(agySpawnSpec(undefined, { homeDir: home, which: () => null }, "win32")).toMatchObject({ command: entry, shell: false });
    expect(agySpawnSpec(undefined, { homeDir: home, which: () => "C:\\path\\agy.exe" }, "win32")).toMatchObject({ command: "C:\\path\\agy.exe" });
    expect(agySpawnSpec("C:\\custom cli\\agy.cmd", {}, "win32")).toMatchObject({ shell: true });
  });
  it("resolves broadened Windows fallback locations in precedence order", () => {
    const home = directory();
    const localAppData = join(home, "AppData", "Local");
    const appData = join(home, "AppData", "Roaming");
    const npmCmd = join(appData, "npm", "agy.cmd");
    const npmExe = join(appData, "npm", "agy.exe");
    const userLocalExe = join(home, ".local", "bin", "agy.exe");
    const programsCmd = join(localAppData, "Programs", "Antigravity", "bin", "agy.cmd");
    const programsExe = join(localAppData, "Programs", "Antigravity", "bin", "agy.exe");
    const standaloneExe = join(localAppData, "agy", "bin", "agy.exe");
    const env = { LocalAppData: localAppData, AppData: appData };

    const resolveWith = (existing: readonly string[]) =>
      agySpawnSpec(
        undefined,
        { homeDir: home, env, which: () => null, existsSync: (p) => existing.includes(p) },
        "win32",
      );

    expect(resolveWith([npmExe])).toMatchObject({ command: npmExe, shell: false });
    expect(resolveWith([npmExe, npmCmd])).toMatchObject({ command: npmCmd, shell: true });
    expect(resolveWith([npmCmd, userLocalExe])).toMatchObject({ command: userLocalExe, shell: false });
    expect(resolveWith([userLocalExe, programsCmd])).toMatchObject({ command: programsCmd, shell: true });
    expect(resolveWith([programsCmd, programsExe])).toMatchObject({ command: programsExe, shell: false });
    expect(resolveWith([programsExe, standaloneExe])).toMatchObject({ command: standaloneExe, shell: false });
  });
  it.skipIf(process.platform === "win32")("enforces >= 1.5.1, requires actual ACP flags, and disables auto-update on every probe", async () => {
    const root = directory();
    const file = join(root, "agy");
    const envFile = join(root, "env");
    writeFakeAgy(file, { version: "1.5.17", envFile });
    expect(await probeAgy(file)).toEqual({ status: "healthy", version: "1.5.17" });
    expect(readFileSync(envFile, "utf8").trim().split("\n")).toEqual(["true", "true"]);

    for (const oldVersion of ["1.3.4", "1.4.12", "1.5.0"]) {
      writeFakeAgy(file, { version: oldVersion });
      expect(await probeAgy(file)).toEqual({
        status: "unhealthy",
        version: oldVersion,
        lastError: "agy_version_unsupported",
      });
    }

    writeFakeAgy(file, { version: "1.5.1", help: "ordinary CLI" });
    expect(await probeAgy(file)).toMatchObject({ status: "unhealthy", lastError: "agy_acp_incompatible" });
    writeFakeAgy(file, { version: "1.5.1", help: "boom", helpExitCode: 2 });
    expect(await probeAgy(file)).toMatchObject({
      status: "unhealthy",
      version: "1.5.1",
      lastError: "agy_acp_probe_failed",
    });
    writeFakeAgy(file, { version: "1.5.1", help: "x".repeat(65537) });
    expect(await probeAgy(file)).toMatchObject({
      status: "unhealthy",
      version: "1.5.1",
      lastError: "agy_acp_output_limit",
    });
    writeFakeAgy(file, { version: "1.5.1", help: "", hangHelp: true });
    expect(await probeAgy(file, false, { helpTimeoutMs: 250 })).toMatchObject({
      status: "unhealthy",
      version: "1.5.1",
      lastError: "agy_acp_probe_timeout",
    });
    writeFakeAgy(file, { version: "1.5.1", helpDelayMs: 120 });
    expect(await probeAgy(file, false, { helpTimeoutMs: 2_000 })).toEqual({
      status: "healthy",
      version: "1.5.1",
    });
    expect(await probeAgy(join(directory(), "missing"))).toMatchObject({ status: "unhealthy" });
  });
});

describe("AGY pure ACP model catalog", () => {
  it("parses ACP configOptions and models.availableModels into exact per-family reasoning efforts", () => {
    const catalog = parseAgyAcpModelCatalog({
      models: {
        currentModelId: "gemini-4-neon-high",
        availableModels: [
          { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
          { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
          { modelId: "gemini-4-neon-preview", name: "Gemini 4 Neon Preview" },
          { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
          { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
          { modelId: "gemini-4-carbon-2026", name: "Gemini 4 Carbon 2026" },
          { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
          { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          { modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
        ],
      },
      configOptions: [
        {
          id: "model",
          category: "model",
          type: "select",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
            { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
            { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ],
        },
      ],
    });
    expect(catalog).toEqual({
      updateMode: "live_next_turn",
      defaultModelId: "gemini-4-neon",
      models: [
        {
          id: "gemini-4-neon",
          displayName: "Gemini 4 Neon",
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: [
            { value: "low", description: "Low" },
            { value: "high", description: "High" },
            { value: "xhigh", description: "Extra" },
          ],
        },
        {
          id: "gemini-4-carbon",
          displayName: "Gemini 4 Carbon",
          supportedReasoningEfforts: [
            { value: "low", description: "Low" },
            { value: "high", description: "High" },
          ],
        },
        {
          id: "gemini-pro-orchestrator",
          displayName: "Orchestrator (Carbon)",
          supportedReasoningEfforts: [],
        },
        {
          id: "gemini-pro-orchestrator-neon",
          displayName: "Orchestrator (Neon)",
          supportedReasoningEfforts: [],
        },
        {
          id: "gpt-oss-120b-medium",
          displayName: "GPT-OSS 120B (Medium)",
          supportedReasoningEfforts: [],
        },
      ],
    });
    expect(parseAgyAcpModelCatalog({ configOptions: [] })).toBeUndefined();
    expect(parseAgyAcpModelCatalog({
      configOptions: [{
        id: "model",
        type: "select",
        options: Array.from({ length: 1025 }, (_, index) => ({ value: `model-${index}`, name: `Model ${index}` })),
      }],
    })?.models).toHaveLength(1024);
  });

  it.skipIf(process.platform === "win32")("discovers models via pure ACP without calling agy models, sends honest clientInfo, and removes its isolated temp dir", async () => {
    const root = directory();
    const command = join(root, "agy");
    const callsFile = join(root, "calls");
    const envFile = join(root, "env");
    const geminiDirFile = join(root, "gemini-dir");
    const clientInfoFile = join(root, "client-info");
    writeFakeAgy(command, { version: "1.5.17", callsFile, envFile, geminiDirFile, clientInfoFile });

    expect(await probeAgy(command, false)).toEqual({ status: "healthy", version: "1.5.17" });
    expect(readFileSync(callsFile, "utf8")).toBe("--version\nacp --help\n");

    const discovered = await probeAgy(command, true);
    expect(discovered).toMatchObject({
      status: "healthy",
      version: "1.5.17",
      reasoning: {
        updateMode: "live_next_turn",
        defaultModelId: "gemini-4-neon",
        models: [
          { id: "gemini-4-neon", displayName: "Gemini 4 Neon", defaultReasoningEffort: "high" },
          { id: "gemini-4-carbon", displayName: "Gemini 4 Carbon" },
          { id: "gpt-oss-120b-medium", displayName: "GPT-OSS 120B (Medium)", supportedReasoningEfforts: [] },
        ],
      },
    });
    const calls = readFileSync(callsFile, "utf8");
    expect(calls).not.toContain("models");
    expect(calls).toContain("acp --stdio --gemini-dir ");
    expect(readFileSync(envFile, "utf8").trim().split("\n")).toEqual(["true", "true", "true", "true", "true"]);
    expect(JSON.parse(readFileSync(clientInfoFile, "utf8"))).toMatchObject({
      name: "alook-agent-driver",
      title: "Alook",
      version: expect.any(String),
    });
    const usedGeminiDir = readFileSync(geminiDirFile, "utf8").trim();
    expect(usedGeminiDir).not.toBe("");
    expect(existsSync(usedGeminiDir)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("rejects empty ACP catalogs, authentication failures, and <1.5.1 ACP servers while keeping installation probe healthy", async () => {
    const root = directory();
    const command = join(root, "agy");
    const sdk = createAgentDriverSdk();

    writeFakeAgy(command, { version: "1.5.17", sessionNewResult: { sessionId: "probe-session", configOptions: [] } });
    expect(await sdk.probe({ backend: "agy", command })).toMatchObject({ status: "unhealthy", error: { code: "agy_model_catalog_invalid" } });

    writeFakeAgy(command, { version: "1.5.17", sessionNewError: "Authentication required" });
    expect(await sdk.probe({ backend: "agy", command, includeModels: false })).toMatchObject({ status: "healthy", version: "1.5.17" });
    expect(await sdk.probe({ backend: "agy", command })).toMatchObject({ status: "unhealthy", error: { code: "agy_model_probe_failed" } });

    writeFakeAgy(command, { version: "1.5.17", serverVersion: "1.5.0" });
    expect(await sdk.probe({ backend: "agy", command })).toMatchObject({ status: "unhealthy", error: { code: "agy_version_unsupported" } });

    writeFakeAgy(command, { version: "1.5.17", hangInitialize: true });
    expect(await probeAgy(command, true, { modelTimeoutMs: 250 })).toMatchObject({
      status: "unhealthy",
      version: "1.5.17",
      lastError: "agy_acp_probe_timeout",
    });

    writeFakeAgy(command, { version: "1.5.17", oversizeInitialize: true });
    expect(await probeAgy(command, true, { modelTimeoutMs: 2_000 })).toMatchObject({
      status: "unhealthy",
      version: "1.5.17",
      lastError: "agy_model_probe_failed",
    });
  });

  it.skipIf(process.platform === "win32")("retries ACP model catalog probe once on transient empty catalog and cleans up both isolated temp dirs", async () => {
    const root = directory();
    const command = join(root, "agy");
    const geminiDirFile = join(root, "gemini-dirs");
    const sessionCounterFile = join(root, "session-count");
    writeFakeAgy(command, {
      version: "1.5.32",
      geminiDirFile,
      sessionCounterFile,
      sessionNewResults: [
        {
          sessionId: "probe-empty",
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
          configOptions: [{ id: "mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }],
        },
        {
          sessionId: "probe-ok",
          configOptions: [{
            id: "model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
          }],
        },
      ],
    });
    const result = await probeAgy(command, true);
    expect(result).toMatchObject({
      status: "healthy",
      version: "1.5.32",
      reasoning: {
        defaultModelId: "gemini-4-neon",
        models: [{ id: "gemini-4-neon", displayName: "Gemini 4 Neon" }],
      },
    });
    const usedDirs = readFileSync(geminiDirFile, "utf8").trim().split("\n").filter(Boolean);
    expect(usedDirs).toHaveLength(2);
    for (const dir of usedDirs) expect(existsSync(dir)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "honors unified default slot and managed GEMINI_HOME env in probeAgy without deleting user dirs",
    async () => {
    const root = directory();
    const command = join(root, "agy");
    const callsFile = join(root, "calls");
    const geminiDirFile = join(root, "gemini-dirs");
    const hostHome = join(root, "home");
    const hostGemini = join(hostHome, ".gemini");
    const managedHome = join(root, "managed-home");
    writeFakeAgy(command, { version: "1.5.20", callsFile, geminiDirFile });

    // Default AGY isolated slot env -> passes --gemini-dir ~/.gemini and --app-data-dir <slot>
    const slotRel = "../.alook/runtime-homes/agy/default";
    const basePath = readEnvCaseInsensitive(process.env, "PATH");
    const sdk = createAgentDriverSdk();
    const defaultRes = await sdk.probe({
      backend: "agy",
      command,
      env: { PATH: basePath, HOME: hostHome, AGY_APP_DATA_DIR: slotRel },
    });
    expect(defaultRes).toMatchObject({ status: "healthy", version: "1.5.20" });
    expect(readFileSync(callsFile, "utf8")).toContain(
      `acp --stdio --gemini-dir ${hostGemini} --app-data-dir ${slotRel}`,
    );

    // Managed AGY account env -> passes --gemini-dir <managedHome> --app-data-dir antigravity-cli
    const managedRes = await probeAgy(command, true, {
      env: {
        PATH: basePath,
        HOME: hostHome,
        GEMINI_HOME: managedHome,
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      },
    });
    expect(managedRes).toMatchObject({ status: "healthy", version: "1.5.20" });
    expect(readFileSync(callsFile, "utf8")).toContain(
      `acp --stdio --gemini-dir ${managedHome} --app-data-dir antigravity-cli`,
    );

    // Falsy AGY_CLI_FORCE_FILE_TOKEN_STORAGE ("0" / "false") does NOT opt into host ~/.gemini
    for (const falsyValue of ["0", "false"] as const) {
      writeFileSync(callsFile, "");
      writeFileSync(geminiDirFile, "");
      const res = await probeAgy(command, true, {
        env: { PATH: basePath, HOME: hostHome, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: falsyValue },
      });
      expect(res).toMatchObject({ status: "healthy", version: "1.5.20" });
      const calls = readFileSync(callsFile, "utf8");
      expect(calls).not.toContain("--app-data-dir");
      const usedDir = readFileSync(geminiDirFile, "utf8").trim();
      expect(usedDir).not.toBe(hostGemini);
      expect(existsSync(usedDir)).toBe(false);
    }

    // Truthy AGY_CLI_FORCE_FILE_TOKEN_STORAGE ("true") honors host ~/.gemini
    writeFileSync(callsFile, "");
    const truthyRes = await probeAgy(command, true, {
      env: { PATH: basePath, HOME: hostHome, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" },
    });
    expect(truthyRes).toMatchObject({ status: "healthy", version: "1.5.20" });
    expect(readFileSync(callsFile, "utf8")).toContain(
      `acp --stdio --gemini-dir ${hostGemini} --app-data-dir antigravity-cli`,
    );

    // Relative GEMINI_HOME resolves against process.cwd() (not the throwaway temp probeDir)
    writeFileSync(callsFile, "");
    const relRes = await probeAgy(command, true, {
      env: { PATH: basePath, HOME: hostHome, GEMINI_HOME: "rel-agy-home" },
    });
    expect(relRes).toMatchObject({ status: "healthy", version: "1.5.20" });
    expect(readFileSync(callsFile, "utf8")).toContain(
      `acp --stdio --gemini-dir ${resolve(process.cwd(), "rel-agy-home")} --app-data-dir antigravity-cli`,
    );
  });

  it.skipIf(process.platform === "win32")(
    "resolves agy via options.env PATH and isolates --version from ambient process.env secrets",
    async () => {
    const root = directory();
    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    const command = join(binDir, "agy");
    const leakFile = join(root, "version-env.json");
    writeFileSync(
      command,
      `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  fs.writeFileSync(${JSON.stringify(leakFile)}, JSON.stringify({
    apiKey: process.env.GEMINI_API_KEY ?? null,
    autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
  }));
  console.log("1.6.4");
  process.exit(0);
}
if (process.argv.includes("--help")) {
  process.stderr.write("ACP --process-per-session --stdio");
  process.exit(0);
}
`,
      { mode: 0o755 },
    );
    vi.stubEnv("GEMINI_API_KEY", "ambient-secret-must-not-leak");
    const res = await probeAgy(undefined, false, {
      env: { PATH: binDir, HOME: root },
    });
    expect(res).toEqual({ status: "healthy", version: "1.6.4" });
    expect(JSON.parse(readFileSync(leakFile, "utf8"))).toEqual({
      apiKey: null,
      autoUpdate: "true",
    });
  });
});

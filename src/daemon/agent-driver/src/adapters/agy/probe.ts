import {
  createLineStdoutHandler,
  DiscoveryProcessError,
  mapAcpDiscoveryError,
  runBoundedDiscoveryProcess,
  type DiscoveryProcessControl,
} from "../../internal/discovery-process.js";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReasoningEffort, RuntimeReasoningCatalog } from "../../contract.js";
import { acpProbeInitializeParams } from "../../internal/acp-lane-helpers.js";
import {
  compareReasoningEffort,
  findAcpSelectConfigOption,
  flattenAcpSelectOptions,
  normalizeRuntimeModelId,
  REASONING_EFFORT_ORDER,
} from "../../internal/model-catalog.js";
import type { ProbeResult, SpawnedProcessHandle } from "../../internal/adapter.js";
import { spawnAgentProcess, supervisedProcessTimeoutMs } from "../../internal/kill-tree.js";
import { probeCommandVersionAsync, resolveSpawnSpec, scrubbedProbeEnv, type ProbeDeps } from "../../internal/probe.js";
import { asRecord, readEnvCaseInsensitive } from "../../internal/utils.js";
import {
  agyAppDataDir,
  agyStateHome,
  isAgyVersionAtLeast,
  MIN_AGY_VERSION,
  resolveAlookClientInfo,
} from "./execution.js";

const AGY_PROBE_EMPTY_CATALOG_RETRY_MS = 500;
const AGY_HELP_PROBE_TIMEOUT_MS = 5_000;
const AGY_MODEL_PROBE_TIMEOUT_MS = 15_000;
const AGY_HELP_PROBE_OUTPUT_MAX_BYTES = 64 * 1024;

interface ProbeAgyOptions {
  readonly helpTimeoutMs?: number;
  readonly modelTimeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export function agySpawnSpec(command?: string, deps: ProbeDeps = {}, platform = process.platform): { command: string; args: string[]; shell: boolean } {
  const explicit = command?.trim();
  return resolveSpawnSpec("agy", [], explicit || undefined, explicit ? deps : { existsSync, ...deps }, platform);
}

export function parseAgyAcpModelCatalog(value: unknown): RuntimeReasoningCatalog | undefined {
  const session = asRecord(value);
  if (!session) return undefined;
  const modelConfig = findAcpSelectConfigOption(session.configOptions, "model");
  const thoughtConfig = findAcpSelectConfigOption(session.configOptions, "thought_level");
  const legacy = asRecord(session.models);
  const legacyModels = flattenAcpSelectOptions(legacy?.availableModels);
  const configModels = modelConfig ? flattenAcpSelectOptions(modelConfig.options) : [];

  if (configModels.length > 0) {
    const familyIds = new Set(configModels.map((model) => model.value));
    const sortedFamilies = [...familyIds].sort((a, b) => b.length - a.length);
    const thoughtOptions = thoughtConfig ? flattenAcpSelectOptions(thoughtConfig.options) : [];
    const allowedEfforts = new Set<string>([
      ...REASONING_EFFORT_ORDER,
      ...thoughtOptions.map((option) => option.value),
    ]);
    const thoughtDescriptions = new Map<string, string>();
    for (const option of thoughtOptions) {
      if (option.name) thoughtDescriptions.set(option.value, option.name);
    }
    const effortsByFamily = new Map<string, string[]>();
    for (const avail of legacyModels) {
      if (familyIds.has(avail.value)) continue;
      const family = sortedFamilies.find((candidate) => avail.value.startsWith(`${candidate}-`));
      if (!family) continue;
      const effort = avail.value.slice(family.length + 1);
      if (!effort || !allowedEfforts.has(effort)) continue;
      const list = effortsByFamily.get(family) ?? [];
      list.push(effort);
      effortsByFamily.set(family, list);
    }

    const currentModelId = normalizeRuntimeModelId(modelConfig?.currentValue);
    const currentThought = normalizeRuntimeModelId(thoughtConfig?.currentValue);
    if (currentModelId && familyIds.has(currentModelId) && thoughtOptions.length > 0) {
      const existing = effortsByFamily.get(currentModelId) ?? [];
      effortsByFamily.set(currentModelId, [...existing, ...thoughtOptions.map((option) => option.value)]);
    }

    const models: RuntimeReasoningCatalog["models"][number][] = configModels.map((model) => {
      const sorted = [...new Set(effortsByFamily.get(model.value) ?? [])].sort(compareReasoningEffort);
      const supportedReasoningEfforts = sorted.map((effort) => {
        const description = thoughtDescriptions.get(effort);
        return {
          value: effort as ReasoningEffort,
          ...(description ? { description } : {}),
        };
      });
      const defaultEffort = model.value === currentModelId && currentThought && sorted.includes(currentThought)
        ? currentThought as ReasoningEffort
        : undefined;
      return {
        id: model.value,
        ...(model.name ? { displayName: model.name } : {}),
        supportedReasoningEfforts,
        ...(defaultEffort ? { defaultReasoningEffort: defaultEffort } : {}),
      };
    });

    const supportsLiveThought = Boolean(thoughtConfig) || models.some((model) => model.supportedReasoningEfforts.length > 0);
    return {
      updateMode: supportsLiveThought ? "live_next_turn" : "unsupported",
      ...(currentModelId && familyIds.has(currentModelId) ? { defaultModelId: currentModelId } : {}),
      models,
    };
  }

  if (legacyModels.length === 0) return undefined;
  const currentLegacy = normalizeRuntimeModelId(legacy?.currentModelId);
  return {
    updateMode: "unsupported",
    ...(currentLegacy && legacyModels.some((model) => model.value === currentLegacy) ? { defaultModelId: currentLegacy } : {}),
    models: legacyModels.map((model) => ({
      id: model.value,
      ...(model.name ? { displayName: model.name } : {}),
      supportedReasoningEfforts: [],
    })),
  };
}

async function readAgyHelp(
  spec: ReturnType<typeof agySpawnSpec>,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const child = spawnAgentProcess(spec.command, [...spec.args, ...args], {
    cwd: process.cwd(),
    env: scrubbedProbeEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, env),
    shell: spec.shell,
    stdin: "ignore",
  });
  let output = "";
  const collect = (text: string) => { output += text; };
  return runBoundedDiscoveryProcess({
    process: child,
    label: "AGY",
    timeoutMs,
    outputMaxBytes: AGY_HELP_PROBE_OUTPUT_MAX_BYTES,
    stderr: "count",
    cleanupGraceMs: 100,
    exitEvent: "close",
    onStdout: collect,
    onStderr: collect,
    onExit: (code, _signal, control) => {
      if (code !== 0) return control.fail("command failed");
      control.flushStdout();
      control.flushStderr();
      control.finish(output);
    },
  });
}

const TRUTHY_ENV_FLAG_RE = /^(?:1|true|yes|on)$/i;

function hasExplicitAgyProbeEnv(env: NodeJS.ProcessEnv): boolean {
  const forceFileStorage = readEnvCaseInsensitive(env, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE");
  return Boolean(
    readEnvCaseInsensitive(env, "GEMINI_HOME")
    || readEnvCaseInsensitive(env, "AGY_GEMINI_DIR")
    || readEnvCaseInsensitive(env, "GEMINI_DIR")
    || readEnvCaseInsensitive(env, "AGY_APP_DATA_DIR")
    || (forceFileStorage && TRUTHY_ENV_FLAG_RE.test(forceFileStorage)),
  );
}

async function probeAgyModelsViaAcp(
  spec: ReturnType<typeof agySpawnSpec>,
  cliVersion: string,
  timeoutMs = supervisedProcessTimeoutMs(AGY_MODEL_PROBE_TIMEOUT_MS),
  env?: NodeJS.ProcessEnv,
): Promise<ProbeResult> {
  const probeDir = mkdtempSync(join(tmpdir(), "alook-agy-probe-"));
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const probeEnv = scrubbedProbeEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, env);
    const acpArgs = env !== undefined && hasExplicitAgyProbeEnv(probeEnv)
      ? [
          ...spec.args,
          "acp",
          "--stdio",
          "--gemini-dir",
          agyStateHome(probeEnv, probeDir),
          "--app-data-dir",
          agyAppDataDir(probeEnv),
        ]
      : [...spec.args, "acp", "--stdio", "--gemini-dir", probeDir];
    let proc: SpawnedProcessHandle;
    try {
      proc = spawnAgentProcess(spec.command, acpArgs, {
        cwd: probeDir,
        env: probeEnv,
        shell: spec.shell,
      });
    } catch {
      return { status: "unhealthy", version: cliVersion, lastError: "agy_model_probe_failed" };
    }
    let control: DiscoveryProcessControl<ProbeResult>;
    let reportedVersion = cliVersion;
    let canClose = false;
    let pendingResult: ProbeResult | undefined;
    const finish = (result: ProbeResult) => {
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = undefined;
      }
      control.finish(result);
    };
    const fail = (lastError: string) => finish({ status: "unhealthy", version: reportedVersion, lastError });
    const write = (value: unknown) => control.write(`${JSON.stringify(value)}\n`);
    return await runBoundedDiscoveryProcess<ProbeResult>({
      process: proc,
      label: "AGY ACP",
      timeoutMs,
      outputMaxBytes: 1024 * 1024,
      stderr: "ignore",
      cleanupGraceMs: 250,
      exitEvent: "close",
      onStdout: createLineStdoutHandler((line) => {
          let message: Record<string, unknown> | null;
          try { message = asRecord(JSON.parse(line)); } catch { return fail("agy_model_probe_failed"); }
          if (message?.method) {
            if (message.method === "session/request_permission" && (typeof message.id === "number" || typeof message.id === "string")) {
              write({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } });
            }
            return;
          }
          if (message?.id === 1) {
            const result = asRecord(message.result);
            const agentInfo = asRecord(result?.agentInfo);
            const capabilities = asRecord(result?.agentCapabilities);
            if (
              message.jsonrpc !== "2.0"
              || message.error
              || result?.protocolVersion !== 1
              || capabilities?.loadSession !== true
              || agentInfo?.name !== "Antigravity ACP Server"
            ) {
              return fail("agy_acp_incompatible");
            }
            const serverVersion = typeof agentInfo?.version === "string" ? agentInfo.version : "";
            if (!isAgyVersionAtLeast(serverVersion, MIN_AGY_VERSION)) {
              return fail("agy_version_unsupported");
            }
            reportedVersion = serverVersion;
            canClose = asRecord(asRecord(capabilities?.sessionCapabilities)?.close) !== null;
            write({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: probeDir, mcpServers: [] } });
            return;
          }
          if (message?.id === 2) {
            if (message.jsonrpc !== "2.0" || message.error || !("result" in message)) {
              return fail("agy_model_probe_failed");
            }
            const result = asRecord(message.result);
            const reasoning = parseAgyAcpModelCatalog(result);
            if (!reasoning) return fail("agy_model_catalog_invalid");
            const success: ProbeResult = { status: "healthy", version: reportedVersion, reasoning };
            const sessionId = typeof result?.sessionId === "string" && result.sessionId.trim() ? result.sessionId : undefined;
            if (canClose && sessionId) {
              pendingResult = success;
              closeTimer = setTimeout(() => finish(success), 1_000);
              closeTimer.unref?.();
              write({ jsonrpc: "2.0", id: 3, method: "session/close", params: { sessionId } });
            } else {
              finish(success);
            }
            return;
          }
          if (message?.id === 3 && pendingResult) {
            finish(pendingResult);
          }
      }),
      onExit: () => {
        if (pendingResult) finish(pendingResult);
        else fail("agy_model_probe_failed");
      },
      onStart: (transport) => {
        control = transport;
        write({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: acpProbeInitializeParams(resolveAlookClientInfo()),
        });
      },
    });
  } catch (error) {
    const lastError = error instanceof DiscoveryProcessError && error.code === "timeout"
      ? mapAcpDiscoveryError("agy", error)
      : "agy_model_probe_failed";
    return { status: "unhealthy", version: cliVersion, lastError };
  } finally {
    if (closeTimer) clearTimeout(closeTimer);
    try { rmSync(probeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
}

export async function probeAgy(
  command?: string,
  includeModels = false,
  options: ProbeAgyOptions = {},
): Promise<ProbeResult> {
  const spec = agySpawnSpec(command, options.env ? { env: options.env } : {});
  const version = await probeCommandVersionAsync(spec.command, spec.args, {
    ...(options.env ? { baseEnv: options.env } : {}),
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  });
  if (!version.ok) return { status: "unhealthy", lastError: version.error };
  if (!isAgyVersionAtLeast(version.version, MIN_AGY_VERSION)) {
    return { status: "unhealthy", version: version.version, lastError: "agy_version_unsupported" };
  }
  let help: string;
  try {
    const helpTimeoutMs = options.helpTimeoutMs ?? supervisedProcessTimeoutMs(AGY_HELP_PROBE_TIMEOUT_MS);
    help = await readAgyHelp(spec, ["acp", "--help"], helpTimeoutMs, options.env);
  } catch (error) {
    return {
      status: "unhealthy",
      version: version.version,
      lastError: mapAcpDiscoveryError("agy", error),
    };
  }
  if (!["ACP", "--process-per-session", "--stdio"].every((flag) => help.includes(flag))) {
    return { status: "unhealthy", version: version.version, lastError: "agy_acp_incompatible" };
  }
  if (!includeModels) return { status: "healthy", version: version.version };
  const first = await probeAgyModelsViaAcp(spec, version.version, options.modelTimeoutMs, options.env);
  if (first.status === "healthy" || first.lastError !== "agy_model_catalog_invalid") return first;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, AGY_PROBE_EMPTY_CATALOG_RETRY_MS);
    timer.unref?.();
  });
  return probeAgyModelsViaAcp(spec, version.version, options.modelTimeoutMs, options.env);
}

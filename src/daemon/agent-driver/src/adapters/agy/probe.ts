import { createLineStdoutHandler, DiscoveryProcessError, runBoundedDiscoveryProcess, type DiscoveryProcessControl } from "../../internal/discovery-process.js";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ReasoningEffort, RuntimeReasoningCatalog } from "../../contract.js";
import { normalizeRuntimeModelId, RUNTIME_MODEL_CATALOG_MAX } from "../../internal/model-catalog.js";
import type { ProbeResult, SpawnedProcessHandle } from "../../internal/adapter.js";
import { spawnAgentProcess } from "../../internal/kill-tree.js";
import { probeCommandVersion, resolveCommandOnPath, resolveSpawnSpec, scrubbedProbeEnv, type ProbeDeps } from "../../internal/probe.js";
import { asRecord } from "../../internal/utils.js";
import { isAgyVersionAtLeast, MIN_AGY_VERSION, resolveAlookClientInfo } from "./execution.js";

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const AGY_PROBE_EMPTY_CATALOG_RETRY_MS = 500;

export function agySpawnSpec(command?: string, deps: ProbeDeps = {}, platform = process.platform): { command: string; args: string[]; shell: boolean } {
  const explicit = command?.trim();
  if (explicit) return resolveSpawnSpec("agy", [], explicit, deps, platform);
  const home = deps.homeDir ?? homedir();
  const installed = platform === "win32" ? join(process.env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local"), "agy", "bin", "agy.exe") : join(home, ".local", "bin", "agy");
  const selected = resolveCommandOnPath("agy", deps) ?? (existsSync(installed) ? installed : "agy");
  return resolveSpawnSpec("agy", [], selected, deps, platform);
}

type OptionEntry = { id: string; displayName?: string };

function flattenSelectOptions(value: unknown): OptionEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: OptionEntry[] = [];
  const seen = new Set<string>();
  const walk = (items: unknown) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      const row = asRecord(item);
      if (!row) continue;
      if (Array.isArray(row.options)) {
        walk(row.options);
        continue;
      }
      const id = normalizeRuntimeModelId(row.value ?? row.modelId);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = typeof row.name === "string" && row.name.trim() ? row.name.trim().slice(0, 256) : undefined;
      entries.push({ id, ...(name ? { displayName: name } : {}) });
      if (entries.length >= RUNTIME_MODEL_CATALOG_MAX) return;
    }
  };
  walk(value);
  return entries;
}

function sortEfforts(values: Iterable<string>): string[] {
  const unique = [...new Set(values)];
  return unique.sort((a, b) => {
    const rankA = EFFORT_ORDER.indexOf(a);
    const rankB = EFFORT_ORDER.indexOf(b);
    if (rankA !== -1 && rankB !== -1) return rankA - rankB;
    if (rankA !== -1) return -1;
    if (rankB !== -1) return 1;
    return 0;
  });
}

export function parseAgyAcpModelCatalog(value: unknown): RuntimeReasoningCatalog | undefined {
  const session = asRecord(value);
  if (!session) return undefined;
  const configOptions = Array.isArray(session.configOptions) ? session.configOptions.map(asRecord) : [];
  const modelConfig = configOptions.find(
    (option) => option?.type === "select" && (option.category === "model" || option.id === "model"),
  );
  const thoughtConfig = configOptions.find(
    (option) => option?.type === "select" && (option.category === "thought_level" || option.id === "thought_level"),
  );
  const legacy = asRecord(session.models);
  const legacyModels = flattenSelectOptions(legacy?.availableModels);
  const configModels = modelConfig ? flattenSelectOptions(modelConfig.options) : [];

  if (configModels.length > 0) {
    const familyIds = new Set(configModels.map((model) => model.id));
    const sortedFamilies = [...familyIds].sort((a, b) => b.length - a.length);
    const thoughtOptions = thoughtConfig ? flattenSelectOptions(thoughtConfig.options) : [];
    const allowedEfforts = new Set<string>([...EFFORT_ORDER, ...thoughtOptions.map((option) => option.id)]);
    const thoughtDescriptions = new Map<string, string>();
    for (const option of thoughtOptions) {
      if (option.displayName) thoughtDescriptions.set(option.id, option.displayName);
    }
    const effortsByFamily = new Map<string, string[]>();
    for (const avail of legacyModels) {
      if (familyIds.has(avail.id)) continue;
      const family = sortedFamilies.find((candidate) => avail.id.startsWith(`${candidate}-`));
      if (!family) continue;
      const effort = avail.id.slice(family.length + 1);
      if (!effort || !allowedEfforts.has(effort)) continue;
      const list = effortsByFamily.get(family) ?? [];
      list.push(effort);
      effortsByFamily.set(family, list);
    }

    const currentModelId = normalizeRuntimeModelId(modelConfig?.currentValue);
    const currentThought = normalizeRuntimeModelId(thoughtConfig?.currentValue);
    if (currentModelId && familyIds.has(currentModelId) && thoughtOptions.length > 0) {
      const existing = effortsByFamily.get(currentModelId) ?? [];
      effortsByFamily.set(currentModelId, [...existing, ...thoughtOptions.map((option) => option.id)]);
    }

    const models: RuntimeReasoningCatalog["models"][number][] = configModels.map((model) => {
      const sorted = sortEfforts(effortsByFamily.get(model.id) ?? []);
      const supportedReasoningEfforts = sorted.map((effort) => {
        const description = thoughtDescriptions.get(effort);
        return {
          value: effort as ReasoningEffort,
          ...(description ? { description } : {}),
        };
      });
      const defaultEffort = model.id === currentModelId && currentThought && sorted.includes(currentThought)
        ? currentThought as ReasoningEffort
        : undefined;
      return {
        id: model.id,
        ...(model.displayName ? { displayName: model.displayName } : {}),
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
    ...(currentLegacy && legacyModels.some((model) => model.id === currentLegacy) ? { defaultModelId: currentLegacy } : {}),
    models: legacyModels.map((model) => ({
      id: model.id,
      ...(model.displayName ? { displayName: model.displayName } : {}),
      supportedReasoningEfforts: [],
    })),
  };
}

async function readAgyCommand(spec: ReturnType<typeof agySpawnSpec>, args: string[], includeStderr: boolean): Promise<string> {
  const child = spawnAgentProcess(spec.command, [...spec.args, ...args], { cwd: process.cwd(), env: scrubbedProbeEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" }), shell: spec.shell, stdin: "ignore" });
  let output = "";
  const collect = (text: string) => { output += text; };
  return runBoundedDiscoveryProcess({
    process: child, label: "AGY", timeoutMs: includeStderr ? 5_000 : 30_000,
    outputMaxBytes: includeStderr ? 64 * 1024 : 1024 * 1024,
    stderr: includeStderr ? "count" : "ignore", cleanupGraceMs: 100, exitEvent: "close",
    onStdout: collect, onStderr: includeStderr ? collect : undefined,
    onExit: (code, _signal, control) => {
      if (code !== 0) return control.fail("command failed");
      control.flushStdout();
      control.flushStderr();
      control.finish(output);
    },
  });
}

async function probeAgyModelsViaAcp(
  spec: ReturnType<typeof agySpawnSpec>,
  cliVersion: string,
  timeoutMs = process.platform === "win32" ? 30_000 : 15_000,
): Promise<ProbeResult> {
  const probeDir = mkdtempSync(join(tmpdir(), "alook-agy-probe-"));
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    let proc: SpawnedProcessHandle;
    try {
      proc = spawnAgentProcess(spec.command, [...spec.args, "acp", "--stdio", "--gemini-dir", probeDir], {
        cwd: probeDir,
        env: scrubbedProbeEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" }),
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
          params: {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            clientInfo: resolveAlookClientInfo(),
          },
        });
      },
    });
  } catch (error) {
    if (error instanceof DiscoveryProcessError) {
      return { status: "unhealthy", version: cliVersion, lastError: "agy_model_probe_failed" };
    }
    return { status: "unhealthy", version: cliVersion, lastError: "agy_model_probe_failed" };
  } finally {
    if (closeTimer) clearTimeout(closeTimer);
    try { rmSync(probeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
}

export async function probeAgy(command?: string, includeModels = false): Promise<ProbeResult> {
  const spec = agySpawnSpec(command);
  const version = probeCommandVersion(spec.command, spec.args, { env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } });
  if (!version.ok) return { status: "unhealthy", lastError: version.error };
  if (!isAgyVersionAtLeast(version.version, MIN_AGY_VERSION)) {
    return { status: "unhealthy", version: version.version, lastError: "agy_version_unsupported" };
  }
  let help: string;
  try { help = await readAgyCommand(spec, ["acp", "--help"], true); }
  catch { return { status: "unhealthy", version: version.version, lastError: "agy_acp_probe_failed" }; }
  if (!["ACP", "--process-per-session", "--stdio"].every((flag) => help.includes(flag))) {
    return { status: "unhealthy", version: version.version, lastError: "agy_acp_incompatible" };
  }
  if (!includeModels) return { status: "healthy", version: version.version };
  const first = await probeAgyModelsViaAcp(spec, version.version);
  if (first.status === "healthy" || first.lastError !== "agy_model_catalog_invalid") return first;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, AGY_PROBE_EMPTY_CATALOG_RETRY_MS);
    timer.unref?.();
  });
  return probeAgyModelsViaAcp(spec, version.version);
}

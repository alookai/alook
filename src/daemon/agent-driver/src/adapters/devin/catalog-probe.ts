import type { ReasoningEffort, RuntimeReasoningCatalog } from "../../contract.js";
import { hasAcpCapability } from "../../internal/acp-lane-helpers.js";
import {
  DiscoveryProcessError,
  mapAcpDiscoveryError,
  runAcpProbeProcess,
  type DiscoveryProcessDependencies,
} from "../../internal/discovery-process.js";
import {
  findAcpSelectConfigOption,
  flattenAcpSelectOptions,
  normalizeRuntimeModelId,
  type AcpSelectOption,
} from "../../internal/model-catalog.js";
import { asRecord } from "../../internal/utils.js";

const ACP_PROTOCOL_VERSION = 1;
const SESSION_DELETE_GRACE_MS = 1_000;
const DEFAULT_MAX_MODEL_PROBES = 20;
const DEFAULT_MODEL_PROBE_BUDGET_MS = 5_000;
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const AUTH_ERROR_RE = /\b(auth(?:entication|orization)?\s*(?:required|failed)|not authenticated|unauthenticated|unauthorized|sign[ -]?in required|devin auth login|invalid api key)\b/i;

interface DevinAcpCatalogProbeOptions extends DiscoveryProcessDependencies {
  readonly includeModels?: boolean;
  readonly deleteGraceMs?: number;
  readonly maxModelProbes?: number;
  readonly modelProbeBudgetMs?: number;
}

interface ModelThoughtInfo {
  readonly options: readonly AcpSelectOption[];
  readonly defaultValue?: string;
}

export type DevinAcpProbeResult =
  | { readonly status: "compatible"; readonly reasoning?: RuntimeReasoningCatalog }
  | {
      readonly status: "unhealthy";
      readonly lastError:
        | "devin_acp_spawn_failed"
        | "devin_acp_transport_unavailable"
        | "devin_acp_invalid_response"
        | "devin_acp_initialize_failed"
        | "devin_acp_protocol_incompatible"
        | "devin_acp_load_session_unsupported"
        | "devin_acp_authentication_failed"
        | "devin_acp_session_failed"
        | "devin_acp_output_limit"
        | "devin_acp_process_failed"
        | "devin_acp_probe_failed"
        | "devin_acp_probe_timeout";
    };

export function isDevinAuthErrorPayload(error: unknown): boolean {
  const rec = asRecord(error);
  const code = rec?.code;
  if (code === 401 || code === 403) return true;
  const parts: string[] = [];
  if (typeof rec?.message === "string") parts.push(rec.message);
  const data = asRecord(rec?.data);
  if (typeof data?.message === "string") parts.push(data.message);
  if (typeof rec?.data === "string") parts.push(rec.data);
  if (error instanceof Error) parts.push(error.message);
  return AUTH_ERROR_RE.test(parts.join("\n"));
}

function sortEfforts(options: readonly AcpSelectOption[]): AcpSelectOption[] {
  return [...options].sort((a, b) => {
    const rankA = EFFORT_ORDER.indexOf(a.value);
    const rankB = EFFORT_ORDER.indexOf(b.value);
    if (rankA !== -1 && rankB !== -1) return rankA - rankB;
    if (rankA !== -1) return -1;
    if (rankB !== -1) return 1;
    return 0;
  });
}

function extractThoughtInfo(configOptions: unknown): ModelThoughtInfo {
  const thoughtConfig = findAcpSelectConfigOption(configOptions, "thought_level");
  if (!thoughtConfig) return { options: [] };
  const options = sortEfforts(flattenAcpSelectOptions(thoughtConfig.options));
  const defaultValue = normalizeRuntimeModelId(thoughtConfig.currentValue);
  return { options, ...(defaultValue ? { defaultValue } : {}) };
}

function buildDevinCatalog(
  sourceModels: readonly AcpSelectOption[],
  currentModelId: string | undefined,
  thoughtByModel: ReadonlyMap<string, ModelThoughtInfo>,
): RuntimeReasoningCatalog | undefined {
  if (sourceModels.length === 0) return undefined;
  const models: RuntimeReasoningCatalog["models"][number][] = sourceModels.map((model) => {
    const thought = thoughtByModel.get(model.value);
    const options = thought?.options ?? [];
    const supportedReasoningEfforts = options.map((effort) => ({
      value: effort.value as ReasoningEffort,
      ...(effort.name ? { description: effort.name } : {}),
    }));
    const defaultReasoningEffort = thought?.defaultValue
      && options.some((effort) => effort.value === thought.defaultValue)
      ? thought.defaultValue as ReasoningEffort
      : undefined;
    return {
      id: model.value,
      ...(model.name ? { displayName: model.name } : {}),
      supportedReasoningEfforts,
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    };
  });
  const hasCurrent = currentModelId !== undefined && sourceModels.some((model) => model.value === currentModelId);
  const hasAnyThought = models.some((model) => model.supportedReasoningEfforts.length > 0);
  return {
    updateMode: hasAnyThought ? "live_next_turn" : "unsupported",
    ...(hasCurrent ? { defaultModelId: currentModelId } : {}),
    models,
  };
}

export function parseDevinAcpModelCatalog(session: unknown): RuntimeReasoningCatalog | undefined {
  const payload = asRecord(session);
  if (!payload) return undefined;
  const modelConfig = findAcpSelectConfigOption(payload.configOptions, "model");
  const configModels = modelConfig ? flattenAcpSelectOptions(modelConfig.options) : [];
  const legacy = asRecord(payload.models);
  const legacyModels = flattenAcpSelectOptions(legacy?.availableModels);
  const sourceModels = configModels.length > 0 ? configModels : legacyModels;
  if (sourceModels.length === 0) return undefined;
  const currentModelId = normalizeRuntimeModelId(
    configModels.length > 0 ? modelConfig?.currentValue : legacy?.currentModelId,
  );
  const thoughtByModel = new Map<string, ModelThoughtInfo>();
  if (currentModelId) thoughtByModel.set(currentModelId, extractThoughtInfo(payload.configOptions));
  return buildDevinCatalog(sourceModels, currentModelId, thoughtByModel);
}

export async function probeDevinAcpCatalog(
  command?: string,
  options: DevinAcpCatalogProbeOptions = {},
): Promise<DevinAcpProbeResult> {
  const cwd = options.cwd ?? process.cwd();
  let canDelete = false;
  let sessionId = "";
  let modelConfigId = "model";
  let sourceModels: AcpSelectOption[] = [];
  let initialModelId: string | undefined;
  const thoughtByModel = new Map<string, ModelThoughtInfo>();
  let modelsToProbe: string[] = [];
  let probingModelId: string | undefined;
  let probeDeadline = 0;
  let pendingResult: DevinAcpProbeResult | undefined;
  let deleteTimer: ReturnType<typeof setTimeout> | undefined;

  const clearDeleteTimer = () => {
    if (deleteTimer) {
      clearTimeout(deleteTimer);
      deleteTimer = undefined;
    }
  };

  return runAcpProbeProcess<DevinAcpProbeResult>({
    binary: "devin",
    args: ["acp", "--process-model", "in-process"],
    label: "Devin",
    command,
    deps: options,
    onSpawnError: () => ({ status: "unhealthy", lastError: "devin_acp_spawn_failed" }),
    onMalformedJson: (session) => {
      clearDeleteTimer();
      session.finish(pendingResult ?? { status: "unhealthy", lastError: "devin_acp_invalid_response" });
    },
    onExit: (session) => {
      clearDeleteTimer();
      session.finish(pendingResult ?? { status: "unhealthy", lastError: "devin_acp_process_failed" });
    },
    onError: (error) => {
      if (pendingResult && !(error instanceof DiscoveryProcessError && error.code === "cleanup_failed")) {
        return pendingResult;
      }
      return { status: "unhealthy", lastError: mapAcpDiscoveryError("devin", error) };
    },
    onFinally: clearDeleteTimer,
    onStart: (session) => {
      session.request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "alook-agent-driver-probe", version: "0.1.31" },
      });
    },
    onMessage: (message, session) => {
      const finish = (value: DevinAcpProbeResult) => {
        clearDeleteTimer();
        session.finish(value);
      };
      const finishOrDelete = (success: DevinAcpProbeResult) => {
        if (canDelete && sessionId) {
          pendingResult = success;
          deleteTimer = setTimeout(() => finish(success), options.deleteGraceMs ?? SESSION_DELETE_GRACE_MS);
          deleteTimer.unref?.();
          session.request("session/delete", { sessionId });
        } else {
          finish(success);
        }
      };
      const probeNextModelOrFinish = () => {
        if (modelsToProbe.length > 0 && Date.now() < probeDeadline) {
          probingModelId = modelsToProbe.shift();
          if (probingModelId) {
            session.request("session/set_config_option", { sessionId, configId: modelConfigId, value: probingModelId });
            return;
          }
        }
        const reasoning = buildDevinCatalog(sourceModels, initialModelId, thoughtByModel);
        finishOrDelete({ status: "compatible", ...(reasoning ? { reasoning } : {}) });
      };

      if (typeof message.method === "string") {
        if (typeof message.id === "number" || typeof message.id === "string") {
          if (message.method === "session/request_permission") {
            session.write({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } });
          } else {
            session.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
          }
        }
        return;
      }
      if (message.id !== session.expectedId) return;
      if (session.expectedMethod === "session/delete" && pendingResult) return finish(pendingResult);
      if (session.expectedMethod === "session/set_config_option") {
        if (message.error !== undefined) {
          if (asRecord(message.error)?.code === -32601) modelsToProbe = [];
        } else if (probingModelId) {
          const result = asRecord(message.result);
          thoughtByModel.set(probingModelId, extractThoughtInfo(result?.configOptions));
        }
        probeNextModelOrFinish();
        return;
      }
      if (message.error !== undefined) {
        if (session.expectedMethod === "initialize") {
          return finish({ status: "unhealthy", lastError: "devin_acp_initialize_failed" });
        }
        return finish({
          status: "unhealthy",
          lastError: isDevinAuthErrorPayload(message.error)
            ? "devin_acp_authentication_failed"
            : "devin_acp_session_failed",
        });
      }
      if (!("result" in message)) return finish({ status: "unhealthy", lastError: "devin_acp_invalid_response" });
      const result = asRecord(message.result);
      if (!result) return finish({ status: "unhealthy", lastError: "devin_acp_invalid_response" });

      if (session.expectedMethod === "initialize") {
        const capabilities = asRecord(result.agentCapabilities);
        if (result.protocolVersion !== ACP_PROTOCOL_VERSION) {
          return finish({ status: "unhealthy", lastError: "devin_acp_protocol_incompatible" });
        }
        if (capabilities?.loadSession !== true) {
          return finish({ status: "unhealthy", lastError: "devin_acp_load_session_unsupported" });
        }
        if (options.includeModels === false) return finish({ status: "compatible" });
        canDelete = hasAcpCapability(asRecord(capabilities.sessionCapabilities)?.delete);
        session.request("session/new", { cwd, mcpServers: [] });
        return;
      }

      if (session.expectedMethod === "session/new") {
        const sid = typeof result.sessionId === "string" && result.sessionId.trim() ? result.sessionId.trim() : undefined;
        if (!sid) return finish({ status: "unhealthy", lastError: "devin_acp_invalid_response" });
        sessionId = sid;
        const modelConfig = findAcpSelectConfigOption(result.configOptions, "model");
        const configModels = modelConfig ? flattenAcpSelectOptions(modelConfig.options) : [];
        if (configModels.length === 0) {
          const reasoning = parseDevinAcpModelCatalog(result);
          return finishOrDelete({ status: "compatible", ...(reasoning ? { reasoning } : {}) });
        }
        modelConfigId = typeof modelConfig?.id === "string" && modelConfig.id.trim() ? modelConfig.id : "model";
        sourceModels = configModels;
        initialModelId = normalizeRuntimeModelId(modelConfig?.currentValue);
        if (initialModelId) thoughtByModel.set(initialModelId, extractThoughtInfo(result.configOptions));
        const maxProbes = Math.max(0, options.maxModelProbes ?? DEFAULT_MAX_MODEL_PROBES);
        modelsToProbe = configModels
          .map((model) => model.value)
          .filter((id) => id !== initialModelId)
          .slice(0, maxProbes);
        probeDeadline = Date.now() + Math.max(0, options.modelProbeBudgetMs ?? DEFAULT_MODEL_PROBE_BUDGET_MS);
        probeNextModelOrFinish();
      }
    },
  });
}

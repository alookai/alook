import type { RuntimeReasoningCatalog } from "../../contract.js";
import { acpProbeInitializeParams } from "../../internal/acp-lane-helpers.js";
import {
  mapAcpDiscoveryError,
  runAcpProbeProcess,
  type DiscoveryProcessDependencies,
} from "../../internal/discovery-process.js";
import { normalizeRuntimeModelId, RUNTIME_MODEL_CATALOG_MAX } from "../../internal/model-catalog.js";
import { asRecord } from "../../internal/utils.js";

const ACP_PROTOCOL_VERSION = 1;
const AUTH_METHOD_ID = "cached_token";
const INTERACTIVE_AUTH_METHOD_IDS = new Set(["grok.com"]);
const CATALOG_NOTIFICATION_GRACE_MS = 50;
const MODEL_DISPLAY_NAME_MAX = 256;
const DESCRIPTION_MAX = 512;

interface GrokAcpCatalogProbeOptions extends DiscoveryProcessDependencies {
  readonly includeModels?: boolean;
  readonly catalogGraceMs?: number;
}

export type GrokAcpProbeResult =
  | { readonly status: "compatible"; readonly reasoning?: RuntimeReasoningCatalog }
  | {
      readonly status: "unhealthy";
      readonly lastError:
        | "grok_acp_spawn_failed"
        | "grok_acp_transport_unavailable"
        | "grok_acp_invalid_response"
        | "grok_acp_initialize_failed"
        | "grok_acp_protocol_incompatible"
        | "grok_acp_load_session_unsupported"
        | "grok_acp_cached_auth_unsupported"
        | "grok_acp_authentication_failed"
        | "grok_acp_output_limit"
        | "grok_acp_process_failed"
        | "grok_acp_probe_failed"
        | "grok_acp_probe_timeout";
      readonly lastErrorDetail?: string;
    };

const GROK_AUTH_ERROR_DETAIL = "Grok is not signed in. Run `grok login` and retry.";

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && text.length <= max ? text : undefined;
}

function modelMeta(model: Record<string, unknown>): Record<string, unknown> {
  return asRecord(model._meta) ?? asRecord(model.meta) ?? {};
}

function reasoningCatalog(model: Record<string, unknown>) {
  const meta = modelMeta(model);
  if (meta.supportsReasoningEffort !== true) {
    return { supportedReasoningEfforts: [] as RuntimeReasoningCatalog["models"][number]["supportedReasoningEfforts"] };
  }
  const raw = Array.isArray(meta.reasoningEfforts)
    ? meta.reasoningEfforts
    : Array.isArray(meta.reasoning_efforts)
      ? meta.reasoning_efforts
      : [];
  const seen = new Set<string>();
  const supportedReasoningEfforts: RuntimeReasoningCatalog["models"][number]["supportedReasoningEfforts"][number][] = [];
  let markedDefault: string | undefined;
  for (const item of raw) {
    const row = typeof item === "string" ? { value: item } : asRecord(item);
    const value = normalizeRuntimeModelId(row?.value ?? row?.id);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const description = boundedText(row?.description, DESCRIPTION_MAX);
    supportedReasoningEfforts.push({ value, ...(description ? { description } : {}) });
    if (row?.default === true) markedDefault = value;
  }
  const reportedDefault = normalizeRuntimeModelId(meta.reasoningEffort ?? meta.reasoning_effort);
  const defaultReasoningEffort = [reportedDefault, markedDefault]
    .find((value) => value && seen.has(value));
  return {
    supportedReasoningEfforts,
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
  };
}

export function parseGrokModelCatalog(value: unknown): RuntimeReasoningCatalog | undefined {
  const snapshot = asRecord(value);
  const available = Array.isArray(snapshot?.availableModels) ? snapshot.availableModels : [];
  const seen = new Set<string>();
  const models: RuntimeReasoningCatalog["models"][number][] = [];
  for (const item of available) {
    const model = asRecord(item);
    const id = normalizeRuntimeModelId(model?.modelId);
    if (!model || !id || seen.has(id)) continue;
    if (models.length >= RUNTIME_MODEL_CATALOG_MAX) break;
    seen.add(id);
    const displayName = boundedText(model.name, MODEL_DISPLAY_NAME_MAX);
    models.push({ id, ...(displayName ? { displayName } : {}), ...reasoningCatalog(model) });
  }
  if (models.length === 0) return undefined;
  const currentModelId = normalizeRuntimeModelId(snapshot?.currentModelId);
  return {
    updateMode: "live_next_turn",
    ...(currentModelId && seen.has(currentModelId) ? { defaultModelId: currentModelId } : {}),
    models,
  };
}

function catalogFromInitialize(result: Record<string, unknown>): RuntimeReasoningCatalog | undefined {
  const meta = asRecord(result._meta) ?? asRecord(result.meta);
  return parseGrokModelCatalog(meta?.modelState);
}

export async function probeGrokAcpCatalog(
  command?: string,
  options: GrokAcpCatalogProbeOptions = {},
): Promise<GrokAcpProbeResult> {
  let authenticated = false;
  let catalog: RuntimeReasoningCatalog | undefined;
  let catalogGraceTimer: ReturnType<typeof setTimeout> | undefined;
  const clearGrace = () => {
    if (catalogGraceTimer) {
      clearTimeout(catalogGraceTimer);
      catalogGraceTimer = undefined;
    }
  };

  return runAcpProbeProcess<GrokAcpProbeResult>({
    binary: "grok",
    args: ["agent", "--no-leader", "stdio"],
    label: "Grok",
    command,
    envOverrides: { GROK_DISABLE_AUTOUPDATER: "1" },
    deps: options,
    onSpawnError: () => ({ status: "unhealthy", lastError: "grok_acp_spawn_failed" }),
    onMalformedJson: (session) => {
      clearGrace();
      session.finish({ status: "unhealthy", lastError: "grok_acp_invalid_response" });
    },
    onExit: (session) => {
      clearGrace();
      session.finish({ status: "unhealthy", lastError: "grok_acp_process_failed" });
    },
    onError: (error) => ({ status: "unhealthy", lastError: mapAcpDiscoveryError("grok", error) }),
    onFinally: clearGrace,
    onStart: (session) => {
      session.request("initialize", acpProbeInitializeParams({ name: "alook-agent-driver-probe", version: "0.1.31" }));
    },
    onMessage: (message, session) => {
      const finish = (value: GrokAcpProbeResult) => {
        clearGrace();
        session.finish(value);
      };
      if (typeof message.method === "string") {
        if (message.method === "_x.ai/models/update" || message.method === "x.ai/models/update") {
          catalog = parseGrokModelCatalog(message.params) ?? catalog;
          if (authenticated && catalog) finish({ status: "compatible", reasoning: catalog });
        }
        return;
      }
      if (message.id !== session.expectedId) return;
      if (message.error !== undefined) {
        const isInit = session.expectedId === 1;
        return finish({
          status: "unhealthy",
          lastError: isInit ? "grok_acp_initialize_failed" : "grok_acp_authentication_failed",
          ...(!isInit ? { lastErrorDetail: GROK_AUTH_ERROR_DETAIL } : {}),
        });
      }
      if (!("result" in message)) {
        return finish({ status: "unhealthy", lastError: "grok_acp_invalid_response" });
      }
      const result = asRecord(message.result) ?? {};
      if (session.expectedId === 1) {
        const capabilities = asRecord(result.agentCapabilities);
        const methods = Array.isArray(result.authMethods) ? result.authMethods : [];
        const methodIds = methods.flatMap((method) => {
          const id = asRecord(method)?.id;
          return typeof id === "string" ? [id] : [];
        });
        if (result.protocolVersion !== ACP_PROTOCOL_VERSION) {
          return finish({ status: "unhealthy", lastError: "grok_acp_protocol_incompatible" });
        }
        if (capabilities?.loadSession !== true) {
          return finish({ status: "unhealthy", lastError: "grok_acp_load_session_unsupported" });
        }
        const hasCachedAuth = methodIds.includes(AUTH_METHOD_ID);
        const hasInteractiveAuth = methodIds.some((id) => INTERACTIVE_AUTH_METHOD_IDS.has(id));
        if (options.includeModels === false) {
          if (hasCachedAuth || hasInteractiveAuth) {
            return finish({ status: "compatible" });
          }
          return finish({ status: "unhealthy", lastError: "grok_acp_cached_auth_unsupported" });
        }
        if (!hasCachedAuth) {
          if (hasInteractiveAuth) {
            return finish({
              status: "unhealthy",
              lastError: "grok_acp_authentication_failed",
              lastErrorDetail: GROK_AUTH_ERROR_DETAIL,
            });
          }
          return finish({ status: "unhealthy", lastError: "grok_acp_cached_auth_unsupported" });
        }
        catalog = catalogFromInitialize(result) ?? catalog;
        session.request("authenticate", { methodId: AUTH_METHOD_ID });
        return;
      }
      authenticated = true;
      if (catalog) return finish({ status: "compatible", reasoning: catalog });
      catalogGraceTimer = setTimeout(
        () => finish({ status: "compatible" }),
        options.catalogGraceMs ?? CATALOG_NOTIFICATION_GRACE_MS,
      );
      catalogGraceTimer.unref?.();
    },
  });
}

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelDiscoveryError, RuntimeReasoningCatalog } from "../../contract.js";
import { acpProbeInitializeParams } from "../../internal/acp-lane-helpers.js";
import { runAcpProbeProcess, type DiscoveryProcessDependencies } from "../../internal/discovery-process.js";
import {
  classifyDiscoveryProcessError,
  makeModelDiscoveryError,
  MODEL_DISCOVERY_PROBE_TIMEOUT_MS,
} from "../../internal/model-discovery-error.js";
import {
  findAcpSelectConfigOption,
  flattenAcpSelectOptions,
} from "../../internal/model-catalog.js";
import { asRecord } from "../../internal/utils.js";

const ACP_PROTOCOL_VERSION = 1;
const AUTH_METHOD_ID = "cursor_login";
const EXCLUDED_CURSOR_MODELS = new Set(["default[]"]);
export const CURSOR_ACP_ARGS = ["acp", "--trust"] as const;

export function parseCursorAcpModelCatalog(session: unknown): RuntimeReasoningCatalog | undefined {
  const payload = asRecord(session);
  const modelConfig = findAcpSelectConfigOption(payload?.configOptions, "model", false);
  if (!modelConfig) return undefined;
  const models: RuntimeReasoningCatalog["models"][number][] = flattenAcpSelectOptions(
    modelConfig.options,
    0,
    EXCLUDED_CURSOR_MODELS,
  ).map((option) => ({
    id: option.value,
    ...(option.name ? { displayName: option.name } : {}),
    supportedReasoningEfforts: [],
  }));
  return models.length > 0 ? { updateMode: "unsupported", models } : undefined;
}

interface CursorCatalogProbeResult {
  readonly reasoning?: RuntimeReasoningCatalog;
  readonly modelDiscoveryError?: ModelDiscoveryError;
}

export async function probeCursorAcpCatalogWithResult(
  command?: string,
  options: DiscoveryProcessDependencies = {},
): Promise<CursorCatalogProbeResult> {
  let tempCwd: string | undefined;
  let cwd = options.cwd;
  if (!cwd) {
    try {
      tempCwd = mkdtempSync(join(tmpdir(), "alook-cursor-catalog-probe-"));
      cwd = tempCwd;
    } catch {
      return { modelDiscoveryError: makeModelDiscoveryError("cursor_model", "probe_failed") };
    }
  }

  try {
    return await runAcpProbeProcess<CursorCatalogProbeResult>({
      binary: "cursor-agent",
      args: [...CURSOR_ACP_ARGS],
      label: "Cursor",
      command,
      deps: { ...options, cwd },
      defaultTimeoutMs: MODEL_DISCOVERY_PROBE_TIMEOUT_MS,
      onSpawnError: () => ({
        modelDiscoveryError: makeModelDiscoveryError("cursor_model", "spawn_error"),
      }),
      onMalformedJson: (session) => session.finish({
        modelDiscoveryError: makeModelDiscoveryError("cursor_model", "protocol_error"),
      }),
      onExit: (session) => session.finish({
        modelDiscoveryError: makeModelDiscoveryError("cursor_model", "protocol_error"),
      }),
      onError: (error) => ({
        modelDiscoveryError: classifyDiscoveryProcessError("cursor_model", error),
      }),
      onStart: (session) => {
        session.request(
          "initialize",
          acpProbeInitializeParams({ name: "alook-agent-driver-probe", version: "0.1.25" }),
        );
      },
      onMessage: (message, session) => {
        if (message.id !== session.expectedId) return;
        if (message.error !== undefined) {
          const reason = session.expectedMethod === "authenticate" ? "auth_required" : "protocol_error";
          return session.finish({
            modelDiscoveryError: makeModelDiscoveryError("cursor_model", reason),
          });
        }
        if (!Object.prototype.hasOwnProperty.call(message, "result")) {
          return session.finish({
            modelDiscoveryError: makeModelDiscoveryError("cursor_model", "protocol_error"),
          });
        }
        if (session.expectedMethod === "authenticate") {
          session.request("session/new", { cwd, mcpServers: [] });
          return;
        }
        const result = asRecord(message.result);
        if (!result) {
          return session.finish({
            modelDiscoveryError: makeModelDiscoveryError("cursor_model", "protocol_error"),
          });
        }
        if (session.expectedMethod === "initialize") {
          const authMethods = Array.isArray(result.authMethods) ? result.authMethods : [];
          if (
            result.protocolVersion !== ACP_PROTOCOL_VERSION
            || !authMethods.some((method) => asRecord(method)?.id === AUTH_METHOD_ID)
          ) {
            return session.finish({
              modelDiscoveryError: makeModelDiscoveryError("cursor_model", "protocol_error"),
            });
          }
          session.request("authenticate", { methodId: AUTH_METHOD_ID });
          return;
        }
        if (
          session.expectedMethod !== "session/new"
          || typeof result.sessionId !== "string"
          || !result.sessionId.trim()
        ) {
          return session.finish({
            modelDiscoveryError: makeModelDiscoveryError("cursor_model", "protocol_error"),
          });
        }
        const reasoning = parseCursorAcpModelCatalog(result);
        if (!reasoning) {
          return session.finish({
            modelDiscoveryError: makeModelDiscoveryError("cursor_model", "parse_empty"),
          });
        }
        session.finish({ reasoning });
      },
    });
  } finally {
    if (tempCwd) {
      try {
        rmSync(tempCwd, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of isolated probe directory.
      }
    }
  }
}

export async function probeCursorAcpCatalog(
  command?: string,
  options: DiscoveryProcessDependencies = {},
): Promise<RuntimeReasoningCatalog | undefined> {
  return (await probeCursorAcpCatalogWithResult(command, options)).reasoning;
}

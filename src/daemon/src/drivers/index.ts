import {
  BUILTIN_BACKEND_IDS,
  createAgentDriverSdk,
  getBuiltinBackendCapabilities,
  type BackendCapabilities,
  type BackendProbe,
  type BuiltinBackendId,
} from "@alook/agent-driver";

export type RuntimeId = BuiltinBackendId;

interface DriverProbeOptions {
  readonly env?: NodeJS.ProcessEnv;
}

export interface AgentBackend {
  readonly id: RuntimeId;
  readonly capabilities: BackendCapabilities;
  probe(options?: DriverProbeOptions): Promise<BackendProbe<BackendCapabilities>>;
  discoverModels(options?: DriverProbeOptions): Promise<BackendProbe<BackendCapabilities>>;
}

export function getDriver(runtimeId: string): AgentBackend {
  if (!(BUILTIN_BACKEND_IDS as readonly string[]).includes(runtimeId)) {
    throw new Error(`Unknown runtime: ${runtimeId}. Available: ${BUILTIN_BACKEND_IDS.join(", ")}`);
  }
  const id = runtimeId as RuntimeId;
  return {
    id,
    capabilities: getBuiltinBackendCapabilities(id),
    probe: (options?: DriverProbeOptions) =>
      createAgentDriverSdk().probe({
        backend: id,
        includeModels: false,
        ...(options?.env ? { env: options.env } : {}),
      }),
    discoverModels: (options?: DriverProbeOptions) =>
      createAgentDriverSdk().probe({ backend: id, ...(options?.env ? { env: options.env } : {}) }),
  };
}

export function listRuntimeIds(): RuntimeId[] {
  return [...BUILTIN_BACKEND_IDS];
}

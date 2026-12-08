import type { BackendCapabilities, BackendProbe } from "@alook/agent-driver";
import { getDriver, listRuntimeIds, type RuntimeId } from "../drivers/index.js";
import { readShellEnvironment } from "./shell-environment.js";

export interface DaemonProbeBackendReport {
  id: RuntimeId;
  status: "healthy" | "unhealthy";
  version?: string;
  error?: {
    code: string;
    message: string;
  };
}

export interface DaemonProbeReport {
  envSource: "login_shell" | "current_process";
  envFallbackReason?: string;
  backends: DaemonProbeBackendReport[];
}

export class UnknownBackendError extends Error {
  readonly backend: string;
  readonly available: RuntimeId[];

  constructor(backend: string, available: RuntimeId[]) {
    super(`unknown backend "${backend}"`);
    this.name = "UnknownBackendError";
    this.backend = backend;
    this.available = available;
  }
}

export interface DaemonProbeOptions {
  backend?: string;
  currentEnv?: boolean;
  readEnvironment?: typeof readShellEnvironment;
  listIds?: () => RuntimeId[];
  probeBackend?: (id: RuntimeId) => Promise<BackendProbe<BackendCapabilities>>;
}

async function withTemporaryEnv<T>(
  nextEnv: NodeJS.ProcessEnv,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (!(key in nextEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(nextEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function probeTargetIds(
  targetIds: RuntimeId[],
  probeBackend: (id: RuntimeId) => Promise<BackendProbe<BackendCapabilities>>,
): Promise<DaemonProbeBackendReport[]> {
  const results: DaemonProbeBackendReport[] = [];
  for (const id of targetIds) {
    try {
      const probe = await probeBackend(id);
      if (probe.status === "healthy") {
        results.push({
          id,
          status: "healthy",
          ...(probe.version ? { version: probe.version } : {}),
        });
      } else {
        results.push({
          id,
          status: "unhealthy",
          error: {
            code: probe.error.code || "probe_failed",
            message: probe.error.message || "Backend probe failed",
          },
        });
      }
    } catch (err) {
      const code = (err as { code?: string } | undefined)?.code || "probe_threw";
      const message = err instanceof Error ? err.message : String(err);
      results.push({
        id,
        status: "unhealthy",
        error: {
          code,
          message: message || "Backend probe threw an error",
        },
      });
    }
  }
  return results;
}

export async function daemonProbe(
  options: DaemonProbeOptions = {},
): Promise<DaemonProbeReport> {
  const availableIds = (options.listIds ?? listRuntimeIds)();
  const requested = options.backend?.trim();
  let targetIds: RuntimeId[];
  if (requested) {
    if (!availableIds.includes(requested as RuntimeId)) {
      throw new UnknownBackendError(requested, availableIds);
    }
    targetIds = [requested as RuntimeId];
  } else {
    targetIds = availableIds;
  }

  const probeBackend = options.probeBackend ?? ((id: RuntimeId) => getDriver(id).probe());

  if (options.currentEnv) {
    const backends = await probeTargetIds(targetIds, probeBackend);
    return { envSource: "current_process", backends };
  }

  let shellEnv: NodeJS.ProcessEnv | null = null;
  try {
    shellEnv = await (options.readEnvironment ?? readShellEnvironment)();
  } catch {
    shellEnv = null;
  }

  if (shellEnv) {
    const backends = await withTemporaryEnv(shellEnv, () =>
      probeTargetIds(targetIds, probeBackend),
    );
    return { envSource: "login_shell", backends };
  }

  const backends = await probeTargetIds(targetIds, probeBackend);
  return {
    envSource: "current_process",
    envFallbackReason: "login_shell_unavailable",
    backends,
  };
}

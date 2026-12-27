import { requiresExplicitModel } from "./bot-model";
import { resolveReasoningEffort } from "./bot-reasoning-effort";
import type { RuntimeReasoningCatalog } from "../runtime-config";

export interface ProjectableMachineRuntime {
  id: string;
  version?: string;
  status: "healthy" | "unhealthy";
  reasoning?: RuntimeReasoningCatalog;
}

export function visibleRuntimes<T extends { id: string }>(
  runtimes: readonly T[],
  selectedRuntime?: string,
): T[] {
  return runtimes.filter(({ id }) => (id !== "codex" && id !== "antigravity") || selectedRuntime === id);
}

export function projectMachineBackends(
  runtimes: readonly ProjectableMachineRuntime[],
  options: { includeCatalogMetadata?: boolean } = {},
) {
  return visibleRuntimes(runtimes).map((runtime) => ({
    id: runtime.id,
    version: runtime.version,
    health: runtime.status,
    modelRequired: requiresExplicitModel(runtime.id),
    ...(options.includeCatalogMetadata === false
      ? {}
      : {
          catalogState: runtime.reasoning ? "reported" : "not_reported",
          catalogOrigin: runtime.reasoning?.catalogOrigin ?? "unknown",
        }),
  }));
}

export function projectModelOptions(
  machineId: string,
  runtime: Pick<ProjectableMachineRuntime, "id" | "reasoning">,
  model?: string | null,
  options: { includeCatalogMetadata?: boolean } = {},
) {
  const catalog: RuntimeReasoningCatalog | undefined = runtime.reasoning;
  const base = {
    machineId,
    backendId: runtime.id,
    source: "stored_report",
    readAt: new Date().toISOString(),
    observedAt: null,
    ...(options.includeCatalogMetadata === false
      ? {}
      : {
          catalogOrigin: catalog?.catalogOrigin ?? "unknown",
          catalogState: catalog ? "reported" : "not_reported",
        }),
    modelRequired: requiresExplicitModel(runtime.id),
  };
  const present = (entry: NonNullable<RuntimeReasoningCatalog["models"]>[number]) => ({
    id: entry.id,
    ...(entry.displayName ? { displayName: entry.displayName } : {}),
    reasoningEfforts: entry.supportedReasoningEfforts,
    defaultReasoningEffort: entry.defaultReasoningEffort ?? null,
  });
  if (model != null) {
    const entry = catalog?.models.find((item) => item.id === model);
    if (entry) {
      return {
        ...base,
        inCatalog: true,
        model: present(entry),
      };
    }
    const fallback = resolveReasoningEffort(runtime, model, null);
    return {
      ...base,
      inCatalog: false,
      model: {
        id: model,
        reasoningEfforts: fallback.options.length > 0 ? fallback.options : null,
        defaultReasoningEffort: null,
      },
    };
  }
  return {
    ...base,
    defaultModelId: catalog?.defaultModelId ?? null,
    models: catalog ? catalog.models.map(present) : null,
  };
}

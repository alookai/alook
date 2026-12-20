import { BUILTIN_BACKEND_IDS } from "@alook/agent-driver";
import { BOT_MODEL_NAME_MAX_LENGTH, requiresExplicitModel, visibleRuntimes } from "@alook/shared";
import { WORK_MODEL_REGEX } from "@alook/shared/community-work-threads";
import type { HostReadyRuntime } from "../server/contract.js";
import { LocalClonesError, type LocalCloneOverride } from "./store.js";

export interface CloneMachineRuntimeReader {
  getRuntime(id: string): HostReadyRuntime | undefined;
  listRuntimes(): HostReadyRuntime[];
}

export interface CreateCloneOptions {
  backend?: string;
  model?: string;
}

function isRetiredBackend(id: string): boolean {
  return visibleRuntimes([{ id }]).length === 0;
}

export function healthyAvailableBackends(machine: CloneMachineRuntimeReader): string[] {
  return visibleRuntimes(machine.listRuntimes())
    .filter((runtime) => (runtime.status ?? "healthy") === "healthy")
    .map((runtime) => runtime.id);
}

export function pickDefaultRemoteBackend(machine: CloneMachineRuntimeReader): string | undefined {
  const healthy = healthyAvailableBackends(machine);
  return healthy.find((id) => !requiresExplicitModel(id)) ?? healthy[0];
}

export function validateDefaultRemoteBackend(
  backendId: string | undefined,
  model: string | null | undefined,
  machine: CloneMachineRuntimeReader | undefined,
): void {
  const availableBackends = machine ? healthyAvailableBackends(machine) : [];
  if (!backendId) {
    throw new LocalClonesError(
      503,
      "backend_not_available",
      "no healthy backend is available on this machine",
      {
        hint: "Ensure at least one supported runtime is healthy on the target machine, or pass --backend <id>.",
        details: { availableBackends },
      },
    );
  }
  if (machine) assertBackendAvailable(machine, backendId);
  if (requiresExplicitModel(backendId) && !model?.trim()) {
    throw new LocalClonesError(
      400,
      "model_required",
      `backend "${backendId}" requires an explicit --model`,
      {
        hint: `Pass --model <id> (run \`alook platform machine --models --id <cm_id> --backend ${backendId}\` to inspect available models).`,
        details: { availableBackends },
      },
    );
  }
}

export function assertBackendAvailable(
  machine: CloneMachineRuntimeReader,
  backendId: string,
  options?: { allowRetired?: boolean },
): void {
  const availableBackends = healthyAvailableBackends(machine);
  const isRetired = isRetiredBackend(backendId);
  const runtime = isRetired && !options?.allowRetired ? undefined : machine.getRuntime(backendId);
  if (!runtime) {
    throw new LocalClonesError(
      400,
      "backend_not_available",
      `backend "${backendId}" is ${isRetired ? "retired and cannot be selected for new clones" : "not available on this machine"}`,
      {
        hint: "Run `alook platform machine --backends` to see available backends on this machine.",
        details: { availableBackends },
      },
    );
  }
  if ((runtime.status ?? "healthy") !== "healthy") {
    throw new LocalClonesError(
      409,
      "backend_unhealthy",
      `backend "${backendId}" is currently unhealthy on this machine`,
      {
        hint: "Choose a healthy backend from availableBackends or check daemon logs.",
        details: {
          availableBackends,
          ...(runtime.lastError ? { lastError: runtime.lastError } : {}),
        },
      },
    );
  }
}

export function validateCloneOverride(
  options: CreateCloneOptions | undefined,
  parentBackendId: string | undefined,
  machine: CloneMachineRuntimeReader | undefined,
): LocalCloneOverride | undefined {
  if (options === undefined || (options.backend === undefined && options.model === undefined)) {
    return undefined;
  }

  let explicitBackend: string | undefined;
  if (options.backend !== undefined) {
    const trimmed = options.backend.trim();
    if (!trimmed) {
      throw new LocalClonesError(400, "invalid_backend", "--backend must be a non-empty backend ID");
    }
    if (machine) {
      assertBackendAvailable(machine, trimmed);
    } else if (
      isRetiredBackend(trimmed)
      || !(BUILTIN_BACKEND_IDS as readonly string[]).includes(trimmed)
    ) {
      throw new LocalClonesError(400, "backend_not_available", `backend "${trimmed}" is not available on this machine`, {
        hint: "Run `alook platform machine --backends` to see available backends on this machine.",
      });
    }
    explicitBackend = trimmed;
  }

  let validatedModel: string | undefined;
  if (options.model !== undefined) {
    const trimmed = options.model.trim();
    if (!trimmed) {
      throw new LocalClonesError(400, "invalid_model", "--model must be a non-empty model ID");
    }
    if (trimmed.length > BOT_MODEL_NAME_MAX_LENGTH || !WORK_MODEL_REGEX.test(trimmed)) {
      throw new LocalClonesError(
        400,
        "invalid_model",
        `invalid --model value (must be <= ${BOT_MODEL_NAME_MAX_LENGTH} chars matching allowed model ID characters)`,
        { hint: "Pass an exact model ID (run `alook platform machine --models --backend <id>`)." },
      );
    }
    validatedModel = trimmed;
  }

  const effectiveBackend = explicitBackend ?? parentBackendId;
  if (!effectiveBackend) {
    throw new LocalClonesError(
      503,
      "agent_unavailable",
      "host bot backend is unavailable; pass --backend <id> explicitly",
    );
  }
  if (!explicitBackend && machine) {
    assertBackendAvailable(machine, effectiveBackend, { allowRetired: true });
  }
  if (requiresExplicitModel(effectiveBackend) && validatedModel === undefined) {
    throw new LocalClonesError(
      400,
      "model_required",
      `backend "${effectiveBackend}" requires an explicit --model`,
      { hint: `Run \`alook platform machine --models --backend ${effectiveBackend}\` to inspect available models.` },
    );
  }

  return {
    backendId: effectiveBackend,
    ...(validatedModel !== undefined ? { model: validatedModel } : {}),
  };
}

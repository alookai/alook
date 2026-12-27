// Stored model names are not a catalog gate: non-empty names remain launchable.
import { KNOWN_REASONING_EFFORTS, type ModelConfig } from "../runtime-config";

const KNOWN_REASONING_EFFORT_SET: ReadonlySet<string> = new Set(KNOWN_REASONING_EFFORTS);

export const BOT_MODEL_NAME_MAX_LENGTH = 100;

export const OPENCODE_MODEL_FORMAT_ERROR =
  "Use provider/model format (e.g. anthropic/claude-sonnet-4-5)";

export function requiresExplicitModel(runtime: string | null | undefined): boolean {
  return runtime === "opencode" || runtime === "pi-durable" || runtime === "cursor-sdk";
}

export function isValidOpenCodeModelFormat(model: string): boolean {
  const trimmed = model.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) return false;
  const slash = trimmed.indexOf("/");
  if (slash < 1 || slash === trimmed.length - 1) return false;
  const modelId = trimmed.slice(slash + 1);
  return modelId.length > 0 && !modelId.startsWith("/");
}

export function validateRuntimeModelFormat(
  runtime: string | null | undefined,
  model: string | null | undefined,
  catalogModelIds?: readonly string[],
): string | undefined {
  if (runtime !== "opencode") return undefined;
  const trimmed = (model ?? "").trim();
  if (trimmed.length === 0) return undefined;
  if (catalogModelIds?.includes(trimmed)) return undefined;
  return isValidOpenCodeModelFormat(trimmed) ? undefined : OPENCODE_MODEL_FORMAT_ERROR;
}

export const MODEL_SELECT_DEFAULT = "__default__";

export const MODEL_SELECT_CUSTOM = "__custom__";

// Blank stored names select the runtime default; all other names remain named.
export function resolveModelConfig(modelName: string | null): ModelConfig {
  const name = (modelName ?? "").trim();
  if (name.length === 0) return { kind: "default" };
  return { kind: "named", name };
}

/**
 * Card label. `null` when the model is default (the card renders no segment).
 *
 * Display rule: the stored value is always the full launchable id; strip
 * exactly ONE leading `` `${runtime}-` `` prefix when present, and nothing
 * else. A name equal to the bare runtime is returned unchanged (never emptied).
 *   ("claude", "claude-opus-4-6") → "opus-4-6"
 *   ("codex", "gpt-5.4")         → "gpt-5.4"
 *   ("claude", "claude")         → "claude"
 *   (*, null)                    → null
 */
export function formatModelLabel(
  runtime: string | null,
  modelName: string | null
): string | null {
  const name = (modelName ?? "").trim();
  if (name.length === 0) return null;
  if (runtime) {
    const prefix = `${runtime}-`;
    if (name.startsWith(prefix) && name.length > prefix.length) {
      return name.slice(prefix.length);
    }
  }
  return name;
}

function effortSuffix(base: string, candidate: string): string | null {
  const prefix = `${base}-`;
  if (!candidate.startsWith(prefix)) return null;
  const suffix = candidate.slice(prefix.length).toLowerCase();
  return KNOWN_REASONING_EFFORT_SET.has(suffix) ? suffix : null;
}

export function isObservedModelMatchingSelection(
  runtime: string | null,
  observedModel: string | null,
  selectedModel: string | null,
  reasoningEffort?: string | null
): boolean {
  const actual = formatModelLabel(runtime, observedModel);
  const selected = formatModelLabel(runtime, selectedModel);
  if (!actual || !selected) return false;
  if (actual === selected) return true;
  const normalizedRuntime = runtime?.trim().toLowerCase();
  if (normalizedRuntime !== "agy" && normalizedRuntime !== "antigravity") return false;
  if (effortSuffix(actual, selected)) return true;
  const observedEffort = effortSuffix(selected, actual);
  if (!observedEffort) return false;
  const normalizedEffort = reasoningEffort?.trim().toLowerCase();
  return !normalizedEffort || observedEffort === normalizedEffort;
}

export function modelSelectState(
  modelIds: readonly string[],
  modelName: string | null
): { selectValue: string; customName: string } {
  const name = (modelName ?? "").trim();
  if (name.length === 0) return { selectValue: MODEL_SELECT_DEFAULT, customName: "" };
  const inCatalog = modelIds.includes(name);
  if (inCatalog) return { selectValue: name, customName: "" };
  return { selectValue: MODEL_SELECT_CUSTOM, customName: name };
}

// Base UI can emit null when a Select is cleared; this must mean Default.
export function modelNameFromSelect(
  selectValue: string | null,
  customName: string
): string | null {
  if (selectValue === null || selectValue === MODEL_SELECT_DEFAULT) return null;
  if (selectValue === MODEL_SELECT_CUSTOM) {
    const trimmed = customName.trim();
    return trimmed.length === 0 ? null : trimmed;
  }
  return selectValue;
}

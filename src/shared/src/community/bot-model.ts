// Stored model names are not a catalog gate: non-empty names remain launchable.
import { KNOWN_REASONING_EFFORTS, MODEL_NAME_REGEX, type ModelConfig } from "../runtime-config";

const KNOWN_REASONING_EFFORT_SET: ReadonlySet<string> = new Set(KNOWN_REASONING_EFFORTS);

const PROVIDER_MODEL_RUNTIMES: ReadonlySet<string> = new Set(["opencode", "pi", "pi-durable"]);

const CATALOG_STRICT_RUNTIMES: ReadonlySet<string> = new Set([
  "agy",
  "antigravity",
  "cursor",
  "devin",
  "grok",
  "pi-durable",
]);

export const BOT_MODEL_NAME_MAX_LENGTH = 100;

export const MODEL_FORMAT_CHARS_ERROR =
  "Use only letters, numbers, dots, dashes, or slashes — no spaces or special symbols.";

export const PROVIDER_MODEL_FORMAT_ERROR =
  "Include the company and model name, like anthropic/claude-sonnet-4-5.";

export const OPENCODE_MODEL_FORMAT_ERROR = PROVIDER_MODEL_FORMAT_ERROR;

export function requiresExplicitModel(runtime: string | null | undefined): boolean {
  return runtime === "opencode" || runtime === "pi-durable" || runtime === "cursor-sdk";
}

export function requiresProviderModelFormat(runtime: string | null | undefined): boolean {
  return typeof runtime === "string" && PROVIDER_MODEL_RUNTIMES.has(runtime.trim().toLowerCase());
}

export function isCatalogStrictRuntime(runtime: string | null | undefined): boolean {
  return typeof runtime === "string" && CATALOG_STRICT_RUNTIMES.has(runtime.trim().toLowerCase());
}

export function allowsCustomModelInput(
  runtime: string | null | undefined,
  catalogModelIds?: readonly string[],
): boolean {
  if (!isCatalogStrictRuntime(runtime)) return true;
  return (catalogModelIds?.length ?? 0) === 0;
}

export function isValidModelNameChars(model: string): boolean {
  const trimmed = model.trim();
  return trimmed.length > 0 && trimmed.length <= BOT_MODEL_NAME_MAX_LENGTH && MODEL_NAME_REGEX.test(trimmed);
}

export function isValidProviderModelFormat(model: string): boolean {
  const trimmed = model.trim();
  if (!isValidModelNameChars(trimmed)) return false;
  const slash = trimmed.indexOf("/");
  if (slash < 1 || slash === trimmed.length - 1) return false;
  const modelId = trimmed.slice(slash + 1);
  return modelId.length > 0 && !modelId.startsWith("/");
}

export const isValidOpenCodeModelFormat = isValidProviderModelFormat;

export function validateRuntimeModelFormat(
  runtime: string | null | undefined,
  model: string | null | undefined,
  catalogModelIds?: readonly string[],
): string | undefined {
  const trimmed = (model ?? "").trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > BOT_MODEL_NAME_MAX_LENGTH) {
    return `Model name must be ${BOT_MODEL_NAME_MAX_LENGTH} characters or fewer`;
  }
  if (!MODEL_NAME_REGEX.test(trimmed)) {
    return MODEL_FORMAT_CHARS_ERROR;
  }
  if (!requiresProviderModelFormat(runtime)) return undefined;
  if (catalogModelIds?.includes(trimmed)) return undefined;
  return isValidProviderModelFormat(trimmed) ? undefined : PROVIDER_MODEL_FORMAT_ERROR;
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

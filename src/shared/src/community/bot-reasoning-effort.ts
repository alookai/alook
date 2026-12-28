import type {
  ReasoningEffort,
  ReasoningEffortOption,
  RuntimeReasoningCatalog,
} from "../runtime-config";

export type RuntimeReasoningDescriptor = {
  reasoning?: RuntimeReasoningCatalog;
};

export type ReasoningEffortResolution = {
  modelId: string | null;
  options: readonly ReasoningEffortOption[];
  defaultReasoningEffort: ReasoningEffort | null;
  canonicalEffort: ReasoningEffort | null;
  supported: boolean;
};

function resolveSuggestionCatalogEfforts(
  catalog: RuntimeReasoningCatalog | undefined,
): readonly ReasoningEffortOption[] {
  if (catalog?.catalogOrigin !== "adapter_suggestions" || catalog.models.length === 0) {
    return [];
  }
  const first = catalog.models[0]!.supportedReasoningEfforts;
  if (first.length === 0) return [];
  const expected = first.map((option) => option.value);
  const uniform = catalog.models.every(
    (model) =>
      model.supportedReasoningEfforts.length === expected.length
      && model.supportedReasoningEfforts.every((option, index) => option.value === expected[index]),
  );
  return uniform ? first : [];
}

const REASONING_EFFORT_LABELS: ReadonlyMap<string, string> = new Map([
  ["xhigh", "Extra high"],
]);

export function formatReasoningEffortLabel(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  const mapped = REASONING_EFFORT_LABELS.get(trimmed.toLowerCase());
  if (mapped) return mapped;
  return `${trimmed.slice(0, 1).toUpperCase()}${trimmed.slice(1)}`;
}

export function resolveReasoningEffort(
  runtime: RuntimeReasoningDescriptor | null | undefined,
  modelName: string | null,
  requested: ReasoningEffort | null,
): ReasoningEffortResolution {
  const catalog = runtime?.reasoning;
  const modelId = modelName ?? catalog?.defaultModelId ?? null;
  const model = modelId
    ? catalog?.models.find((candidate) => candidate.id === modelId)
    : undefined;
  const options = model
    ? model.supportedReasoningEfforts
    : resolveSuggestionCatalogEfforts(catalog);
  const supported = requested === null || options.some((option) => option.value === requested);
  return {
    modelId,
    options,
    defaultReasoningEffort: model?.defaultReasoningEffort ?? null,
    canonicalEffort: supported ? requested : null,
    supported,
  };
}

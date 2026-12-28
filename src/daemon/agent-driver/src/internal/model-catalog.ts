import type { RuntimeReasoningCatalog } from "../contract.js";
import { asRecord } from "./utils.js";

export const RUNTIME_MODEL_CATALOG_MAX = 1024;
export const REASONING_EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
const RUNTIME_MODEL_ID_MAX = 100;
const ACP_DISPLAY_NAME_MAX = 256;
const ACP_OPTION_NESTING_MAX = 16;

export function compareReasoningEffort(a: string, b: string): number {
  const rankA = (REASONING_EFFORT_ORDER as readonly string[]).indexOf(a);
  const rankB = (REASONING_EFFORT_ORDER as readonly string[]).indexOf(b);
  if (rankA !== -1 && rankB !== -1) return rankA - rankB;
  if (rankA !== -1) return -1;
  if (rankB !== -1) return 1;
  return 0;
}

export interface AcpSelectOption {
  readonly value: string;
  readonly name?: string;
}

export function normalizeRuntimeModelId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  if (!id || id.length > RUNTIME_MODEL_ID_MAX || /\s/.test(id)) return undefined;
  return id;
}

export function flattenAcpSelectOptions(
  value: unknown,
  depth = 0,
  excludeValues?: ReadonlySet<string>,
): AcpSelectOption[] {
  if (!Array.isArray(value) || depth > ACP_OPTION_NESTING_MAX) return [];
  const entries: AcpSelectOption[] = [];
  const seen = new Set<string>();
  const visit = (items: unknown, level: number) => {
    if (!Array.isArray(items) || level > ACP_OPTION_NESTING_MAX) return;
    for (const item of items) {
      if (entries.length >= RUNTIME_MODEL_CATALOG_MAX) return;
      if (Array.isArray(item)) {
        visit(item, level + 1);
        continue;
      }
      const row = asRecord(item);
      if (!row) continue;
      const id = normalizeRuntimeModelId(row.value ?? row.modelId);
      if (id && !seen.has(id) && !excludeValues?.has(id)) {
        seen.add(id);
        const rawName = typeof row.name === "string" ? row.name.trim() : "";
        const name = rawName && rawName.length <= ACP_DISPLAY_NAME_MAX ? rawName : undefined;
        entries.push({ value: id, ...(name ? { name } : {}) });
      }
      if (Array.isArray(row.options)) visit(row.options, level + 1);
    }
  };
  visit(value, depth);
  return entries;
}

export function findAcpSelectConfigOption(
  options: unknown,
  categoryOrId: string,
  requireSelectType = true,
): Record<string, unknown> | undefined {
  const items = Array.isArray(options)
    ? options
    : options && typeof (options as Iterable<unknown>)[Symbol.iterator] === "function"
      ? options as Iterable<unknown>
      : null;
  if (!items) return undefined;
  for (const item of items) {
    const option = asRecord(item);
    if (!option) continue;
    if (requireSelectType && option.type !== "select") continue;
    if (option.category === categoryOrId || option.id === categoryOrId) return option;
  }
  return undefined;
}

function catalogFromIds(ids: Iterable<string>): RuntimeReasoningCatalog | undefined {
  const seen = new Set<string>();
  const models: RuntimeReasoningCatalog["models"][number][] = [];
  for (const rawId of ids) {
    const id = normalizeRuntimeModelId(rawId);
    if (!id || seen.has(id)) continue;
    if (models.length >= RUNTIME_MODEL_CATALOG_MAX) break;
    seen.add(id);
    models.push({ id, supportedReasoningEfforts: [] });
  }
  if (models.length === 0) return undefined;
  return { updateMode: "unsupported", models };
}

/** Parse OpenCode's `--pure` output: exactly one `provider/model` id per row. */
export function parseOpenCodeModelCatalog(output: string): RuntimeReasoningCatalog | undefined {
  const ids = output.split(/\r?\n/).flatMap((line) => {
    const id = normalizeRuntimeModelId(line);
    return id && /^[^/]+\/.+$/.test(id) ? [id] : [];
  });
  return catalogFromIds(ids);
}

/** Format Pi SDK `ModelRegistry.getAvailable()` entries as canonical provider/id ids. */
export function parsePiModelCatalog(values: unknown): RuntimeReasoningCatalog | undefined {
  if (!Array.isArray(values)) return undefined;
  const ids = values.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const model = value as Record<string, unknown>;
    const provider = normalizeRuntimeModelId(model.provider);
    const id = normalizeRuntimeModelId(model.id);
    return provider && id && !provider.includes("/") ? [`${provider}/${id}`] : [];
  });
  return catalogFromIds(ids);
}

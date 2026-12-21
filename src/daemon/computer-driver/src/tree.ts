import type { ComputerBounds } from "./contract.js";

export const NO_TREE_CHANGE_MESSAGE = "No change in the accessibility tree since the previous snapshot.";
export const DEFAULT_BASELINE_MAX_WINDOWS = 32;
export const DEFAULT_BASELINE_TTL_MS = 120_000;
export const MAX_DIFF_TO_FULL_RATIO = 0.6;

const TREE_LINE_RE = /^(\d+)\s+(\S+)(.*)$/;
const DISABLED_TOKEN_RE = /\[disabled\]|\bdisabled=true\b/i;
const VOLATILE_COORD_RE =
  /(?:\s+@\(\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s+\d+(?:\.\d+)?x\d+(?:\.\d+)?\s*\)|\s+\[\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?\s*\])+\s*$/;

export interface ParsedTreeLine {
  readonly lineIndex: number;
  readonly depth: number;
  readonly index: number | null;
  readonly role: string;
  readonly raw: string;
  readonly disabled: boolean;
  readonly parentLineIndex: number | null;
}

export interface FilterTreeOptions { query?: string; maxElements?: number }
export interface FilteredTreeResult { treeText: string; elementCount: number; truncated: boolean }
export interface ComputerTreeBaselinesOptions { maxWindows?: number; ttlMs?: number; now?: () => number }

export function parseTreeLines(treeText: string): ParsedTreeLine[] {
  if (!treeText) return [];
  const parsed: ParsedTreeLine[] = [];
  const depthStack: Array<{ depth: number; lineIndex: number }> = [];

  for (const raw of treeText.replace(/\r\n?/g, "\n").split("\n")) {
    if (raw.length === 0) continue;
    let depth = 0;
    while (depth < raw.length && raw[depth] === "\t") depth += 1;

    const body = raw.slice(depth);
    const match = TREE_LINE_RE.exec(body);
    const parsedIndex = match ? Number.parseInt(match[1]!, 10) : null;
    while (depthStack.length > 0 && depthStack[depthStack.length - 1]!.depth >= depth) depthStack.pop();

    const lineIndex = parsed.length;
    parsed.push({
      lineIndex,
      depth,
      index: parsedIndex !== null && Number.isSafeInteger(parsedIndex) ? parsedIndex : null,
      role: match ? match[2]! : "",
      raw,
      disabled: DISABLED_TOKEN_RE.test(body),
      parentLineIndex: depthStack.length > 0 ? depthStack[depthStack.length - 1]!.lineIndex : null,
    });
    depthStack.push({ depth, lineIndex });
  }
  return parsed;
}

export function filterTreeText(treeText: string, options: FilterTreeOptions = {}): FilteredTreeResult {
  const lines = parseTreeLines(treeText);
  if (lines.length === 0) return { treeText: "", elementCount: 0, truncated: false };

  const trimmedQuery = options.query?.trim().toLowerCase();
  let selected = lines;
  if (trimmedQuery) {
    const keep = new Set<number>();
    for (const line of lines) {
      if (!line.raw.toLowerCase().includes(trimmedQuery)) continue;
      for (let cur: number | null = line.lineIndex; cur !== null && !keep.has(cur); cur = lines[cur]!.parentLineIndex) {
        keep.add(cur);
      }
    }
    selected = lines.filter((line) => keep.has(line.lineIndex));
  }

  let truncated = false;
  if (options.maxElements !== undefined && Number.isInteger(options.maxElements) && options.maxElements >= 0 && selected.length > options.maxElements) {
    selected = selected.slice(0, options.maxElements);
    truncated = true;
  }

  const indexedCount = selected.filter((line) => line.index !== null).length;
  return {
    treeText: selected.map((line) => line.raw).join("\n"),
    elementCount: indexedCount > 0 ? indexedCount : selected.length,
    truncated,
  };
}

function formatRemovedRanges(indices: readonly number[]): string[] {
  const sorted = [...indices].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    const start = sorted[i]!;
    let end = start;
    while (i + 1 < sorted.length && sorted[i + 1] === end + 1) {
      i += 1;
      end = sorted[i]!;
    }
    out.push(start === end ? `- ${start}` : `- ${start}-${end}`);
    i += 1;
  }
  return out;
}

function indexTree(lines: readonly ParsedTreeLine[]) {
  const byIndex = new Map<number, { line: ParsedTreeLine; order: number; parentIndex: number | null }>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.index === null || byIndex.has(line.index)) return null;
    const parentIndex = line.parentLineIndex !== null ? lines[line.parentLineIndex]!.index : null;
    byIndex.set(line.index, { line, order: i, parentIndex });
  }
  return byIndex;
}

function computeTreeDiff(previousTree: string, nextTree: string): string | undefined {
  if (previousTree === nextTree) return NO_TREE_CHANGE_MESSAGE;
  const prevLines = parseTreeLines(previousTree);
  const nextLines = parseTreeLines(nextTree);
  const prevByIndex = prevLines.length > 0 ? indexTree(prevLines) : null;
  const nextByIndex = nextLines.length > 0 ? indexTree(nextLines) : null;
  if (!prevByIndex || !nextByIndex) return undefined;

  let lastPrevOrder = -1;
  const changedLines: string[] = [];
  for (const nextLine of nextLines) {
    const prevNode = prevByIndex.get(nextLine.index!);
    if (!prevNode || prevNode.order <= lastPrevOrder) return undefined;
    lastPrevOrder = prevNode.order;

    const nextNode = nextByIndex.get(nextLine.index!)!;
    if (prevNode.parentIndex !== nextNode.parentIndex || prevNode.line.depth !== nextLine.depth) return undefined;
    if (prevNode.line.raw.replace(VOLATILE_COORD_RE, "") !== nextLine.raw.replace(VOLATILE_COORD_RE, "")) {
      changedLines.push(`~ ${nextLine.raw}`);
    }
  }

  const removed = prevLines.map((line) => line.index!).filter((idx) => !nextByIndex.has(idx));
  const diffLines = [...changedLines, ...formatRemovedRanges(removed)];
  if (diffLines.length === 0) return NO_TREE_CHANGE_MESSAGE;

  const diffText = diffLines.join("\n");
  return diffText.length > nextTree.length * MAX_DIFF_TO_FULL_RATIO ? undefined : diffText;
}

interface BaselineEntry {
  treeText: string;
  updatedAt: number;
  snapshotId?: string;
  captureId?: string;
  captureBounds?: ComputerBounds;
}

export class ComputerTreeBaselines {
  private readonly entries = new Map<string, BaselineEntry>();
  constructor(private readonly options: ComputerTreeBaselinesOptions = {}) {}

  get size(): number {
    this.pruneExpired();
    return this.entries.size;
  }

  getLatestSnapshotId(windowKey: string): string | undefined {
    this.pruneExpired();
    return this.entries.get(windowKey)?.snapshotId;
  }

  getLatestCaptureId(windowKey: string): string | undefined {
    this.pruneExpired();
    return this.entries.get(windowKey)?.captureId;
  }

  getLatestCaptureBounds(windowKey: string): ComputerBounds | undefined {
    this.pruneExpired();
    return this.entries.get(windowKey)?.captureBounds;
  }

  update(
    windowKey: string,
    fullTreeText: string,
    options: { fullTree?: boolean; snapshotId?: string; captureId?: string; captureBounds?: ComputerBounds } = {},
  ): string | undefined {
    const nowMs = (this.options.now ?? Date.now)();
    const ttlMs = this.options.ttlMs ?? DEFAULT_BASELINE_TTL_MS;
    const maxWindows = this.options.maxWindows ?? DEFAULT_BASELINE_MAX_WINDOWS;
    this.pruneExpired(nowMs);
    const existing = this.entries.get(windowKey);
    const previous = existing && nowMs - existing.updatedAt <= ttlMs ? existing.treeText : undefined;

    this.entries.delete(windowKey);
    const isFreshExisting = Boolean(existing && nowMs - existing.updatedAt <= ttlMs);
    const preservedCaptureId = options.captureId ?? (isFreshExisting ? existing?.captureId : undefined);
    const preservedCaptureBounds = options.captureId !== undefined
      ? options.captureBounds
      : (options.captureBounds ?? (isFreshExisting ? existing?.captureBounds : undefined));
    this.entries.set(windowKey, {
      treeText: fullTreeText,
      updatedAt: nowMs,
      ...(options.snapshotId !== undefined ? { snapshotId: options.snapshotId } : {}),
      ...(preservedCaptureId !== undefined ? { captureId: preservedCaptureId } : {}),
      ...(preservedCaptureBounds !== undefined ? { captureBounds: preservedCaptureBounds } : {}),
    });
    while (this.entries.size > maxWindows) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    return options.fullTree === true || previous === undefined ? undefined : computeTreeDiff(previous, fullTreeText);
  }

  clear(windowKey?: string): void {
    if (windowKey === undefined) this.entries.clear();
    else this.entries.delete(windowKey);
  }

  private pruneExpired(nowMs: number = (this.options.now ?? Date.now)()): void {
    const ttlMs = this.options.ttlMs ?? DEFAULT_BASELINE_TTL_MS;
    for (const [key, entry] of this.entries) {
      if (nowMs - entry.updatedAt > ttlMs) this.entries.delete(key);
    }
  }
}

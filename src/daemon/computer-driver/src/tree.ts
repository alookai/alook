export const NO_TREE_CHANGE_MESSAGE = "No change in the accessibility tree since the previous snapshot.";
export const DEFAULT_BASELINE_MAX_WINDOWS = 32;
export const DEFAULT_BASELINE_TTL_MS = 120_000;
export const MAX_DIFF_TO_FULL_RATIO = 0.6;

const TREE_LINE_RE = /^(\d+)\s+(\S+)(.*)$/;
const DISABLED_TOKEN_RE = /\[disabled\]|\bdisabled=true\b/i;
const VOLATILE_COORD_RE =
  /(?:\s+@\(\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s+\d+(?:\.\d+)?x\d+(?:\.\d+)?\s*\)|\s+\[\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?\s*\])+\s*$/;

export interface CaptureGeometry {
  readonly originX: number;
  readonly originY: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly width: number;
  readonly height: number;
}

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

function nodeBodySignature(line: ParsedTreeLine): string {
  const withoutVolatile = line.raw.replace(VOLATILE_COORD_RE, "");
  const body = withoutVolatile.slice(line.depth);
  const match = TREE_LINE_RE.exec(body);
  return match ? `${match[2]!}${match[3]!}` : body;
}

function lineSignature(line: ParsedTreeLine, lines: readonly ParsedTreeLine[]): string {
  const parentSig = line.parentLineIndex !== null ? nodeBodySignature(lines[line.parentLineIndex]!) : "";
  return `${line.depth}\0${parentSig}\0${nodeBodySignature(line)}`;
}

function computeLcsMatches(prevSigs: readonly string[], nextSigs: readonly string[]): Array<[number, number]> {
  const positionsBySig = new Map<string, number[]>();
  for (let j = nextSigs.length - 1; j >= 0; j -= 1) {
    const sig = nextSigs[j]!;
    let list = positionsBySig.get(sig);
    if (!list) {
      list = [];
      positionsBySig.set(sig, list);
    }
    list.push(j);
  }
  const tails: number[] = [];
  const tailNode: number[] = [];
  const nodePrevIdx: number[] = [];
  const nodeNextIdx: number[] = [];
  const nodeBack: number[] = [];
  let hasHighFreq = false;

  for (let i = 0; i < prevSigs.length; i += 1) {
    const positions = positionsBySig.get(prevSigs[i]!);
    if (!positions) continue;
    if (positions.length > 64) {
      hasHighFreq = true;
      continue;
    }
    for (const j of positions) {
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (tails[mid]! < j) lo = mid + 1;
        else hi = mid;
      }
      const id = nodePrevIdx.length;
      nodePrevIdx.push(i);
      nodeNextIdx.push(j);
      nodeBack.push(lo > 0 ? tailNode[lo - 1]! : -1);
      tails[lo] = j;
      tailNode[lo] = id;
    }
  }

  const anchors: Array<[number, number]> = [];
  let cur = tailNode.length > 0 ? tailNode[tailNode.length - 1]! : -1;
  while (cur !== -1) {
    anchors.push([nodePrevIdx[cur]!, nodeNextIdx[cur]!]);
    cur = nodeBack[cur]!;
  }
  anchors.reverse();
  if (!hasHighFreq) return anchors;

  // Monotonically match skipped >64-frequency signatures inside each anchor gap in O(N)
  const out: Array<[number, number]> = [];
  const sentinels: Array<[number, number]> = [...anchors, [prevSigs.length, nextSigs.length]];
  let prevCursor = 0;
  let nextCursor = 0;
  for (const [endP, endN] of sentinels) {
    const gapNext = new Map<string, number[]>();
    for (let j = nextCursor; j < endN; j += 1) {
      const sig = nextSigs[j]!;
      let positions = gapNext.get(sig);
      if (!positions) {
        positions = [];
        gapNext.set(sig, positions);
      }
      positions.push(j);
    }
    const gapHead = new Map<string, number>();
    let minNext = nextCursor;
    for (let i = prevCursor; i < endP; i += 1) {
      const sig = prevSigs[i]!;
      const positions = gapNext.get(sig);
      if (!positions) continue;
      let idx = gapHead.get(sig) ?? 0;
      while (idx < positions.length && positions[idx]! < minNext) idx += 1;
      if (idx < positions.length) {
        const matchedJ = positions[idx]!;
        gapHead.set(sig, idx + 1);
        minNext = matchedJ + 1;
        out.push([i, matchedJ]);
      }
    }
    if (endP < prevSigs.length && endN < nextSigs.length) out.push([endP, endN]);
    prevCursor = endP + 1;
    nextCursor = endN + 1;
  }
  return out;
}

function computeShiftResilientDiff(
  prevLines: readonly ParsedTreeLine[],
  nextLines: readonly ParsedTreeLine[],
  nextTreeLength: number,
): string | undefined {
  if (prevLines.length < 4 || nextLines.length < 4) return undefined;
  const prevSigs = prevLines.map((line) => lineSignature(line, prevLines));
  const nextSigs = nextLines.map((line) => lineSignature(line, nextLines));
  const matches = computeLcsMatches(prevSigs, nextSigs);
  if (matches.length < Math.ceil(nextLines.length * 0.5)) return undefined;

  const matchedPrev = new Set<number>();
  const matchedNext = new Set<number>();
  for (const [pi, ni] of matches) {
    matchedPrev.add(pi);
    matchedNext.add(ni);
  }

  const added: string[] = [];
  for (let j = 0; j < nextLines.length; j += 1) {
    if (!matchedNext.has(j)) added.push(`+ ${nextLines[j]!.raw}`);
  }
  const removedIndices: number[] = [];
  for (let i = 0; i < prevLines.length; i += 1) {
    if (!matchedPrev.has(i) && prevLines[i]!.index !== null) removedIndices.push(prevLines[i]!.index!);
  }

  const shiftLines: string[] = [];
  for (let matchIdx = 0; matchIdx < matches.length; ) {
    const [pi, ni] = matches[matchIdx]!;
    const pIdx = prevLines[pi]!.index;
    const nIdx = nextLines[ni]!.index;
    if (pIdx === null || nIdx === null || pIdx === nIdx) {
      matchIdx += 1;
      continue;
    }
    const delta = nIdx - pIdx;
    let endP = pIdx;
    let endN = nIdx;
    matchIdx += 1;
    while (matchIdx < matches.length) {
      const [pi2, ni2] = matches[matchIdx]!;
      const pIdx2 = prevLines[pi2]!.index;
      const nIdx2 = nextLines[ni2]!.index;
      if (pIdx2 === endP + 1 && nIdx2 === endN + 1 && nIdx2 - pIdx2 === delta) {
        endP = pIdx2;
        endN = nIdx2;
        matchIdx += 1;
      } else {
        break;
      }
    }
    const sign = delta > 0 ? `+${delta}` : String(delta);
    shiftLines.push(
      pIdx === endP
        ? `= shift ${sign} (${pIdx} -> ${nIdx})`
        : `= shift ${sign} (${pIdx}..${endP} -> ${nIdx}..${endN})`,
    );
  }

  const diffLines = [...added, ...formatRemovedRanges(removedIndices), ...shiftLines];
  if (diffLines.length === 0) return NO_TREE_CHANGE_MESSAGE;
  const diffText = diffLines.join("\n");
  return diffText.length > nextTreeLength * MAX_DIFF_TO_FULL_RATIO ? undefined : diffText;
}

function computeTreeDiff(previousTree: string, nextTree: string): string | undefined {
  if (previousTree === nextTree) return NO_TREE_CHANGE_MESSAGE;
  const prevLines = parseTreeLines(previousTree);
  const nextLines = parseTreeLines(nextTree);
  const prevByIndex = prevLines.length > 0 ? indexTree(prevLines) : null;
  const nextByIndex = nextLines.length > 0 ? indexTree(nextLines) : null;
  if (!prevByIndex || !nextByIndex) return undefined;

  let lastPrevOrder = -1;
  let sameIndexOk = true;
  const changedLines: string[] = [];
  for (const nextLine of nextLines) {
    const prevNode = prevByIndex.get(nextLine.index!);
    if (!prevNode || prevNode.order <= lastPrevOrder) {
      sameIndexOk = false;
      break;
    }
    lastPrevOrder = prevNode.order;

    const nextNode = nextByIndex.get(nextLine.index!)!;
    if (prevNode.parentIndex !== nextNode.parentIndex || prevNode.line.depth !== nextLine.depth) {
      sameIndexOk = false;
      break;
    }
    if (prevNode.line.raw.replace(VOLATILE_COORD_RE, "") !== nextLine.raw.replace(VOLATILE_COORD_RE, "")) {
      changedLines.push(`~ ${nextLine.raw}`);
    }
  }

  if (!sameIndexOk) {
    return computeShiftResilientDiff(prevLines, nextLines, nextTree.length);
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
  captureGeometry?: CaptureGeometry;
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

  getLatestCaptureGeometry(windowKey: string): CaptureGeometry | undefined {
    this.pruneExpired();
    return this.entries.get(windowKey)?.captureGeometry;
  }

  update(
    windowKey: string,
    fullTreeText: string,
    options: {
      fullTree?: boolean;
      snapshotId?: string;
      captureId?: string;
      captureGeometry?: CaptureGeometry;
      clearCapture?: boolean;
    } = {},
  ): string | undefined {
    const nowMs = (this.options.now ?? Date.now)();
    const ttlMs = this.options.ttlMs ?? DEFAULT_BASELINE_TTL_MS;
    const maxWindows = this.options.maxWindows ?? DEFAULT_BASELINE_MAX_WINDOWS;
    this.pruneExpired(nowMs);
    const existing = this.entries.get(windowKey);
    const previous = existing && nowMs - existing.updatedAt <= ttlMs ? existing.treeText : undefined;

    this.entries.delete(windowKey);
    const isFreshExisting = Boolean(existing && nowMs - existing.updatedAt <= ttlMs);
    const keepOldCapture = isFreshExisting && options.clearCapture !== true;
    const preservedCaptureId = options.captureId ?? (keepOldCapture ? existing?.captureId : undefined);
    const preservedGeometry = options.captureId !== undefined
      ? options.captureGeometry
      : (keepOldCapture ? existing?.captureGeometry : undefined);
    this.entries.set(windowKey, {
      treeText: fullTreeText,
      updatedAt: nowMs,
      ...(options.snapshotId !== undefined ? { snapshotId: options.snapshotId } : {}),
      ...(preservedCaptureId !== undefined ? { captureId: preservedCaptureId } : {}),
      ...(preservedGeometry !== undefined ? { captureGeometry: preservedGeometry } : {}),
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

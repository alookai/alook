import {
  PII_REDACTIONS_MAX_FILTER_ID_LENGTH,
  PII_REDACTIONS_MAX_FILTER_NAME_LENGTH,
  PII_REDACTIONS_MAX_SPANS,
  type PiiRedactionInputSpan,
} from "@alook/shared";

const MAX_MYERS_D = 64;
const TOKEN_RE = /\[REDACTED(?:_[A-Z0-9]+)*\]|[A-Za-z0-9_]+|[*#•·]+|[ \t]+|\r?\n|\s|[^\s]/gu;

export interface PiiPluginDiffStep {
  pluginId: string;
  pluginName: string;
  triggered: boolean;
  after: string;
}

interface EditHunk {
  beforeStart: number;
  beforeEnd: number;
  afterStart: number;
  afterEnd: number;
}

interface Token {
  text: string;
  start: number;
  end: number;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function truncateUtf16Safely(value: string, maxUnits: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxUnits) return trimmed;
  let end = maxUnits;
  if (end > 0 && isHighSurrogate(trimmed.charCodeAt(end - 1))) {
    end -= 1;
  }
  return trimmed.slice(0, end).trimEnd();
}

function tokenizeSlice(text: string, startOffset: number, endOffset: number): Token[] {
  const tokens: Token[] = [];
  const slice = text.slice(startOffset, endOffset);
  const re = new RegExp(TOKEN_RE.source, "gu");
  for (const match of slice.matchAll(re)) {
    const start = startOffset + match.index;
    tokens.push({
      text: match[0],
      start,
      end: start + match[0].length,
    });
  }
  return tokens;
}

function boundedTokenMyersHunks(
  beforeTokens: readonly Token[],
  afterTokens: readonly Token[],
  fallbackHunk: EditHunk,
): EditHunk[] {
  const n = beforeTokens.length;
  const m = afterTokens.length;
  const maxD = Math.min(MAX_MYERS_D, n + m);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!)) {
        x = v[k + 1 + offset]!;
      } else {
        x = v[k - 1 + offset]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && beforeTokens[x]!.text === afterTokens[y]!.text) {
        x += 1;
        y += 1;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  if (foundD === -1) {
    return [fallbackHunk];
  }

  const ops: Array<-1 | 0 | 1> = [];
  let x = n;
  let y = m;
  for (let d = foundD; d >= 1; d -= 1) {
    const prevV = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && prevV[k - 1 + offset]! < prevV[k + 1 + offset]!)
      ? k + 1
      : k - 1;
    const prevX = prevV[prevK + offset]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      ops.push(0);
    }
    if (x > prevX) {
      x -= 1;
      ops.push(-1);
    } else {
      y -= 1;
      ops.push(1);
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    ops.push(0);
  }
  ops.reverse();

  const hunks: EditHunk[] = [];
  let bi = 0;
  let ai = 0;
  let current: EditHunk | null = null;
  const beforeCursor = () => (bi < n ? beforeTokens[bi]!.start : fallbackHunk.beforeEnd);
  const afterCursor = () => (ai < m ? afterTokens[ai]!.start : fallbackHunk.afterEnd);

  for (const op of ops) {
    if (op === 0) {
      if (current) {
        hunks.push(current);
        current = null;
      }
      bi += 1;
      ai += 1;
      continue;
    }
    if (!current) {
      const bPos = beforeCursor();
      const aPos = afterCursor();
      current = { beforeStart: bPos, beforeEnd: bPos, afterStart: aPos, afterEnd: aPos };
    }
    if (op === -1) {
      current.beforeEnd = beforeTokens[bi]!.end;
      bi += 1;
    } else {
      current.afterEnd = afterTokens[ai]!.end;
      ai += 1;
    }
  }
  if (current) {
    hunks.push(current);
  }
  return hunks;
}

export function diffEditHunks(before: string, after: string): EditHunk[] {
  if (before === after) return [];
  const minLen = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < minLen && before.charCodeAt(prefix) === after.charCodeAt(prefix)) {
    prefix += 1;
  }
  if (prefix > 0 && isHighSurrogate(before.charCodeAt(prefix - 1))) {
    prefix -= 1;
  }

  const maxSuffix = minLen - prefix;
  let suffix = 0;
  while (
    suffix < maxSuffix
    && before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  if (suffix > 0 && isLowSurrogate(before.charCodeAt(before.length - suffix))) {
    suffix -= 1;
  }

  const beforeEnd = before.length - suffix;
  const afterEnd = after.length - suffix;
  const fallbackHunk: EditHunk = {
    beforeStart: prefix,
    beforeEnd,
    afterStart: prefix,
    afterEnd,
  };

  if (prefix === beforeEnd || prefix === afterEnd) {
    return [fallbackHunk];
  }

  const beforeTokens = tokenizeSlice(before, prefix, beforeEnd);
  const afterTokens = tokenizeSlice(after, prefix, afterEnd);
  if (beforeTokens.length <= 1 || afterTokens.length <= 1) {
    return [fallbackHunk];
  }

  const afterTokenSet = new Set<string>();
  for (const token of afterTokens) {
    afterTokenSet.add(token.text);
  }
  let hasInteriorMatch = false;
  for (const token of beforeTokens) {
    if (afterTokenSet.has(token.text)) {
      hasInteriorMatch = true;
      break;
    }
  }
  if (!hasInteriorMatch) {
    return [fallbackHunk];
  }

  return boundedTokenMyersHunks(beforeTokens, afterTokens, fallbackHunk);
}

function mapStartOffset(pos: number, hunks: readonly EditHunk[]): number {
  let shift = 0;
  for (const hunk of hunks) {
    if (hunk.beforeEnd <= pos) {
      shift += (hunk.afterEnd - hunk.afterStart) - (hunk.beforeEnd - hunk.beforeStart);
      continue;
    }
    if (hunk.beforeStart <= pos && pos < hunk.beforeEnd) {
      return hunk.afterStart;
    }
    break;
  }
  return pos + shift;
}

function mapEndOffset(pos: number, hunks: readonly EditHunk[]): number {
  let shift = 0;
  for (const hunk of hunks) {
    if (hunk.beforeStart === hunk.beforeEnd && hunk.beforeStart === pos) {
      break;
    }
    if (hunk.beforeEnd < pos) {
      shift += (hunk.afterEnd - hunk.afterStart) - (hunk.beforeEnd - hunk.beforeStart);
      continue;
    }
    if (hunk.beforeStart < pos && pos <= hunk.beforeEnd) {
      return hunk.afterEnd;
    }
    break;
  }
  return pos + shift;
}

function hunkOverlapsSpan(hunk: EditHunk, spanStart: number, spanEnd: number): boolean {
  if (hunk.beforeStart === hunk.beforeEnd) {
    return spanStart < hunk.beforeStart && hunk.beforeStart < spanEnd;
  }
  return hunk.beforeStart < spanEnd && hunk.beforeEnd > spanStart;
}

function normalizeSpans(
  spans: readonly PiiRedactionInputSpan[],
  textLength: number,
): PiiRedactionInputSpan[] {
  const valid = spans
    .filter((span) => (
      span.start >= 0
      && span.end <= textLength
      && span.start < span.end
      && span.filterId.length > 0
      && span.filterName.length > 0
    ))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: PiiRedactionInputSpan[] = [];
  for (const span of valid) {
    const prev = merged.at(-1);
    if (!prev) {
      merged.push({ ...span });
      continue;
    }
    if (span.start < prev.end) {
      if (span.end <= prev.end) continue;
      if (span.filterId === prev.filterId) {
        prev.end = span.end;
      } else {
        merged.push({ ...span, start: prev.end });
      }
      continue;
    }
    if (span.start === prev.end && span.filterId === prev.filterId) {
      prev.end = span.end;
      continue;
    }
    merged.push({ ...span });
  }
  return merged;
}

function composeStepSpans(
  priorSpans: readonly PiiRedactionInputSpan[],
  hunks: readonly EditHunk[],
  afterLength: number,
  step: Pick<PiiPluginDiffStep, "pluginId" | "pluginName" | "triggered">,
): PiiRedactionInputSpan[] {
  if (hunks.length === 0) return [...priorSpans];

  const filterId = truncateUtf16Safely(step.pluginId, PII_REDACTIONS_MAX_FILTER_ID_LENGTH);
  const filterName =
    truncateUtf16Safely(step.pluginName, PII_REDACTIONS_MAX_FILTER_NAME_LENGTH) ||
    truncateUtf16Safely(filterId, PII_REDACTIONS_MAX_FILTER_NAME_LENGTH);

  const newSpans: PiiRedactionInputSpan[] = step.triggered
    ? hunks
        .filter((hunk) => hunk.afterStart < hunk.afterEnd)
        .map((hunk) => ({
          start: hunk.afterStart,
          end: hunk.afterEnd,
          filterId,
          filterName,
        }))
    : [];

  const survivingPrior: PiiRedactionInputSpan[] = [];
  for (const span of priorSpans) {
    const mappedStart = mapStartOffset(span.start, hunks);
    const mappedEnd = mapEndOffset(span.end, hunks);
    if (mappedStart >= mappedEnd) continue;

    if (!step.triggered) {
      survivingPrior.push({ ...span, start: mappedStart, end: mappedEnd });
      continue;
    }

    const overlapsAnyHunk = hunks.some((hunk) => hunkOverlapsSpan(hunk, span.start, span.end));
    if (!overlapsAnyHunk) {
      survivingPrior.push({ ...span, start: mappedStart, end: mappedEnd });
      continue;
    }

    // If a later triggered plugin edited strictly inside an existing span
    // (including a pure interior deletion), promote the whole span to the
    // rewriting plugin instead of fragmenting or attributing to the stale filter.
    const strictlyInterior = hunks.some(
      (hunk) => hunkOverlapsSpan(hunk, span.start, span.end)
        && mappedStart <= hunk.afterStart
        && hunk.afterEnd <= mappedEnd
        && (hunk.afterStart > mappedStart || hunk.afterEnd < mappedEnd),
    );
    if (strictlyInterior) {
      newSpans.push({
        start: mappedStart,
        end: mappedEnd,
        filterId,
        filterName,
      });
      continue;
    }

    let segments: Array<{ start: number; end: number }> = [{ start: mappedStart, end: mappedEnd }];
    for (const added of newSpans) {
      const nextSegments: Array<{ start: number; end: number }> = [];
      for (const seg of segments) {
        if (added.end <= seg.start || added.start >= seg.end) {
          nextSegments.push(seg);
        } else {
          if (seg.start < added.start) nextSegments.push({ start: seg.start, end: added.start });
          if (added.end < seg.end) nextSegments.push({ start: added.end, end: seg.end });
        }
      }
      segments = nextSegments;
    }
    for (const seg of segments) {
      if (seg.start < seg.end) {
        survivingPrior.push({ ...span, start: seg.start, end: seg.end });
      }
    }
  }

  // Resolve any overlaps among newSpans first (e.g. strictlyInterior expansion)
  // so newer triggered plugin always wins over priorSpans.
  const normalizedNew = normalizeSpans(newSpans, afterLength);
  const clippedPrior: PiiRedactionInputSpan[] = [];
  for (const prior of survivingPrior) {
    let pieces: Array<{ start: number; end: number }> = [{ start: prior.start, end: prior.end }];
    for (const added of normalizedNew) {
      const nextPieces: Array<{ start: number; end: number }> = [];
      for (const piece of pieces) {
        if (added.end <= piece.start || added.start >= piece.end) {
          nextPieces.push(piece);
        } else {
          if (piece.start < added.start) nextPieces.push({ start: piece.start, end: added.start });
          if (added.end < piece.end) nextPieces.push({ start: added.end, end: piece.end });
        }
      }
      pieces = nextPieces;
    }
    for (const piece of pieces) {
      if (piece.start < piece.end) {
        clippedPrior.push({ ...prior, start: piece.start, end: piece.end });
      }
    }
  }

  return normalizeSpans([...clippedPrior, ...normalizedNew], afterLength);
}

export function computePiiSpans(
  initialText: string,
  steps: readonly PiiPluginDiffStep[],
): PiiRedactionInputSpan[] {
  if (steps.length === 0) return [];
  let currentText = initialText;
  let spans: PiiRedactionInputSpan[] = [];
  for (const step of steps) {
    if (step.after === currentText) continue;
    const hunks = diffEditHunks(currentText, step.after);
    spans = composeStepSpans(spans, hunks, step.after.length, step);
    currentText = step.after;
  }
  if (currentText === initialText) return [];
  return spans.slice(0, PII_REDACTIONS_MAX_SPANS);
}

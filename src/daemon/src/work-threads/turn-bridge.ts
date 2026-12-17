import type { ExecutionOutcome } from "@alook/agent-driver";
import {
  WORK_STREAM_PATCH_MAX_BYTES, WORK_TURN_EMBED_MAX_BYTES, WORK_TURN_MAX_BLOCKS, clampWorkTurnBlock, clampWorkTurnEmbed, couldBeSilentWorkReplyPrefix, isSilentWorkReplyText, sanitizeWorkTurnSilentSentinel, truncateUtf8, truncateWorkToolTarget,
  type WorkSessionUsage, type WorkToolCallBlock, type WorkToolStatus, type WorkTurnBlock, type WorkTurnTerminalStatus, type WorkUplinkFrame,
} from "@alook/shared/community-cli-contract";
import { classifyToolCategory, extractToolTarget } from "./tool-normalizer.js";

type WorkStreamFrame = Extract<WorkUplinkFrame, { type: "work:stream" }>;
type WorkTurnDoneFrame = Extract<WorkUplinkFrame, { type: "work:turn_done" }>;
type DeltaOp = "text_delta" | "reasoning_delta";

const DELTA_FLUSH_BYTES = WORK_STREAM_PATCH_MAX_BYTES - 512;

export interface TurnStreamBridgeOpts {
  channelId: string;
  turnId: string;
  runtime: string;
  cwd?: string;
  emitStream: (frame: WorkStreamFrame) => void;
  flushIntervalMs?: number;
  now?: () => number;
}

function splitJsonChunks(op: DeltaOp, blockIndex: number, text: string): string[] {
  if (Buffer.byteLength(JSON.stringify({ op, blockIndex, text }), "utf8") <= WORK_STREAM_PATCH_MAX_BYTES) return [text];
  const chunks: string[] = [];
  for (let rest = text; rest.length > 0; ) {
    let lo = 1;
    let hi = rest.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (Buffer.byteLength(JSON.stringify({ op, blockIndex, text: rest.slice(0, mid) }), "utf8") <= WORK_STREAM_PATCH_MAX_BYTES) lo = mid;
      else hi = mid - 1;
    }
    let end = lo;
    if (end < rest.length && end > 1) {
      const code = rest.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return chunks;
}

function fitToolPatch(blockIndex: number, block: WorkToolCallBlock): WorkToolCallBlock {
  let cur = block;
  if (Buffer.byteLength(JSON.stringify({ op: "tool_upsert", blockIndex, block: cur }), "utf8") <= WORK_STREAM_PATCH_MAX_BYTES) return cur;
  for (const maxBytes of [2048, 1024, 512, 128, 0]) {
    cur = {
      ...cur,
      ...(cur.outputPreview ? { outputPreview: maxBytes > 0 ? truncateUtf8(cur.outputPreview, maxBytes) : undefined } : {}),
      ...(cur.diff ? { diff: maxBytes > 0 && cur.diff.preview ? { ...cur.diff, preview: truncateUtf8(cur.diff.preview, Math.min(maxBytes, 1024)) } : { added: cur.diff.added, removed: cur.diff.removed } } : {}),
    };
    if (Buffer.byteLength(JSON.stringify({ op: "tool_upsert", blockIndex, block: cur }), "utf8") <= WORK_STREAM_PATCH_MAX_BYTES) return cur;
  }
  return { kind: "tool_call", callId: cur.callId, name: cur.name, category: cur.category, status: cur.status };
}

export function clampBlocksPreservingIndices(blocks: readonly WorkTurnBlock[], maxBytes = WORK_TURN_EMBED_MAX_BYTES): WorkTurnBlock[] {
  const out: WorkTurnBlock[] = blocks.slice(0, WORK_TURN_MAX_BLOCKS).map((b) => clampWorkTurnBlock({ ...b }));
  const sizes = out.map((b) => Buffer.byteLength(JSON.stringify(b), "utf8"));
  let totalBytes = 2 + sizes.reduce((sum, n) => sum + n, 0) + Math.max(0, out.length - 1);
  if (totalBytes <= maxBytes) return out;
  const setBlock = (i: number, next: WorkTurnBlock) => {
    const nextSize = Buffer.byteLength(JSON.stringify(next), "utf8");
    totalBytes += nextSize - sizes[i]!;
    sizes[i] = nextSize;
    out[i] = next;
  };
  for (let i = 0; i < out.length && totalBytes > maxBytes; i += 1) {
    const b = out[i]!;
    if (b.kind === "tool_call" && b.outputPreview) setBlock(i, { ...b, outputPreview: undefined });
  }
  for (let i = 0; i < out.length && totalBytes > maxBytes; i += 1) {
    const b = out[i]!;
    if (b.kind === "tool_call" && b.diff?.preview) setBlock(i, { ...b, diff: { added: b.diff.added, removed: b.diff.removed } });
  }
  for (const limit of [256, 64, 0]) {
    for (let i = 0; i < out.length && totalBytes > maxBytes; i += 1) {
      const b = out[i]!;
      if (b.kind === "reasoning" && Buffer.byteLength(b.text, "utf8") > limit) {
        setBlock(i, { kind: "reasoning", text: limit > 0 ? `${truncateUtf8(b.text, limit)}…` : "" });
      }
    }
  }
  while (totalBytes > maxBytes) {
    let bestIdx = -1;
    let bestBytes = 0;
    for (let i = 0; i < out.length; i += 1) {
      const b = out[i]!;
      if (b.kind === "text") {
        const len = Buffer.byteLength(b.text, "utf8");
        if (len > bestBytes) { bestBytes = len; bestIdx = i; }
      }
    }
    if (bestIdx < 0 || bestBytes === 0) break;
    const target = out[bestIdx] as Extract<WorkTurnBlock, { kind: "text" }>;
    const nextLimit = bestBytes <= 16 ? 0 : Math.floor(bestBytes / 2);
    setBlock(bestIdx, { kind: "text", text: nextLimit > 0 ? truncateUtf8(target.text, nextLimit) : "" });
  }
  for (let i = 0; i < out.length && totalBytes > maxBytes; i += 1) {
    const b = out[i]!;
    if (b.kind === "tool_call" && (b.target || b.diff || b.durationMs !== undefined)) {
      setBlock(i, { kind: "tool_call", callId: b.callId, name: b.name, category: b.category, status: b.status });
    }
  }
  return out;
}

export class TurnStreamBridge {
  private readonly flushIntervalMs: number;
  private readonly now: () => number;
  private readonly blocks: WorkTurnBlock[] = [];
  private readonly toolIndexByCallId = new Map<string, number>();
  private readonly toolStartAt = new Map<string, number>();
  private readonly unconfirmed = { text: [] as number[], reasoning: [] as number[] };
  private readonly openIdx: { text: number | null; reasoning: number | null } = { text: null, reasoning: null };
  private pendingDelta: { op: DeltaOp; blockIndex: number; text: string } | null = null;
  private heldSilentText: { blockIndex: number; text: string } | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private syntheticCallSeq = 0;
  private streamSeq = -1;

  constructor(private readonly opts: TurnStreamBridgeOpts) {
    this.flushIntervalMs = opts.flushIntervalMs ?? 60;
    this.now = opts.now ?? (() => Date.now());
  }

  onReasoningDelta(text: string): void { if (text) { this.settleHeldSilentText(); this.openIdx.text = null; this.appendDelta("reasoning", text); } }
  onReasoningCompleted(text: string): void { this.settleHeldSilentText(); this.flushPendingDelta(); this.openIdx.text = null; this.completeTextBlock("reasoning", text); }
  onMessageDelta(text: string): void { if (text) { this.openIdx.reasoning = null; this.appendDelta("text", text); } }
  onMessageCompleted(text: string): void { this.flushPendingDelta(); this.openIdx.reasoning = null; this.completeTextBlock("text", text); }

  onToolStarted(input: { callId?: string; name: string; input: unknown }): void {
    this.settleHeldSilentText();
    this.flushPendingDelta();
    this.openIdx.text = this.openIdx.reasoning = null;
    if (this.blocks.length >= WORK_TURN_MAX_BLOCKS) return;
    let callId = (input.callId?.trim() || `call_${++this.syntheticCallSeq}`).slice(0, 128);
    if (this.toolIndexByCallId.has(callId)) callId = `${callId.slice(0, 114)}_${++this.syntheticCallSeq}`;
    const name = (input.name?.trim() || "tool").slice(0, 128);
    const category = classifyToolCategory(name);
    const rawTarget = extractToolTarget(category, input.input, this.opts.cwd);
    const target = rawTarget ? truncateWorkToolTarget(rawTarget) : undefined;
    const blockIndex = this.blocks.length;
    const block = fitToolPatch(blockIndex, clampWorkTurnBlock<WorkToolCallBlock>({
      kind: "tool_call", callId, name, category, ...(target ? { target } : {}), status: "running",
    }));
    this.blocks.push(block);
    this.toolIndexByCallId.set(callId, blockIndex);
    this.toolStartAt.set(callId, this.now());
    this.emitPatch({ op: "tool_upsert", blockIndex, block });
  }

  onToolFinished(input: { callId?: string; name: string; outcome?: ExecutionOutcome; output?: unknown }): void {
    this.settleHeldSilentText();
    this.flushPendingDelta();
    this.openIdx.text = this.openIdx.reasoning = null;
    const rawCallId = input.callId?.trim()?.slice(0, 128);
    let idx = rawCallId ? this.toolIndexByCallId.get(rawCallId) : undefined;
    if (idx === undefined && !rawCallId) {
      for (let i = this.blocks.length - 1; i >= 0; i -= 1) {
        if (this.blocks[i]!.kind === "tool_call" && (this.blocks[i] as WorkToolCallBlock).status === "running") { idx = i; break; }
      }
    }
    const status: WorkToolStatus = input.outcome === "failed" || input.outcome === "interrupted" ? "error" : "completed";
    const existing = idx !== undefined ? this.blocks[idx] : undefined;
    if (idx !== undefined && existing?.kind === "tool_call") {
      const startedAt = this.toolStartAt.get(existing.callId);
      const durationMs = startedAt !== undefined ? Math.max(0, Math.floor(this.now() - startedAt)) : undefined;
      const updated = fitToolPatch(idx, clampWorkTurnBlock<WorkToolCallBlock>({
        kind: "tool_call",
        callId: existing.callId,
        name: existing.name,
        category: existing.category,
        ...(existing.target ? { target: existing.target } : {}),
        status,
        ...(durationMs !== undefined ? { durationMs } : {}),
      }));
      this.blocks[idx] = updated;
      this.emitPatch({ op: "tool_upsert", blockIndex: idx, block: updated });
      return;
    }
    if (this.blocks.length >= WORK_TURN_MAX_BLOCKS) return;
    let callId = rawCallId || `call_${++this.syntheticCallSeq}`;
    if (this.toolIndexByCallId.has(callId)) callId = `${callId.slice(0, 114)}_${++this.syntheticCallSeq}`;
    const name = (input.name?.trim() || "tool").slice(0, 128);
    const blockIndex = this.blocks.length;
    const block = fitToolPatch(blockIndex, clampWorkTurnBlock<WorkToolCallBlock>({
      kind: "tool_call", callId, name, category: classifyToolCategory(name), status,
    }));
    this.blocks.push(block);
    this.toolIndexByCallId.set(callId, blockIndex);
    this.emitPatch({ op: "tool_upsert", blockIndex, block });
  }

  snapshot(): { streamSeq: number; blocks: WorkTurnBlock[] } {
    const cloned: WorkTurnBlock[] = this.blocks.slice(0, WORK_TURN_MAX_BLOCKS).map((b) => ({ ...b }));
    if (this.heldSilentText?.text) {
      const heldIdx = this.heldSilentText.blockIndex;
      const target = cloned[heldIdx];
      if (target && target.kind === "text" && target.text.endsWith(this.heldSilentText.text)) {
        if (heldIdx === cloned.length - 1 && target.text === this.heldSilentText.text) {
          cloned.pop();
        } else {
          target.text = target.text.slice(0, target.text.length - this.heldSilentText.text.length);
        }
      }
    }
    if (this.pendingDelta?.text) {
      const target = cloned[this.pendingDelta.blockIndex];
      if (target && (target.kind === "text" || target.kind === "reasoning") && target.text.endsWith(this.pendingDelta.text)) {
        target.text = target.text.slice(0, target.text.length - this.pendingDelta.text.length);
      }
    }
    const clamped = clampBlocksPreservingIndices(cloned, WORK_TURN_EMBED_MAX_BYTES);
    return {
      streamSeq: this.streamSeq,
      blocks: Buffer.byteLength(JSON.stringify(clamped), "utf8") <= 65_536 ? clamped : [],
    };
  }

  buildDoneFrame(meta: {
    status: WorkTurnTerminalStatus; resolvedModel?: string | null; resolvedEffort?: string | null;
    gitBranch?: string | null; externalSessionId?: string | null; usage?: WorkSessionUsage; durationMs?: number; attachmentIds?: readonly string[]; error?: string;
  }): WorkTurnDoneFrame {
    this.settleHeldSilentText();
    this.flushPendingDelta();
    this.dispose();
    const terminalToolStatus: WorkToolStatus = meta.status === "completed" ? "completed" : "error";
    const settledBlocks: WorkTurnBlock[] = this.blocks
      .slice(0, WORK_TURN_MAX_BLOCKS)
      .filter((block) => !(block.kind === "text" && block.text.length === 0))
      .map((block) => {
        if (block.kind !== "tool_call" || block.status !== "running") return block;
        const startedAt = this.toolStartAt.get(block.callId);
        const durationMs = startedAt !== undefined ? Math.max(0, Math.floor(this.now() - startedAt)) : block.durationMs;
        return { ...block, status: terminalToolStatus, ...(durationMs !== undefined ? { durationMs } : {}) };
      });
    const sanitized = sanitizeWorkTurnSilentSentinel(settledBlocks, "");
    const resolvedModel = meta.resolvedModel?.trim().slice(0, 128) || null;
    const resolvedEffort = meta.resolvedEffort?.trim().slice(0, 32) || null;
    const rawSid = meta.externalSessionId?.trim();
    const externalSessionId = rawSid && rawSid.length <= 256 ? rawSid : undefined;
    const durationMs =
      meta.durationMs !== undefined && Number.isFinite(meta.durationMs)
        ? Math.min(86_400_000, Math.max(0, Math.round(meta.durationMs)))
        : undefined;
    const attachmentIds = meta.attachmentIds
      ? [...new Set(meta.attachmentIds.map((id) => id.trim()).filter(Boolean))].slice(0, 10)
      : [];
    const clamped = clampWorkTurnEmbed({
      kind: "work_turn", turnId: this.opts.turnId, runtime: this.opts.runtime,
      model: resolvedModel, effort: resolvedEffort,
      status: meta.status, error: meta.error ?? null,
      ...(meta.usage ? { usage: meta.usage } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      blocks: sanitized.blocks,
    });
    let trailingStart = clamped.blocks.length;
    while (trailingStart > 0 && clamped.blocks[trailingStart - 1]?.kind === "text") trailingStart -= 1;
    const finalText = clamped.blocks
      .slice(trailingStart)
      .map((b) => (b as Extract<WorkTurnBlock, { kind: "text" }>).text)
      .join("\n\n");
    return {
      type: "work:turn_done", channelId: this.opts.channelId, turnId: this.opts.turnId,
      status: clamped.status, blocks: clamped.blocks, finalText,
      ...(resolvedModel ? { resolvedModel } : {}),
      ...(resolvedEffort ? { resolvedEffort } : {}),
      ...(meta.gitBranch !== undefined ? { gitBranch: meta.gitBranch } : {}),
      ...(externalSessionId ? { externalSessionId } : {}),
      ...(meta.usage ? { usage: meta.usage } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      ...(clamped.error ? { error: clamped.error } : {}),
    };
  }

  dispose(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
  }

  private appendDelta(kind: "text" | "reasoning", text: string): void {
    let idx = this.openIdx[kind];
    const isFirstChunk = idx === null;
    if (idx === null) {
      if (this.blocks.length >= WORK_TURN_MAX_BLOCKS) return;
      idx = this.blocks.length;
      this.blocks.push({ kind, text: "" });
      this.openIdx[kind] = idx;
      this.unconfirmed[kind].push(idx);
    }
    const block = this.blocks[idx]!;
    if (block.kind === kind) block.text += text;
    if (kind === "text") {
      if (isFirstChunk && couldBeSilentWorkReplyPrefix(text)) {
        this.heldSilentText = { blockIndex: idx, text };
        return;
      }
      if (this.heldSilentText && this.heldSilentText.blockIndex === idx) {
        this.heldSilentText.text += text;
        if (couldBeSilentWorkReplyPrefix(this.heldSilentText.text)) return;
        const release = this.heldSilentText.text;
        this.heldSilentText = null;
        this.flushPendingDelta();
        this.emitChunkedDelta("text_delta", idx, release);
        return;
      }
    }
    const op: DeltaOp = kind === "text" ? "text_delta" : "reasoning_delta";
    if (isFirstChunk || this.flushIntervalMs <= 0) { this.flushPendingDelta(); this.emitChunkedDelta(op, idx, text); return; }
    if (this.pendingDelta && (this.pendingDelta.op !== op || this.pendingDelta.blockIndex !== idx)) this.flushPendingDelta();
    this.pendingDelta = this.pendingDelta ? { ...this.pendingDelta, text: this.pendingDelta.text + text } : { op, blockIndex: idx, text };
    if (Buffer.byteLength(this.pendingDelta.text, "utf8") >= DELTA_FLUSH_BYTES) { this.flushPendingDelta(); return; }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flushPendingDelta(); }, this.flushIntervalMs);
      this.flushTimer.unref?.();
    }
  }

  private completeTextBlock(kind: "text" | "reasoning", text: string): void {
    const queue = this.unconfirmed[kind];
    const openIdx = this.openIdx[kind];
    const op: DeltaOp = kind === "text" ? "text_delta" : "reasoning_delta";
    if (kind === "text" && isSilentWorkReplyText(text)) {
      if (this.heldSilentText) {
        const heldIdx = this.heldSilentText.blockIndex;
        this.heldSilentText = null;
        this.dropUnemittedTailTextBlock(heldIdx);
      }
      if (openIdx !== null) {
        const openBlock = this.blocks[openIdx];
        if (openBlock?.kind === "text" && isSilentWorkReplyText(openBlock.text)) openBlock.text = "";
        const unconfirmedPos = queue.indexOf(openIdx);
        if (unconfirmedPos >= 0) queue.splice(unconfirmedPos, 1);
        this.openIdx.text = null;
      }
      return;
    }
    if (kind === "text") this.settleHeldSilentText();
    if (!text) {
      if (openIdx !== null && queue[0] === openIdx) queue.shift();
      this.openIdx[kind] = null;
      return;
    }
    if (queue.length > 0) {
      if (queue.length > 1) {
        const joined = queue.map((i) => { const b = this.blocks[i]; return b?.kind === kind ? b.text : ""; }).join("");
        const joinedMatches = joined === text || text.startsWith(joined) || joined.replace(/\s+/g, "") === text.replace(/\s+/g, "");
        if (joinedMatches) {
          const lastIdx = queue[queue.length - 1]!;
          const lastBlock = this.blocks[lastIdx];
          if (text.startsWith(joined) && text.length > joined.length && lastBlock?.kind === kind) {
            const suffix = text.slice(joined.length);
            lastBlock.text += suffix;
            this.emitChunkedDelta(op, lastIdx, suffix);
          }
          queue.length = 0;
          this.openIdx[kind] = null;
          return;
        }
      }
      const headIdx = queue[0]!;
      const existing = this.blocks[headIdx];
      const matches = openIdx === headIdx || (existing?.kind === kind && (
        !existing.text || existing.text === text || text.startsWith(existing.text)
        || existing.text.replace(/\s+/g, "") === text.replace(/\s+/g, "")
      ));
      if (matches) {
        queue.shift();
        if (existing?.kind === kind) {
          if (!existing.text) { existing.text = text; this.emitChunkedDelta(op, headIdx, text); }
          else if (text.startsWith(existing.text) && text.length > existing.text.length) {
            const suffix = text.slice(existing.text.length);
            existing.text = text;
            this.emitChunkedDelta(op, headIdx, suffix);
          }
        }
        if (openIdx === headIdx) this.openIdx[kind] = null;
        return;
      }
      queue.length = 0;
    }
    this.openIdx[kind] = null;
    if (this.blocks.length >= WORK_TURN_MAX_BLOCKS) return;
    const blockIndex = this.blocks.length;
    this.blocks.push({ kind, text });
    this.emitChunkedDelta(op, blockIndex, text);
  }

  private dropUnemittedTailTextBlock(blockIndex: number): void {
    if (blockIndex === this.blocks.length - 1 && this.blocks[blockIndex]?.kind === "text") {
      this.blocks.pop();
      const unconfirmedPos = this.unconfirmed.text.lastIndexOf(blockIndex);
      if (unconfirmedPos >= 0) this.unconfirmed.text.splice(unconfirmedPos, 1);
      if (this.openIdx.text === blockIndex) this.openIdx.text = null;
      return;
    }
    const block = this.blocks[blockIndex];
    if (block?.kind === "text") block.text = "";
  }

  private settleHeldSilentText(): void {
    const held = this.heldSilentText;
    if (!held) return;
    this.heldSilentText = null;
    if (isSilentWorkReplyText(held.text)) {
      this.dropUnemittedTailTextBlock(held.blockIndex);
      return;
    }
    if (held.text) {
      this.flushPendingDelta();
      this.emitChunkedDelta("text_delta", held.blockIndex, held.text);
    }
  }

  private flushPendingDelta(): void {
    this.dispose();
    const buffered = this.pendingDelta;
    if (!buffered?.text) return;
    this.pendingDelta = null;
    this.emitChunkedDelta(buffered.op, buffered.blockIndex, buffered.text);
  }

  private emitChunkedDelta(op: DeltaOp, blockIndex: number, text: string): void {
    for (const chunk of splitJsonChunks(op, blockIndex, text)) this.emitPatch({ op, blockIndex, text: chunk });
  }

  private emitPatch(patch: WorkStreamFrame["patch"]): void {
    this.streamSeq += 1;
    this.opts.emitStream({ type: "work:stream", channelId: this.opts.channelId, turnId: this.opts.turnId, streamSeq: this.streamSeq, patch });
  }
}

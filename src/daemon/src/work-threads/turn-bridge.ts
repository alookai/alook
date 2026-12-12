import type { ExecutionOutcome } from "@alook/agent-driver";
import {
  WORK_STREAM_PATCH_MAX_BYTES, WORK_TURN_MAX_BLOCKS, clampWorkTurnBlock, clampWorkTurnEmbed, truncateUtf8,
  type WorkToolCallBlock, type WorkToolStatus, type WorkTurnBlock, type WorkTurnTerminalStatus, type WorkUplinkFrame,
} from "@alook/shared/community-cli-contract";
import { classifyToolCategory, extractToolDiff, extractToolTarget, formatToolOutputPreview } from "./tool-normalizer.js";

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

export class TurnStreamBridge {
  private readonly flushIntervalMs: number;
  private readonly now: () => number;
  private readonly blocks: WorkTurnBlock[] = [];
  private readonly toolIndexByCallId = new Map<string, number>();
  private readonly toolStartAt = new Map<string, number>();
  private readonly unconfirmed = { text: [] as number[], reasoning: [] as number[] };
  private readonly openIdx: { text: number | null; reasoning: number | null } = { text: null, reasoning: null };
  private pendingDelta: { op: DeltaOp; blockIndex: number; text: string } | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private syntheticCallSeq = 0;
  private streamSeq = 0;

  constructor(private readonly opts: TurnStreamBridgeOpts) {
    this.flushIntervalMs = opts.flushIntervalMs ?? 60;
    this.now = opts.now ?? (() => Date.now());
  }

  onReasoningDelta(text: string): void { if (text) { this.openIdx.text = null; this.appendDelta("reasoning", text); } }
  onReasoningCompleted(text: string): void { this.flushPendingDelta(); this.openIdx.text = null; this.completeTextBlock("reasoning", text); }
  onMessageDelta(text: string): void { if (text) { this.openIdx.reasoning = null; this.appendDelta("text", text); } }
  onMessageCompleted(text: string): void { this.flushPendingDelta(); this.openIdx.reasoning = null; this.completeTextBlock("text", text); }

  onToolStarted(input: { callId?: string; name: string; input: unknown }): void {
    this.flushPendingDelta();
    this.openIdx.text = this.openIdx.reasoning = null;
    if (this.blocks.length >= WORK_TURN_MAX_BLOCKS) return;
    let callId = (input.callId?.trim() || `call_${++this.syntheticCallSeq}`).slice(0, 128);
    if (this.toolIndexByCallId.has(callId)) callId = `${callId.slice(0, 114)}_${++this.syntheticCallSeq}`;
    const name = (input.name?.trim() || "tool").slice(0, 128);
    const category = classifyToolCategory(name);
    const target = extractToolTarget(category, input.input, this.opts.cwd);
    const diff = extractToolDiff(category, input.input);
    const blockIndex = this.blocks.length;
    const block = fitToolPatch(blockIndex, clampWorkTurnBlock<WorkToolCallBlock>({
      kind: "tool_call", callId, name, category, ...(target ? { target } : {}), ...(diff ? { diff } : {}), status: "running",
    }));
    this.blocks.push(block);
    this.toolIndexByCallId.set(callId, blockIndex);
    this.toolStartAt.set(callId, this.now());
    this.emitPatch({ op: "tool_upsert", blockIndex, block });
  }

  onToolFinished(input: { callId?: string; name: string; outcome?: ExecutionOutcome; output?: unknown }): void {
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
    const outputPreview = formatToolOutputPreview(input.output);
    const existing = idx !== undefined ? this.blocks[idx] : undefined;
    if (idx !== undefined && existing?.kind === "tool_call") {
      const startedAt = this.toolStartAt.get(existing.callId);
      const durationMs = startedAt !== undefined ? Math.max(0, Math.floor(this.now() - startedAt)) : undefined;
      const updated = fitToolPatch(idx, clampWorkTurnBlock<WorkToolCallBlock>({
        ...existing, status, ...(outputPreview !== undefined ? { outputPreview } : {}), ...(durationMs !== undefined ? { durationMs } : {}),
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
      kind: "tool_call", callId, name, category: classifyToolCategory(name),
      ...(outputPreview !== undefined ? { outputPreview } : {}), status,
    }));
    this.blocks.push(block);
    this.toolIndexByCallId.set(callId, blockIndex);
    this.emitPatch({ op: "tool_upsert", blockIndex, block });
  }

  buildDoneFrame(meta: {
    status: WorkTurnTerminalStatus; resolvedModel?: string | null; resolvedEffort?: string | null;
    gitBranch?: string | null; externalSessionId?: string | null; error?: string;
  }): WorkTurnDoneFrame {
    this.flushPendingDelta();
    this.dispose();
    const terminalToolStatus: WorkToolStatus = meta.status === "completed" ? "completed" : "error";
    const settledBlocks: WorkTurnBlock[] = this.blocks.slice(0, WORK_TURN_MAX_BLOCKS).map((block) => {
      if (block.kind !== "tool_call" || block.status !== "running") return block;
      const startedAt = this.toolStartAt.get(block.callId);
      const durationMs = startedAt !== undefined ? Math.max(0, Math.floor(this.now() - startedAt)) : block.durationMs;
      return { ...block, status: terminalToolStatus, ...(durationMs !== undefined ? { durationMs } : {}) };
    });
    const resolvedModel = meta.resolvedModel?.trim().slice(0, 128) || null;
    const resolvedEffort = meta.resolvedEffort?.trim().slice(0, 32) || null;
    const rawSid = meta.externalSessionId?.trim();
    const externalSessionId = rawSid && rawSid.length <= 256 ? rawSid : undefined;
    const clamped = clampWorkTurnEmbed({
      kind: "work_turn", turnId: this.opts.turnId, runtime: this.opts.runtime,
      model: resolvedModel, effort: resolvedEffort,
      status: meta.status, error: meta.error ?? null, blocks: settledBlocks,
    });
    const finalText = clamped.blocks.filter((b): b is Extract<WorkTurnBlock, { kind: "text" }> => b.kind === "text").map((b) => b.text).join("\n\n");
    return {
      type: "work:turn_done", channelId: this.opts.channelId, turnId: this.opts.turnId,
      status: clamped.status, blocks: clamped.blocks, finalText,
      ...(resolvedModel ? { resolvedModel } : {}),
      ...(resolvedEffort ? { resolvedEffort } : {}),
      ...(meta.gitBranch !== undefined ? { gitBranch: meta.gitBranch } : {}),
      ...(externalSessionId ? { externalSessionId } : {}),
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

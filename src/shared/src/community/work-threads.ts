import { z } from "zod";

export const WORK_THREAD_HEADER = "X-Work-Thread-Id" as const;
export const WORK_TURN_NONCE_PREFIX = "srv:work-turn:" as const;
export const WORK_COMMAND_MAX_BYTES = 262_144;
export const WORK_STREAM_PATCH_MAX_BYTES = 16_384;
export const WORK_TOOL_DIFF_PREVIEW_MAX_BYTES = 2_048;
export const WORK_TOOL_OUTPUT_PREVIEW_MAX_BYTES = 4_096;
export const WORK_TOOL_TARGET_MAX_BYTES = 512;
export const WORK_TURN_EMBED_MAX_BYTES = 44_000;
export const WORK_TURN_PROMPT_MAX_LENGTH = 16_000;
export const WORK_TURN_FINAL_TEXT_MAX_LENGTH = 60_000;
export const WORK_PROJECT_NAME_MAX_LENGTH = 80;
export const WORK_THREAD_TITLE_MAX_LENGTH = 120;
export const WORK_CWD_MAX_LENGTH = 1_024;
export const WORK_BRANCH_MAX_LENGTH = 256;
export const WORK_ERROR_MAX_LENGTH = 2_000;
export const WORK_TURN_MAX_BLOCKS = 200;

export const WorkThreadStatusSchema = z.enum(["idle", "running", "failed"]);
export type WorkThreadStatus = z.infer<typeof WorkThreadStatusSchema>;

export const WorkTurnTerminalStatusSchema = z.enum(["completed", "interrupted", "failed"]);
export type WorkTurnTerminalStatus = z.infer<typeof WorkTurnTerminalStatusSchema>;

export const WorkToolCategorySchema = z.enum(["edit", "command", "read", "search", "other"]);
export type WorkToolCategory = z.infer<typeof WorkToolCategorySchema>;

export const WorkToolStatusSchema = z.enum(["running", "completed", "error"]);
export type WorkToolStatus = z.infer<typeof WorkToolStatusSchema>;

export const WorkToolDiffSchema = z.object({
  added: z.number().int().nonnegative().optional(),
  removed: z.number().int().nonnegative().optional(),
  preview: z.string().optional(),
});
export type WorkToolDiff = z.infer<typeof WorkToolDiffSchema>;

export const WorkReasoningBlockSchema = z.object({
  kind: z.literal("reasoning"),
  text: z.string(),
});
export type WorkReasoningBlock = z.infer<typeof WorkReasoningBlockSchema>;

export const WorkTextBlockSchema = z.object({
  kind: z.literal("text"),
  text: z.string(),
});
export type WorkTextBlock = z.infer<typeof WorkTextBlockSchema>;

export const WorkToolCallBlockSchema = z.object({
  kind: z.literal("tool_call"),
  callId: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  category: WorkToolCategorySchema,
  target: z.string().optional(),
  diff: WorkToolDiffSchema.optional(),
  outputPreview: z.string().optional(),
  status: WorkToolStatusSchema,
  durationMs: z.number().int().nonnegative().optional(),
});
export type WorkToolCallBlock = z.infer<typeof WorkToolCallBlockSchema>;

export const WorkTurnBlockSchema = z.discriminatedUnion("kind", [
  WorkReasoningBlockSchema,
  WorkTextBlockSchema,
  WorkToolCallBlockSchema,
]);
export type WorkTurnBlock = z.infer<typeof WorkTurnBlockSchema>;

export const WorkTurnEmbedSchema = z.object({
  kind: z.literal("work_turn"),
  turnId: z.string().min(1),
  runtime: z.string().min(1),
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  status: WorkTurnTerminalStatusSchema,
  error: z.string().nullable().optional(),
  blocks: z.array(WorkTurnBlockSchema),
});
export type WorkTurnEmbed = z.infer<typeof WorkTurnEmbedSchema>;

export const WorkStreamPatchSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("text_delta"),
    blockIndex: z.number().int().nonnegative().max(WORK_TURN_MAX_BLOCKS),
    text: z.string(),
  }),
  z.object({
    op: z.literal("reasoning_delta"),
    blockIndex: z.number().int().nonnegative().max(WORK_TURN_MAX_BLOCKS),
    text: z.string(),
  }),
  z.object({
    op: z.literal("tool_upsert"),
    blockIndex: z.number().int().nonnegative().max(WORK_TURN_MAX_BLOCKS),
    block: WorkToolCallBlockSchema,
  }),
]);
export type WorkStreamPatch = z.infer<typeof WorkStreamPatchSchema>;

export const WorkAttachmentRefSchema = z.object({
  id: z.string().min(1),
  filename: z.string().min(1),
  contentType: z.string().min(1),
  size: z.number().int().nonnegative(),
});
export type WorkAttachmentRef = z.infer<typeof WorkAttachmentRefSchema>;

export const WorkProjectSummarySchema = z.object({
  id: z.string().min(1),
  machineId: z.string().nullable(),
  name: z.string(),
  cwd: z.string(),
  gitBranch: z.string().nullable(),
  defaultRuntime: z.string().nullable(),
  defaultModel: z.string().nullable(),
  defaultEffort: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkProjectSummary = z.infer<typeof WorkProjectSummarySchema>;

export const WorkThreadSummarySchema = z.object({
  channelId: z.string().min(1),
  title: z.string(),
  projectId: z.string().nullable(),
  machineId: z.string().nullable(),
  cwd: z.string().nullable(),
  gitBranch: z.string().nullable(),
  runtime: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  status: WorkThreadStatusSchema,
  activeTurnId: z.string().nullable(),
  lastError: z.string().nullable(),
  lastMessageAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkThreadSummary = z.infer<typeof WorkThreadSummarySchema>;

export const WorkLiveTurnSnapshotSchema = z.object({
  channelId: z.string().min(1),
  turnId: z.string().min(1),
  runtime: z.string().min(1),
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  streamSeq: z.number().int().min(-1),
  blocks: z.array(WorkTurnBlockSchema),
  startedAt: z.string(),
});
export type WorkLiveTurnSnapshot = z.infer<typeof WorkLiveTurnSnapshotSchema>;

// Cloud -> Daemon commands (carried on existing Machine WS)
export const WorkSendCommandSchema = z.object({
  type: z.literal("work:send"),
  channelId: z.string().min(1),
  turnId: z.string().min(1),
  cwd: z.string().nullable(),
  runtime: z.string().min(1),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  externalSessionId: z.string().nullable(),
  prompt: z.string(),
  attachments: z.array(WorkAttachmentRefSchema).optional(),
  systemPromptAppend: z.string().optional(),
});

export const WorkStopCommandSchema = z.object({
  type: z.literal("work:stop"),
  channelId: z.string().min(1),
  turnId: z.string().min(1),
});

export const WorkCheckCwdCommandSchema = z.object({
  type: z.literal("work:check_cwd"),
  requestId: z.string().min(1),
  cwd: z.string().min(1).max(WORK_CWD_MAX_LENGTH),
});

export const WorkSessionCloseCommandSchema = z.object({
  type: z.literal("work:session_close"),
  channelId: z.string().min(1),
});

export const WorkHostCommandSchema = z.discriminatedUnion("type", [
  WorkSendCommandSchema,
  WorkStopCommandSchema,
  WorkCheckCwdCommandSchema,
  WorkSessionCloseCommandSchema,
]);
export type WorkHostCommand = z.infer<typeof WorkHostCommandSchema>;

// Daemon -> Cloud uplink frames (carried on existing Machine WS)
export const WorkSessionFrameSchema = z.object({
  type: z.literal("work:session"),
  channelId: z.string().min(1).max(128),
  turnId: z.string().min(1).max(128),
  externalSessionId: z.string().min(1).max(256).optional(),
  resolvedModel: z.string().min(1).max(128).optional(),
  resolvedEffort: z.string().min(1).max(32).optional(),
  gitBranch: z.string().max(WORK_BRANCH_MAX_LENGTH).nullable().optional(),
});

export const WorkStreamFrameSchema = z.object({
  type: z.literal("work:stream"),
  channelId: z.string().min(1).max(128),
  turnId: z.string().min(1).max(128),
  streamSeq: z.number().int().nonnegative(),
  patch: WorkStreamPatchSchema,
});

export const WorkTurnDoneFrameSchema = z.object({
  type: z.literal("work:turn_done"),
  channelId: z.string().min(1).max(128),
  turnId: z.string().min(1).max(128),
  status: WorkTurnTerminalStatusSchema,
  blocks: z.array(WorkTurnBlockSchema).max(WORK_TURN_MAX_BLOCKS),
  finalText: z.string().max(WORK_TURN_FINAL_TEXT_MAX_LENGTH),
  resolvedModel: z.string().min(1).max(128).optional(),
  resolvedEffort: z.string().min(1).max(32).optional(),
  gitBranch: z.string().max(WORK_BRANCH_MAX_LENGTH).nullable().optional(),
  externalSessionId: z.string().min(1).max(256).optional(),
  error: z.string().max(WORK_ERROR_MAX_LENGTH).optional(),
});

export const WorkCheckCwdResultFrameSchema = z.object({
  type: z.literal("work:check_cwd_result"),
  requestId: z.string().min(1).max(128),
  ok: z.boolean(),
  exists: z.boolean(),
  isGitRepo: z.boolean(),
  gitBranch: z.string().max(WORK_BRANCH_MAX_LENGTH).nullable().optional(),
  error: z.string().max(WORK_ERROR_MAX_LENGTH).optional(),
});

export const WorkUplinkFrameSchema = z.discriminatedUnion("type", [
  WorkSessionFrameSchema,
  WorkStreamFrameSchema,
  WorkTurnDoneFrameSchema,
  WorkCheckCwdResultFrameSchema,
]);
export type WorkUplinkFrame = z.infer<typeof WorkUplinkFrameSchema>;

// HTTP request schemas for /api/work/*
export const CreateWorkProjectSchema = z.object({
  machineId: z.string().min(1),
  name: z.string().trim().min(1).max(WORK_PROJECT_NAME_MAX_LENGTH),
  cwd: z.string().trim().min(1).max(WORK_CWD_MAX_LENGTH),
  gitBranch: z.string().trim().max(WORK_BRANCH_MAX_LENGTH).nullable().optional(),
  defaultRuntime: z.string().trim().min(1).max(64).nullable().optional(),
  defaultModel: z.string().trim().min(1).max(128).nullable().optional(),
  defaultEffort: z.string().trim().min(1).max(32).nullable().optional(),
});

export const UpdateWorkProjectSchema = z.object({
  name: z.string().trim().min(1).max(WORK_PROJECT_NAME_MAX_LENGTH).optional(),
  gitBranch: z.string().trim().max(WORK_BRANCH_MAX_LENGTH).nullable().optional(),
  defaultRuntime: z.string().trim().min(1).max(64).nullable().optional(),
  defaultModel: z.string().trim().min(1).max(128).nullable().optional(),
  defaultEffort: z.string().trim().min(1).max(32).nullable().optional(),
});

export const CheckWorkCwdSchema = z.object({
  machineId: z.string().min(1),
  cwd: z.string().trim().min(1).max(WORK_CWD_MAX_LENGTH),
});

export const CreateWorkThreadSchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  machineId: z.string().min(1).nullable().optional(),
  cwd: z.string().trim().min(1).max(WORK_CWD_MAX_LENGTH).nullable().optional(),
  title: z.string().trim().max(WORK_THREAD_TITLE_MAX_LENGTH).optional(),
  runtime: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(128).nullable().optional(),
  effort: z.string().trim().min(1).max(32).nullable().optional(),
});

export const UpdateWorkThreadSchema = z.object({
  title: z.string().trim().min(1).max(WORK_THREAD_TITLE_MAX_LENGTH).optional(),
  runtime: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(128).nullable().optional(),
  effort: z.string().trim().min(1).max(32).nullable().optional(),
});

export const SendWorkTurnSchema = z.object({
  content: z.string().max(WORK_TURN_PROMPT_MAX_LENGTH).default(""),
  attachments: z.array(z.string().min(1)).max(10).optional(),
  replyToId: z.string().min(1).optional(),
  clientNonce: z
    .string()
    .min(1)
    .max(128)
    .refine((value) => !value.startsWith("srv:"), "Invalid clientNonce")
    .optional(),
  runtime: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(128).nullable().optional(),
  effort: z.string().trim().min(1).max(32).nullable().optional(),
});

let cachedEncoder: InstanceType<typeof TextEncoder> | null = null;
let cachedDecoder: InstanceType<typeof TextDecoder> | null = null;

function encodeUtf8(value: string): Uint8Array {
  return (cachedEncoder ??= new TextEncoder()).encode(value);
}

function decodeUtf8(bytes: Uint8Array): string {
  return (cachedDecoder ??= new TextDecoder()).decode(bytes);
}

export function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const encoded = encodeUtf8(value);
  if (encoded.byteLength <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  return decodeUtf8(encoded.subarray(0, end));
}

export function clampWorkTurnBlock<T extends WorkTurnBlock>(block: T): T {
  if (block.kind !== "tool_call") return block;
  const target = block.target !== undefined
    ? truncateUtf8(block.target, WORK_TOOL_TARGET_MAX_BYTES)
    : undefined;
  const outputPreview = block.outputPreview !== undefined
    ? truncateUtf8(block.outputPreview, WORK_TOOL_OUTPUT_PREVIEW_MAX_BYTES)
    : undefined;
  const diff = block.diff
    ? {
        ...(block.diff.added !== undefined ? { added: block.diff.added } : {}),
        ...(block.diff.removed !== undefined ? { removed: block.diff.removed } : {}),
        ...(block.diff.preview !== undefined
          ? { preview: truncateUtf8(block.diff.preview, WORK_TOOL_DIFF_PREVIEW_MAX_BYTES) }
          : {}),
      }
    : undefined;
  return {
    ...block,
    ...(target !== undefined ? { target } : {}),
    ...(diff !== undefined ? { diff } : {}),
    ...(outputPreview !== undefined ? { outputPreview } : {}),
  } as T;
}

export function clampWorkTurnEmbed(embed: WorkTurnEmbed, maxBytes = WORK_TURN_EMBED_MAX_BYTES): WorkTurnEmbed {
  const blocks: WorkTurnBlock[] = embed.blocks.slice(0, WORK_TURN_MAX_BLOCKS).map(clampWorkTurnBlock);
  const out: WorkTurnEmbed = {
    ...embed,
    error: embed.error ? truncateUtf8(embed.error, WORK_ERROR_MAX_LENGTH) : embed.error,
    blocks,
  };
  const byteSize = () => encodeUtf8(JSON.stringify(out)).byteLength;
  if (byteSize() <= maxBytes) return out;

  // Shed largest optional payloads first: tool outputPreview -> diff.preview -> oldest reasoning -> text tail.
  for (let i = 0; i < out.blocks.length && byteSize() > maxBytes; i += 1) {
    const b = out.blocks[i]!;
    if (b.kind === "tool_call" && b.outputPreview) {
      out.blocks[i] = { ...b, outputPreview: undefined };
    }
  }
  for (let i = 0; i < out.blocks.length && byteSize() > maxBytes; i += 1) {
    const b = out.blocks[i]!;
    if (b.kind === "tool_call" && b.diff?.preview) {
      out.blocks[i] = { ...b, diff: { added: b.diff.added, removed: b.diff.removed } };
    }
  }
  for (let i = 0; i < out.blocks.length && byteSize() > maxBytes; i += 1) {
    const b = out.blocks[i]!;
    if (b.kind === "reasoning" && b.text.length > 256) {
      out.blocks[i] = { ...b, text: `${truncateUtf8(b.text, 256)}…` };
    }
  }
  while (out.blocks.length > 1 && byteSize() > maxBytes) {
    const reasoningIdx = out.blocks.findIndex((b) => b.kind === "reasoning");
    if (reasoningIdx >= 0) {
      out.blocks.splice(reasoningIdx, 1);
      continue;
    }
    const textIdx = out.blocks.findIndex((b) => b.kind === "text" && b.text.length > 512);
    if (textIdx >= 0) {
      const target = out.blocks[textIdx] as WorkTextBlock;
      out.blocks[textIdx] = { kind: "text", text: `${truncateUtf8(target.text, Math.floor(encodeUtf8(target.text).byteLength / 2))}…` };
      continue;
    }
    out.blocks.shift();
  }
  while (out.blocks.length > 0 && byteSize() > maxBytes) {
    const last = out.blocks[0]!;
    if (out.blocks.length === 1) {
      if (last.kind === "text" || last.kind === "reasoning") {
        const curBytes = encodeUtf8(last.text).byteLength;
        if (curBytes <= 32) {
          out.blocks = [];
          break;
        }
        out.blocks[0] = { kind: last.kind, text: truncateUtf8(last.text, Math.floor(curBytes / 2)) };
        continue;
      }
      if (last.kind === "tool_call") {
        if (last.outputPreview || last.diff?.preview || last.target) {
          out.blocks[0] = {
            kind: "tool_call",
            callId: truncateUtf8(last.callId, 64),
            name: truncateUtf8(last.name, 64),
            category: last.category,
            status: last.status,
          };
          continue;
        }
        out.blocks = [];
        break;
      }
    }
    break;
  }
  if (byteSize() > maxBytes && out.error) {
    const originalError = out.error;
    let limit = encodeUtf8(originalError).byteLength;
    while (byteSize() > maxBytes && limit > 0) {
      limit = Math.floor(limit / 2);
      out.error = limit > 0 ? truncateUtf8(originalError, limit) : null;
    }
  }
  return out;
}

export function applyWorkStreamPatch(blocks: WorkTurnBlock[], patch: WorkStreamPatch): WorkTurnBlock[] {
  const next = blocks.slice();
  const idx = Math.min(patch.blockIndex, next.length);
  if (patch.op === "text_delta" || patch.op === "reasoning_delta") {
    const kind = patch.op === "text_delta" ? "text" : "reasoning";
    const existing = next[idx];
    if (existing && existing.kind === kind) {
      next[idx] = { kind, text: existing.text + patch.text };
    } else if (existing === undefined) {
      next.push({ kind, text: patch.text });
    } else {
      next[idx] = { kind, text: patch.text };
    }
    return next;
  }
  const clamped = clampWorkTurnBlock(patch.block);
  const existingByCall = next.findIndex((b) => b.kind === "tool_call" && b.callId === clamped.callId);
  if (existingByCall >= 0) {
    next[existingByCall] = clamped;
  } else if (idx < next.length) {
    next[idx] = clamped;
  } else {
    next.push(clamped);
  }
  return next;
}

export function buildWorkThreadSystemPromptAppend(): string {
  return [
    "You are running inside an Alook Work Thread on the user's machine. Respond directly — your output streams natively to the user.",
    "Available `$ALOOK_CLI` utilities (owner-scoped to this thread):",
    "- Share local files/screenshots with the user: `$ALOOK_CLI message attachment upload --file <path>` (posts into this thread).",
    "- Download files the user attached: `$ALOOK_CLI message attachment download --id <attachmentId> --out <path>`.",
    "- Inspect or request owner-approved platform actions: `$ALOOK_CLI platform machine|bot|server|feedback`.",
  ].join("\n");
}

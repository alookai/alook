import { z } from "zod";
import {
  WorkSessionUsageSchema,
  WorkToolCallBlockSchema,
  WorkTurnBlockSchema,
  WorkTurnTerminalStatusSchema,
  type WorkTextBlock,
  type WorkTurnBlock,
  type WorkTurnEmbed,
} from "./work-turn-embed";

export * from "./work-turn-embed";

export const WORK_THREAD_HEADER = "X-Work-Thread-Id" as const;
export const WORK_LOCAL_MACHINE_HEADER = "x-alook-local-machine-id" as const;
export const WORK_TURN_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;
export const WORK_TURN_NONCE_PREFIX = "srv:work-turn:" as const;
export const WORK_COMMAND_MAX_BYTES = 262_144;
export const WORK_STREAM_PATCH_MAX_BYTES = 16_384;
export const WORK_TOOL_DIFF_PREVIEW_MAX_BYTES = 2_048;
export const WORK_TOOL_OUTPUT_PREVIEW_MAX_BYTES = 4_096;
export const WORK_TOOL_TARGET_MAX_BYTES = 512;
export const WORK_TOOL_AUDIT_TARGET_MAX_CHARS = 200;
export const WORK_TURN_EMBED_MAX_BYTES = 44_000;
export const WORK_TURN_PROMPT_MAX_LENGTH = 16_000;
export const WORK_TURN_FINAL_TEXT_MAX_LENGTH = 60_000;
export const WORK_PROJECT_NAME_MAX_LENGTH = 80;
export const WORK_THREAD_TITLE_MAX_LENGTH = 120;
export const WORK_CWD_MAX_LENGTH = 1_024;
export const WORK_BRANCH_MAX_LENGTH = 256;
export const WORK_ERROR_MAX_LENGTH = 2_000;
export const WORK_TURN_MAX_BLOCKS = 200;
export const WORK_THREAD_MAX_QUEUED_PROMPTS = 8;
export const WORK_THREAD_MAX_SUBAGENTS = 8;
export const WORK_THREAD_MAX_RETAINED_TURN_META = 64;

export const WorkRuntimeSchema = z.string().trim().min(1).max(64);
export type WorkRuntime = z.infer<typeof WorkRuntimeSchema>;

export const WorkThreadStatusSchema = z.enum(["idle", "running", "waiting_input", "failed"]);
export type WorkThreadStatus = z.infer<typeof WorkThreadStatusSchema>;

export const WorkSessionPhaseSchema = z.enum(["cold", "starting", "running", "waiting_input", "compacting", "warm"]);
export type WorkSessionPhase = z.infer<typeof WorkSessionPhaseSchema>;

export const WorkSubagentProgressSchema = z.object({
  id: z.string().min(1).max(128),
  label: z.string().min(1).max(160),
  status: z.enum(["running", "completed", "error"]),
  detail: z.string().max(240).optional(),
});
export type WorkSubagentProgress = z.infer<typeof WorkSubagentProgressSchema>;

export const WorkPendingInputOptionSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  description: z.string().max(240).optional(),
  style: z.enum(["primary", "danger", "default"]).optional(),
});
export type WorkPendingInputOption = z.infer<typeof WorkPendingInputOptionSchema>;

export const WorkPendingInputSchema = z.object({
  requestId: z.string().min(1).max(128),
  turnId: z.string().min(1).max(128),
  kind: z.enum(["approval", "question", "plan"]),
  title: z.string().min(1).max(200),
  description: z.string().max(1_000).optional(),
  toolName: z.string().max(128).optional(),
  target: z.string().max(WORK_TOOL_TARGET_MAX_BYTES).optional(),
  options: z.array(WorkPendingInputOptionSchema).max(8),
  allowFreeText: z.boolean().optional(),
  createdAt: z.string(),
});
export type WorkPendingInput = z.infer<typeof WorkPendingInputSchema>;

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

export const WorkQueuedPromptSchema = z.object({
  id: z.string().min(1).max(64),
  content: z.string().max(WORK_TURN_PROMPT_MAX_LENGTH),
  attachments: z.array(WorkAttachmentRefSchema).max(10).optional(),
  createdAt: z.string(),
});
export type WorkQueuedPrompt = z.infer<typeof WorkQueuedPromptSchema>;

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
  externalSessionId: z.string().nullable().optional(),
  status: WorkThreadStatusSchema,
  activeTurnId: z.string().nullable(),
  lastError: z.string().nullable(),
  pinnedAt: z.string().nullable().optional(),
  archivedAt: z.string().nullable().optional(),
  queuedPrompts: z.array(WorkQueuedPromptSchema).max(WORK_THREAD_MAX_QUEUED_PROMPTS).optional(),
  lastUsage: WorkSessionUsageSchema.nullable().optional(),
  totalUsage: WorkSessionUsageSchema.nullable().optional(),
  pendingInput: WorkPendingInputSchema.nullable().optional(),
  sessionPhase: WorkSessionPhaseSchema.optional(),
  subagents: z.array(WorkSubagentProgressSchema).max(WORK_THREAD_MAX_SUBAGENTS).optional(),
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
  pendingInput: WorkPendingInputSchema.nullable().optional(),
  sessionPhase: WorkSessionPhaseSchema.optional(),
  usage: WorkSessionUsageSchema.optional(),
  subagents: z.array(WorkSubagentProgressSchema).max(WORK_THREAD_MAX_SUBAGENTS).optional(),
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
  skipDaemonForward: z.boolean().optional(),
});

export const WorkStopCommandSchema = z.object({
  type: z.literal("work:stop"),
  channelId: z.string().min(1),
  turnId: z.string().min(1),
});

export const WorkDirEntrySchema = z.object({
  name: z.string().min(1).max(256),
  path: z.string().min(1).max(WORK_CWD_MAX_LENGTH),
  isGitRepo: z.boolean(),
});
export type WorkDirEntry = z.infer<typeof WorkDirEntrySchema>;

export const WorkCheckCwdCommandSchema = z.object({
  type: z.literal("work:check_cwd"),
  requestId: z.string().min(1),
  cwd: z.string().min(1).max(WORK_CWD_MAX_LENGTH),
});

export const WorkListDirsCommandSchema = z.object({
  type: z.literal("work:list_dirs"),
  requestId: z.string().min(1),
  prefix: z.string().max(WORK_CWD_MAX_LENGTH),
});

export const WorkSessionCloseCommandSchema = z.object({
  type: z.literal("work:session_close"),
  channelId: z.string().min(1),
});

export const WorkSteerCommandSchema = z.object({
  type: z.literal("work:steer"),
  channelId: z.string().min(1),
  turnId: z.string().min(1),
  steerId: z.string().min(1).max(128),
  prompt: z.string().max(WORK_TURN_PROMPT_MAX_LENGTH),
  attachments: z.array(WorkAttachmentRefSchema).max(10).optional(),
});

export const WorkRespondCommandSchema = z.object({
  type: z.literal("work:respond"),
  channelId: z.string().min(1),
  turnId: z.string().min(1),
  requestId: z.string().min(1).max(128),
  optionId: z.string().min(1).max(64).optional(),
  text: z.string().max(WORK_TURN_PROMPT_MAX_LENGTH).optional(),
  approved: z.boolean().optional(),
  skipDaemonForward: z.boolean().optional(),
});

export const WorkHostCommandSchema = z.discriminatedUnion("type", [
  WorkSendCommandSchema,
  WorkStopCommandSchema,
  WorkCheckCwdCommandSchema,
  WorkListDirsCommandSchema,
  WorkSessionCloseCommandSchema,
  WorkSteerCommandSchema,
  WorkRespondCommandSchema,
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
  sessionPhase: WorkSessionPhaseSchema.optional(),
  usage: WorkSessionUsageSchema.optional(),
  subagents: z.array(WorkSubagentProgressSchema).max(WORK_THREAD_MAX_SUBAGENTS).optional(),
});

export const WorkStreamFrameSchema = z.object({
  type: z.literal("work:stream"),
  channelId: z.string().min(1).max(128),
  turnId: z.string().min(1).max(128),
  streamSeq: z.number().int().nonnegative(),
  patch: WorkStreamPatchSchema,
});

export const WorkWaitingInputFrameSchema = z.object({
  type: z.literal("work:waiting_input"),
  channelId: z.string().min(1).max(128),
  turnId: z.string().min(1).max(128),
  pendingInput: WorkPendingInputSchema.nullable(),
});

export const WorkReconcileActiveTurnSchema = z.object({
  channelId: z.string().min(1).max(128),
  turnId: z.string().min(1).max(128),
  runtime: z.string().min(1).max(64),
  model: z.string().min(1).max(128).nullable().optional(),
  effort: z.string().min(1).max(32).nullable().optional(),
  streamSeq: z.number().int().min(-1),
  blocks: z.array(WorkTurnBlockSchema).max(WORK_TURN_MAX_BLOCKS),
  startedAt: z.string(),
  pendingInput: WorkPendingInputSchema.nullable().optional(),
  sessionPhase: WorkSessionPhaseSchema.optional(),
  usage: WorkSessionUsageSchema.optional(),
  subagents: z.array(WorkSubagentProgressSchema).max(WORK_THREAD_MAX_SUBAGENTS).optional(),
});
export type WorkReconcileActiveTurn = z.infer<typeof WorkReconcileActiveTurnSchema>;

export const WorkReconcileFrameSchema = z.object({
  type: z.literal("work:reconcile"),
  activeTurns: z.array(WorkReconcileActiveTurnSchema).max(64),
  warmChannelIds: z.array(z.string().min(1).max(128)).max(64).optional(),
});

export const WorkLocalOriginSchema = z.object({
  prompt: z.string().max(WORK_TURN_PROMPT_MAX_LENGTH),
  clientNonce: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine((value) => !value.toLowerCase().startsWith("srv:"), "Invalid clientNonce")
    .optional(),
  attachments: z.array(WorkAttachmentRefSchema).max(10).optional(),
});
export type WorkLocalOrigin = z.infer<typeof WorkLocalOriginSchema>;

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
  usage: WorkSessionUsageSchema.optional(),
  durationMs: z.number().int().min(0).max(86_400_000).optional(),
  attachmentIds: z.array(z.string().min(1)).max(10).optional(),
  error: z.string().max(WORK_ERROR_MAX_LENGTH).optional(),
  localOrigin: WorkLocalOriginSchema.optional(),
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

export const WorkListDirsResultFrameSchema = z.object({
  type: z.literal("work:list_dirs_result"),
  requestId: z.string().min(1).max(128),
  ok: z.boolean(),
  baseDir: z.string().max(WORK_CWD_MAX_LENGTH),
  entries: z.array(WorkDirEntrySchema).max(20),
  error: z.string().max(WORK_ERROR_MAX_LENGTH).optional(),
});

export const WorkUplinkFrameSchema = z.discriminatedUnion("type", [
  WorkSessionFrameSchema,
  WorkStreamFrameSchema,
  WorkWaitingInputFrameSchema,
  WorkReconcileFrameSchema,
  WorkTurnDoneFrameSchema,
  WorkCheckCwdResultFrameSchema,
  WorkListDirsResultFrameSchema,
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

export const ListWorkDirsSchema = z.object({
  machineId: z.string().min(1),
  prefix: z.string().max(WORK_CWD_MAX_LENGTH).default(""),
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
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
});

export const SendWorkTurnSchema = z
  .object({
    content: z.string().max(WORK_TURN_PROMPT_MAX_LENGTH).default(""),
    attachments: z.array(z.string().min(1)).max(10).optional(),
    replyToId: z.string().min(1).optional(),
    clientNonce: z
      .string()
      .min(1)
      .max(128)
      .refine((value) => !value.toLowerCase().startsWith("srv:"), "Invalid clientNonce")
      .optional(),
    retryMessageId: z.string().trim().min(1).max(64).optional(),
    runtime: WorkRuntimeSchema.optional(),
    model: z.string().trim().min(1).max(128).nullable().optional(),
    effort: z.string().trim().min(1).max(32).nullable().optional(),
    mode: z.enum(["send", "steer", "queue"]).optional(),
    turnId: z.string().trim().regex(WORK_TURN_ID_REGEX).optional(),
    steerId: z.string().trim().regex(WORK_TURN_ID_REGEX).optional(),
    localDispatched: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.localDispatched === true && (data.mode ?? "send") === "send" && !data.turnId) {
      ctx.addIssue({
        code: "custom",
        path: ["turnId"],
        message: "turnId is required when localDispatched is true",
      });
    }
    if (data.retryMessageId !== undefined && (data.mode ?? "send") !== "send") {
      ctx.addIssue({
        code: "custom",
        path: ["retryMessageId"],
        message: "retryMessageId is only supported when mode is send",
      });
    }
  });

export const RespondWorkInputSchema = z.object({
  requestId: z.string().min(1).max(128),
  turnId: z.string().min(1).max(128),
  optionId: z.string().min(1).max(64).optional(),
  text: z.string().max(WORK_TURN_PROMPT_MAX_LENGTH).optional(),
  approved: z.boolean().optional(),
  localDispatched: z.boolean().optional(),
});

// Local Bridge IPC schemas (shared by Daemon local-bridge-server, Desktop local_bridge, and Web desktop-local-bridge)
export const LocalBridgeWorkSendRequestSchema = z.object({
  machineId: z.string().min(1).max(128),
  channelId: z.string().min(1).max(128),
  turnId: z.string().trim().regex(WORK_TURN_ID_REGEX),
  prompt: z.string().max(WORK_TURN_PROMPT_MAX_LENGTH),
  clientNonce: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine((value) => !value.toLowerCase().startsWith("srv:"), "Invalid clientNonce")
    .optional(),
  attachments: z.array(WorkAttachmentRefSchema).max(10).optional(),
  runtime: WorkRuntimeSchema,
  cwd: z.string().max(WORK_CWD_MAX_LENGTH).nullable().optional(),
  model: z.string().trim().min(1).max(128).nullable().optional(),
  effort: z.string().trim().min(1).max(32).nullable().optional(),
  externalSessionId: z.string().min(1).max(256).nullable().optional(),
  sessionKey: z.string().min(1).max(256).nullable().optional(),
});
export type LocalBridgeWorkSendRequest = z.infer<typeof LocalBridgeWorkSendRequestSchema>;

export const LocalBridgeWorkSteerRequestSchema = z.object({
  machineId: z.string().min(1).max(128),
  channelId: z.string().min(1).max(128),
  turnId: z.string().trim().regex(WORK_TURN_ID_REGEX),
  steerId: z.string().trim().regex(WORK_TURN_ID_REGEX),
  prompt: z.string().max(WORK_TURN_PROMPT_MAX_LENGTH),
  attachments: z.array(WorkAttachmentRefSchema).max(10).optional(),
});
export type LocalBridgeWorkSteerRequest = z.infer<typeof LocalBridgeWorkSteerRequestSchema>;

export const LocalBridgeWorkRespondRequestSchema = z.object({
  machineId: z.string().min(1).max(128),
  channelId: z.string().min(1).max(128),
  turnId: z.string().trim().regex(WORK_TURN_ID_REGEX),
  requestId: z.string().min(1).max(128),
  optionId: z.string().min(1).max(64).optional(),
  text: z.string().max(WORK_TURN_PROMPT_MAX_LENGTH).optional(),
  approved: z.boolean().optional(),
});
export type LocalBridgeWorkRespondRequest = z.infer<typeof LocalBridgeWorkRespondRequestSchema>;

export const LocalBridgeWorkStopRequestSchema = z.object({
  machineId: z.string().min(1).max(128),
  channelId: z.string().min(1).max(128),
  turnId: z.string().trim().regex(WORK_TURN_ID_REGEX).optional(),
});
export type LocalBridgeWorkStopRequest = z.infer<typeof LocalBridgeWorkStopRequestSchema>;

export const LocalBridgeWorkCheckCwdRequestSchema = z.object({
  machineId: z.string().min(1).max(128),
  cwd: z.string().trim().min(1).max(WORK_CWD_MAX_LENGTH),
});
export type LocalBridgeWorkCheckCwdRequest = z.infer<typeof LocalBridgeWorkCheckCwdRequestSchema>;

export const LocalBridgeWorkAckSyncRequestSchema = z.object({
  machineId: z.string().min(1).max(128),
  channelId: z.string().min(1).max(128),
  turnId: z.string().trim().regex(WORK_TURN_ID_REGEX),
});
export type LocalBridgeWorkAckSyncRequest = z.infer<typeof LocalBridgeWorkAckSyncRequestSchema>;

export const LocalBridgeWorkCancelUnsyncedRequestSchema = z.object({
  machineId: z.string().min(1).max(128),
  channelId: z.string().min(1).max(128),
  turnId: z.string().trim().regex(WORK_TURN_ID_REGEX),
});
export type LocalBridgeWorkCancelUnsyncedRequest = z.infer<typeof LocalBridgeWorkCancelUnsyncedRequestSchema>;

export const LocalBridgeWorkFrameSchema = z.discriminatedUnion("type", [
  WorkStreamFrameSchema,
  WorkSessionFrameSchema,
  WorkWaitingInputFrameSchema,
  WorkTurnDoneFrameSchema,
]);
export type LocalBridgeWorkFrame = z.infer<typeof LocalBridgeWorkFrameSchema>;

export const LocalBridgeWorkSnapshotResponseSchema = z.object({
  ok: z.literal(true),
  channelId: z.string().min(1).max(128),
  live: WorkLiveTurnSnapshotSchema.nullable(),
  terminal: WorkTurnDoneFrameSchema.nullable().optional(),
});
export type LocalBridgeWorkSnapshotResponse = z.infer<typeof LocalBridgeWorkSnapshotResponseSchema>;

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

export function truncateWorkToolTarget(raw: string, maxChars = WORK_TOOL_AUDIT_TARGET_MAX_CHARS): string | undefined {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return undefined;
  if (firstLine.length <= maxChars) return firstLine;
  let end = Math.max(1, maxChars - 1);
  const cu = firstLine.charCodeAt(end - 1);
  if (cu >= 0xd800 && cu <= 0xdbff) end -= 1;
  return `${firstLine.slice(0, end)}…`;
}

export function stripWorkToolCallDetails<T extends WorkTurnBlock>(block: T): T {
  if (block.kind !== "tool_call") return block;
  const target = block.target !== undefined ? truncateWorkToolTarget(block.target) : undefined;
  return {
    kind: "tool_call",
    callId: block.callId,
    name: block.name,
    category: block.category,
    ...(target !== undefined ? { target } : {}),
    status: block.status,
    ...(block.durationMs !== undefined ? { durationMs: block.durationMs } : {}),
  } as T;
}

export function stripWorkStreamPatchDetails(patch: WorkStreamPatch): WorkStreamPatch {
  if (patch.op !== "tool_upsert") return patch;
  return { ...patch, block: stripWorkToolCallDetails(patch.block) };
}

export function stripWorkTurnBlocksDetails(blocks: readonly WorkTurnBlock[]): WorkTurnBlock[] {
  return blocks.map(stripWorkToolCallDetails);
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
  const jsonBytes = (value: unknown) => encodeUtf8(JSON.stringify(value)).byteLength;
  if (jsonBytes(out) <= maxBytes) return out;

  const baseBytes = jsonBytes({ ...out, blocks: [] });
  const blockBytes = out.blocks.map(jsonBytes);
  let blocksPayloadBytes = 0;
  for (let i = 0; i < blockBytes.length; i += 1) blocksPayloadBytes += blockBytes[i]!;
  // Exact JSON array byte length: baseBytes (includes `[]`) + sum(elements) + commas between elements.
  const estimatedBytes = () => baseBytes + blocksPayloadBytes + (blockBytes.length > 1 ? blockBytes.length - 1 : 0);
  const replaceBlock = (idx: number, next: WorkTurnBlock) => {
    const nextBytes = jsonBytes(next);
    blocksPayloadBytes += nextBytes - blockBytes[idx]!;
    blockBytes[idx] = nextBytes;
    out.blocks[idx] = next;
  };
  const removeBlock = (idx: number) => {
    blocksPayloadBytes -= blockBytes[idx]!;
    blockBytes.splice(idx, 1);
    out.blocks.splice(idx, 1);
  };

  // Shed largest optional payloads first: tool outputPreview -> diff.preview -> oldest reasoning -> text tail.
  for (let i = 0; i < out.blocks.length && estimatedBytes() > maxBytes; i += 1) {
    const b = out.blocks[i]!;
    if (b.kind === "tool_call" && b.outputPreview) {
      replaceBlock(i, { ...b, outputPreview: undefined });
    }
  }
  for (let i = 0; i < out.blocks.length && estimatedBytes() > maxBytes; i += 1) {
    const b = out.blocks[i]!;
    if (b.kind === "tool_call" && b.diff?.preview) {
      replaceBlock(i, { ...b, diff: { added: b.diff.added, removed: b.diff.removed } });
    }
  }
  for (let i = 0; i < out.blocks.length && estimatedBytes() > maxBytes; i += 1) {
    const b = out.blocks[i]!;
    if (b.kind === "reasoning" && b.text.length > 256) {
      replaceBlock(i, { ...b, text: `${truncateUtf8(b.text, 256)}…` });
    }
  }
  while (out.blocks.length > 1 && estimatedBytes() > maxBytes) {
    const reasoningIdx = out.blocks.findIndex((b) => b.kind === "reasoning");
    if (reasoningIdx >= 0) {
      removeBlock(reasoningIdx);
      continue;
    }
    const textIdx = out.blocks.findIndex((b) => b.kind === "text" && b.text.length > 512);
    if (textIdx >= 0) {
      const target = out.blocks[textIdx] as WorkTextBlock;
      replaceBlock(textIdx, { kind: "text", text: `${truncateUtf8(target.text, Math.floor(encodeUtf8(target.text).byteLength / 2))}…` });
      continue;
    }
    removeBlock(0);
  }
  while (out.blocks.length > 0 && estimatedBytes() > maxBytes) {
    const last = out.blocks[0]!;
    if (out.blocks.length === 1) {
      if (last.kind === "text" || last.kind === "reasoning") {
        const curBytes = encodeUtf8(last.text).byteLength;
        if (curBytes <= 32) {
          removeBlock(0);
          break;
        }
        replaceBlock(0, { kind: last.kind, text: truncateUtf8(last.text, Math.floor(curBytes / 2)) });
        continue;
      }
      if (last.kind === "tool_call") {
        if (last.outputPreview || last.diff?.preview || last.target) {
          replaceBlock(0, {
            kind: "tool_call",
            callId: truncateUtf8(last.callId, 64),
            name: truncateUtf8(last.name, 64),
            category: last.category,
            status: last.status,
          });
          continue;
        }
        removeBlock(0);
        break;
      }
    }
    break;
  }
  // Authoritative final safety check against real serialized byte length.
  let actualBytes = jsonBytes(out);
  while (actualBytes > maxBytes && out.blocks.length > 0) {
    out.blocks.pop();
    actualBytes = jsonBytes(out);
  }
  if (actualBytes > maxBytes && out.error) {
    const originalError = out.error;
    let limit = encodeUtf8(originalError).byteLength;
    while (actualBytes > maxBytes && limit > 0) {
      limit = Math.floor(limit / 2);
      out.error = limit > 0 ? truncateUtf8(originalError, limit) : null;
      actualBytes = jsonBytes(out);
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

const INLINE_HTML_PREVIEW_BULLET_PREFIX = "- Render interactive inline HTML previews:";
const INLINE_HTML_PREVIEW_BULLET_LINE_RE = /^- Render interactive inline HTML previews:.*$/m;

function normalizeInlineHtmlGuidePath(guidePath?: string | null): string {
  return guidePath?.replace(/[\r\n]+/g, " ").trim() ?? "";
}

function buildInlineHtmlPreviewBullet(inlineHtmlGuidePath?: string | null): string {
  const guidePath = normalizeInlineHtmlGuidePath(inlineHtmlGuidePath);
  if (guidePath) {
    return `${INLINE_HTML_PREVIEW_BULLET_PREFIX} before authoring, read \`${guidePath}\` for required Alook theme CSS variables, transparent/no-outer-chrome layout, and sizing rules (viewport height units \`vh\`/\`dvh\`/\`svh\`/\`lvh\` are rejected with 422); upload a self-contained UTF-8 .html file (<= 2 MiB) via \`$ALOOK_CLI message attachment upload --file <path>\` and place \`[alook-html-preview](attachment-id)\` in its own paragraph.`;
  }
  return `${INLINE_HTML_PREVIEW_BULLET_PREFIX} upload a self-contained UTF-8 .html file (<= 2 MiB) via \`$ALOOK_CLI message attachment upload --file <path>\` and place \`[alook-html-preview](attachment-id)\` in its own paragraph (use Alook \`:root\` theme CSS variables, transparent \`html\`/\`body\` with no outer card/border, and never use \`vh\`/\`dvh\`/\`svh\`/\`lvh\` which are rejected with 422).`;
}

export function buildWorkThreadSystemPromptAppend(options?: { inlineHtmlGuidePath?: string | null }): string {
  return [
    "You are running inside an Alook Work Thread on the user's machine. Respond directly — your output streams natively to the user.",
    "Available `$ALOOK_CLI` utilities (owner-scoped to this thread):",
    "- Share local files/screenshots with the user: `$ALOOK_CLI message attachment upload --file <path>` (attaches automatically to your reply).",
    buildInlineHtmlPreviewBullet(options?.inlineHtmlGuidePath),
    "- Download files the user attached: `$ALOOK_CLI message attachment download --id <attachmentId> --out <path>`.",
    "- Inspect or request owner-approved platform actions: `$ALOOK_CLI platform machine|bot|server|feedback`.",
  ].join("\n");
}

export function attachWorkThreadInlineHtmlGuidePath(
  prompt: string | null | undefined,
  guidePath: string | null | undefined,
): string {
  const trimmedPrompt = prompt?.trim() ?? "";
  const trimmedGuide = normalizeInlineHtmlGuidePath(guidePath);
  if (!trimmedPrompt) {
    return buildWorkThreadSystemPromptAppend(trimmedGuide ? { inlineHtmlGuidePath: trimmedGuide } : undefined);
  }
  if (!trimmedGuide) return trimmedPrompt;
  const bullet = buildInlineHtmlPreviewBullet(trimmedGuide);
  if (INLINE_HTML_PREVIEW_BULLET_LINE_RE.test(trimmedPrompt)) {
    return trimmedPrompt.replace(INLINE_HTML_PREVIEW_BULLET_LINE_RE, () => bullet);
  }
  return `${trimmedPrompt}\n${bullet}`;
}

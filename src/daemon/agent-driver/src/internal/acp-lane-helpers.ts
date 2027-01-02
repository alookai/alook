import type {
  AgentDriverError,
  AgentInteractiveInputRequest,
  AgentInteractiveInputResponse,
  AgentInteractiveOption,
} from "../contract.js";
import type {
  AdapterEvent,
  AdapterLaunchContext,
  SpawnedProcess,
  SpawnedProcessHandle,
} from "./adapter.js";
import type { JsonRecord } from "./acp-lane-base.js";
import { prepareCliTransport } from "./cli-transport.js";
import { resolveLaunchFieldsOrDefault } from "./config.js";
import { spawnAgentProcess } from "./kill-tree.js";
import { resolveSpawnSpec } from "./probe.js";
import { asRecord } from "./utils.js";

export type AcpCliSpawnFn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; shell: boolean },
) => SpawnedProcessHandle;

export function acpSettingsError(
  category: AgentDriverError["category"],
  code: string,
  message: string,
  retryable = false,
): AgentDriverError {
  return { category, code, message, retryable };
}

export function hasAcpCapability(value: unknown): boolean {
  return value === true || asRecord(value) !== null;
}

export function isAcpReplayUpdate(payload: JsonRecord | null, update: JsonRecord | null): boolean {
  return asRecord(payload?._meta)?.isReplay === true || asRecord(update?._meta)?.isReplay === true;
}

export function acpProbeInitializeParams(clientInfo: JsonRecord): JsonRecord {
  return {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo,
  };
}

export async function spawnAcpCliProcess(
  ctx: AdapterLaunchContext,
  binary: string,
  args: readonly string[],
  options: {
    readonly envOverrides?: NodeJS.ProcessEnv;
    readonly spawnProcess?: AcpCliSpawnFn;
  } = {},
): Promise<SpawnedProcess> {
  const { spawnEnv } = await prepareCliTransport(ctx, options.envOverrides);
  const override = resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig).command;
  const spec = resolveSpawnSpec(binary, [...args], override);
  const env = options.envOverrides ? { ...spawnEnv, ...options.envOverrides } : spawnEnv;
  return {
    process: (options.spawnProcess ?? spawnAgentProcess)(spec.command, spec.args, {
      cwd: ctx.workingDirectory,
      env,
      shell: spec.shell,
    }),
  };
}

function trimmedText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function normalizeAcpOptionKind(raw: unknown): AgentInteractiveOption["kind"] {
  if (raw === "allow_once" || raw === "allow_always" || raw === "reject_once" || raw === "reject_always") return raw;
  return "default";
}

const PERMISSION_TARGET_KEYS = [
  "command",
  "cmd",
  "CommandLine",
  "file_path",
  "path",
  "filePath",
  "target_file",
  "TargetFile",
  "AbsolutePath",
] as const;

function extractAcpPermissionTarget(toolCall: JsonRecord | null): string | undefined {
  if (!toolCall) return undefined;
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      const path = trimmedText(asRecord(loc)?.path, 512);
      if (path) return path;
    }
  }
  const rawInput = toolCall.rawInput;
  if (typeof rawInput === "string" && rawInput.trim()) return rawInput.trim().split("\n")[0]?.slice(0, 512);
  const inputRec = asRecord(rawInput);
  if (!inputRec) return undefined;
  for (const key of PERMISSION_TARGET_KEYS) {
    const val = inputRec[key];
    const direct = trimmedText(val, 512);
    if (direct) return direct;
    if (key === "command" && Array.isArray(val)) {
      const joined = val.filter((v): v is string => typeof v === "string").join(" ").trim();
      if (joined) return joined.slice(0, 512);
    }
  }
  return undefined;
}

export function buildAcpInteractivePermissionRequest(
  requestId: string,
  payload: JsonRecord | null,
  validOptions: readonly JsonRecord[],
): {
  readonly request: AgentInteractiveInputRequest;
  readonly pendingOptions: readonly {
    readonly id: string;
    readonly rawOptionId: string;
    readonly kind: AgentInteractiveOption["kind"];
  }[];
} {
  const toolCall = asRecord(payload?.toolCall);
  const toolName = trimmedText(toolCall?.title, 128) ?? trimmedText(toolCall?.kind, 128);
  const title = trimmedText(payload?.title, 200)
    ?? (toolName ? `Approve ${toolName}`.slice(0, 200) : "Permission required");
  const description = trimmedText(payload?.description, 1_000);
  const target = extractAcpPermissionTarget(toolCall);
  const seenOptionIds = new Set<string>();
  const options: AgentInteractiveOption[] = validOptions.map((option) => {
    const baseOptId = (option.optionId as string).trim().slice(0, 64);
    let optId = baseOptId;
    let suffix = 2;
    while (seenOptionIds.has(optId)) {
      const tag = `_${suffix++}`;
      optId = `${baseOptId.slice(0, 64 - tag.length)}${tag}`;
    }
    seenOptionIds.add(optId);
    const label = trimmedText(option.name, 120) ?? optId;
    const optDesc = trimmedText(option.description, 240);
    return {
      id: optId,
      label,
      ...(optDesc ? { description: optDesc } : {}),
      kind: normalizeAcpOptionKind(option.kind),
    };
  });
  return {
    request: {
      requestId,
      kind: "approval",
      title,
      ...(description ? { description } : {}),
      ...(toolName ? { toolName } : {}),
      ...(target ? { target } : {}),
      options,
    },
    pendingOptions: options.map((opt, idx) => ({
      id: opt.id,
      rawOptionId: validOptions[idx]!.optionId as string,
      kind: opt.kind,
    })),
  };
}

export function resolveAcpPermissionOutcome(
  options: readonly {
    readonly id: string;
    readonly rawOptionId: string;
    readonly kind: AgentInteractiveOption["kind"];
  }[],
  input: AgentInteractiveInputResponse,
): { outcome: "selected"; optionId: string } | { outcome: "cancelled" } {
  const preferredKinds = input.approved === true
    ? ["allow_once", "allow_always"]
    : input.approved === false
      ? ["reject_once", "reject_always"]
      : [];
  const matched = input.optionId
    ? options.find((opt) => opt.id === input.optionId)
    : preferredKinds.reduce<(typeof options)[number] | undefined>(
        (found, kind) => found ?? options.find((opt) => opt.kind === kind),
        undefined,
      );
  return matched ? { outcome: "selected", optionId: matched.rawOptionId } : { outcome: "cancelled" };
}

export function classifyAcpPromptChunkOrPlan(
  update: JsonRecord,
  source: string,
): { handled: false } | { handled: true; event?: AdapterEvent } {
  const updateType = update.sessionUpdate;
  if (updateType === "agent_message_chunk" || updateType === "agent_thought_chunk") {
    const content = asRecord(update.content);
    if (content?.type === "text" && typeof content.text === "string") {
      return {
        handled: true,
        event: {
          kind: updateType === "agent_message_chunk" ? "assistant_message_delta" : "assistant_reasoning_delta",
          text: content.text,
        },
      };
    }
    return { handled: true };
  }
  if (updateType === "user_message_chunk") return { handled: true };
  if (updateType === "plan") {
    return { handled: true, event: { kind: "internal_progress", source, itemType: "plan" } };
  }
  return { handled: false };
}

export function formatAcpRpcErrorMessage(
  error: unknown,
  label: string,
  includeDataDetail?: boolean,
): string {
  const payload = asRecord(error);
  const message = typeof payload?.message === "string" && payload.message.trim()
    ? payload.message
    : `${label} request failed`;
  if (!includeDataDetail) return message;
  const data = asRecord(payload?.data);
  const detail = typeof data?.message === "string" && data.message.trim() ? data.message : undefined;
  return detail ? `${message}: ${detail}` : message;
}

export class AcpToolCallTracker {
  private readonly open = new Map<string, string>();
  private readonly completed = new Set<string>();

  clear(): void {
    this.open.clear();
    this.completed.clear();
  }

  handleToolCall(
    update: JsonRecord,
    emit: (event: AdapterEvent) => void,
    onMalformed: () => void,
  ): void {
    if (typeof update.toolCallId !== "string" || typeof update.title !== "string") {
      onMalformed();
      return;
    }
    const id = update.toolCallId;
    if (this.completed.has(id)) return;
    if (!this.open.has(id)) {
      this.open.set(id, update.title);
      emit({ kind: "tool_call", callId: id, name: update.title, input: update.rawInput });
    }
    if (update.status === "completed" || update.status === "failed") {
      this.open.delete(id);
      this.completed.add(id);
      emit({
        kind: "tool_output",
        callId: id,
        name: update.title,
        outcome: update.status === "failed" ? "failed" : "success",
        output: update.rawOutput,
      });
    }
  }

  handleToolCallUpdate(update: JsonRecord, emit: (event: AdapterEvent) => void): void {
    if (typeof update.toolCallId !== "string" || (update.status !== "completed" && update.status !== "failed")) return;
    const name = this.open.get(update.toolCallId);
    if (!name) return;
    this.open.delete(update.toolCallId);
    this.completed.add(update.toolCallId);
    emit({
      kind: "tool_output",
      callId: update.toolCallId,
      outcome: update.status === "failed" ? "failed" : "success",
      output: update.rawOutput,
      name: typeof update.title === "string" ? update.title : name,
    });
  }

  finishOpen(emit: (event: AdapterEvent) => void): void {
    for (const [callId, name] of this.open) {
      this.completed.add(callId);
      emit({ kind: "tool_output", callId, name, outcome: "unknown" });
    }
    this.open.clear();
  }
}

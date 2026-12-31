import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TurnEndReason } from "@alook/shared";
import { formatHandle } from "@alook/shared/lib/discriminator";
import type {
  AgentEvent,
  BuiltinBackendId,
  BuiltinBackendSpecs,
  ProviderQuotaObservation,
  SessionActivityObservation,
  TokenUsageDelta,
  TokenUsageIdentity,
  TokenUsageModelDelta,
} from "@alook/agent-driver";
import type { DaemonBot } from "../daemon/daemon-types.js";
import { ALOOK_RICH_FORMAT_GUIDE_CONTENT, ALOOK_RICH_FORMAT_GUIDE_FILENAME } from "../drivers/workspace-guides.js";
import type { HostLaunchContext } from "../manager/host-context.js";
import type { DaemonAgentSession } from "../manager/index.js";
import { sanitizeExitErrorCode } from "../telemetry/native-analytics.js";
import { sanitizePathSegment } from "../util/security.js";

export type CloneSessionEvent =
  | { type: "session_started"; externalSessionId: string }
  | { type: "session_activity"; observation: SessionActivityObservation }
  | { type: "model_observed"; model: string }
  | { type: "turn_started" }
  | { type: "turn_activity"; output?: boolean }
  | { type: "turn_completed"; interrupted?: boolean }
  | { type: "steer_returned"; reason: string; commandId?: string }
  | { type: "turn_failed"; reason: string; code?: string; resetsAt?: string }
  | { type: "session_closed"; reason: string; code?: string; resetsAt?: string }
  | {
      type: "token_usage_status";
      backendId?: BuiltinBackendId;
      status: "available" | "unavailable";
    }
  | {
      type: "token_usage";
      backendId?: BuiltinBackendId;
      usage: TokenUsageDelta;
      model?: string | null;
      byModel?: readonly TokenUsageModelDelta[];
      identity?: TokenUsageIdentity;
    }
  | {
      type: "rate_limits";
      backendId?: BuiltinBackendId;
      quota: ProviderQuotaObservation;
    };

export interface CloneManagedSession {
  readonly backendId?: BuiltinBackendId;
  readonly accountId?: string | null;
  readonly sessionScope?: string;
  readonly hasCustomEndpoint?: boolean;
  readonly configuredModel?: string | null;
  readonly midTurnDelivery?: "steer" | "safe_boundary_queue" | "next_turn_queue";
  onEvent(listener: (event: CloneSessionEvent) => void): () => void;
  send(input: { text: string; steer?: boolean }): Promise<void | { delivered: boolean; commandId?: string }>;
  interrupt?(reason: string): Promise<void>;
  close(): Promise<void>;
}

export interface CloneSessionAdapterMeta {
  backendId?: BuiltinBackendId;
  accountId?: string | null;
  sessionScope?: string;
  hasCustomEndpoint?: boolean;
  configuredModel?: string | null;
}

export interface CloneActivityChangeEvent {
  agentId: string;
  cloneHandle: string;
  cloneKey: string;
  backendId?: BuiltinBackendId | null;
  model?: string | null;
}

export interface CloneTokenUsageEvent {
  agentId: string;
  cloneHandle: string;
  backendId: BuiltinBackendId;
  usage: TokenUsageDelta;
  model?: string | null;
  byModel?: readonly TokenUsageModelDelta[];
  identity?: TokenUsageIdentity;
}

export interface CloneProviderQuotaEvent {
  agentId: string;
  cloneHandle: string;
  backendId: BuiltinBackendId;
  quota: ProviderQuotaObservation;
  accountId?: string | null;
}

export interface CloneTurnEndedEvent {
  agentId: string;
  cloneHandle: string;
  backendId: BuiltinBackendId | null;
  endReason: TurnEndReason;
  errorCode?: string;
  durationMs: number;
}

const MAX_TOKEN_USAGE_IDENTITY_SOURCE_LEN = 256;

export function prefixCloneUsageIdentity(
  cloneHandle: string,
  identity: TokenUsageIdentity,
): TokenUsageIdentity {
  if (typeof identity.source !== "string" || identity.source.trim().length === 0) {
    return identity;
  }
  const prefix = `clone:${cloneHandle}:`;
  const rawSource = identity.source.startsWith(prefix)
    ? identity.source
    : `${prefix}${identity.source}`;
  const suffixLen = MAX_TOKEN_USAGE_IDENTITY_SOURCE_LEN - prefix.length;
  const source = rawSource.length <= MAX_TOKEN_USAGE_IDENTITY_SOURCE_LEN
    ? rawSource
    : suffixLen > 0
      ? `${prefix}${identity.source.slice(-suffixLen)}`
      : prefix.slice(0, MAX_TOKEN_USAGE_IDENTITY_SOURCE_LEN);
  return { ...identity, source };
}

const RESET_REQUIRED_RE = /\breset_required\b/i;
const NON_RESUME_ERROR_RE = /\b(?:authentication_required|incompatible_configuration)\b/i;

function matchesErrorPattern(errOrText: unknown, pattern: RegExp): boolean {
  if (typeof errOrText === "string") return pattern.test(errOrText);
  if (!errOrText || typeof errOrText !== "object") return false;
  const { code, reason, message } = errOrText as { code?: unknown; reason?: unknown; message?: unknown };
  return (typeof code === "string" && pattern.test(code))
    || (typeof reason === "string" && pattern.test(reason))
    || (typeof message === "string" && pattern.test(message));
}

export function isResetRequiredError(errOrText: unknown): boolean {
  return matchesErrorPattern(errOrText, RESET_REQUIRED_RE);
}

export function isNonResumeError(errOrText: unknown): boolean {
  return matchesErrorPattern(errOrText, NON_RESUME_ERROR_RE);
}

const READONLY_SNAPSHOT_NAMES = new Set(["memory.md", "experiences", ".commits.jsonl"]);
const SYMLINK_REFERENCE_NAMES = new Set([".context_timeline"]);

export function cloneAgentWorkspaceDir(workspaceRootDir: string, agentId: string): string {
  return path.join(workspaceRootDir, sanitizePathSegment(agentId, "clone workspace path"));
}

export function cloneWorkspaceDir(
  workspaceRootDir: string,
  agentId: string,
  cloneHandle: string,
): string {
  return path.join(cloneAgentWorkspaceDir(workspaceRootDir, agentId), sanitizePathSegment(cloneHandle, "clone workspace path"));
}

function listAgentWorkspaceDirNames(workspaceRootDir: string, agentId: string): string[] {
  try {
    return fs.readdirSync(cloneAgentWorkspaceDir(workspaceRootDir, agentId));
  } catch {
    return [];
  }
}

export function pruneOrphanCloneWorkspaces(
  workspaceRootDir: string,
  agentId: string,
  activeCloneHandles: readonly string[],
): void {
  const entries = listAgentWorkspaceDirNames(workspaceRootDir, agentId);
  if (entries.length === 0 && activeCloneHandles.length > 0) return;
  cleanupRemovedCloneWorkspaces(workspaceRootDir, agentId, new Set(entries), activeCloneHandles);
}

function cleanupRemovedCloneWorkspaces(
  workspaceRootDir: string,
  agentId: string,
  candidateNames: ReadonlySet<string>,
  keepCloneHandles: readonly string[],
): void {
  const agentDir = cloneAgentWorkspaceDir(workspaceRootDir, agentId);
  const keepSegments = new Set(keepCloneHandles.map((handle) => sanitizePathSegment(handle, "clone workspace path")));
  for (const name of candidateNames) {
    if (keepSegments.has(name)) continue;
    cleanupCloneWorkspace(path.join(agentDir, name));
  }
  if (keepSegments.size === 0) {
    try { fs.rmdirSync(agentDir); } catch { /* ignore */ }
  }
}

function copyReadOnlyTree(src: string, dest: string): void {
  const stat = fs.lstatSync(src);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
    for (const item of fs.readdirSync(src, { withFileTypes: true })) {
      copyReadOnlyTree(path.join(src, item.name), path.join(dest, item.name));
    }
    fs.chmodSync(dest, 0o555);
    return;
  }
  if (stat.isFile()) {
    fs.copyFileSync(src, dest);
    fs.chmodSync(dest, 0o444);
  }
}

function makeWritableRecursive(target: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    try { fs.chmodSync(target, 0o700); } catch { /* ignore */ }
    try {
      for (const name of fs.readdirSync(target)) {
        makeWritableRecursive(path.join(target, name));
      }
    } catch { /* ignore */ }
    return;
  }
  try { fs.chmodSync(target, 0o600); } catch { /* ignore */ }
}

export function prepareCloneWorkspace(
  workspaceRootDir: string,
  agentId: string,
  cloneHandle: string,
  mainWorkingDirectory: string,
): string {
  const cloneDir = cloneWorkspaceDir(workspaceRootDir, agentId, cloneHandle);
  fs.mkdirSync(cloneDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(cloneDir, 0o700); } catch { /* ignore */ }

  const hasMainDir = Boolean(mainWorkingDirectory && fs.existsSync(mainWorkingDirectory));
  for (const name of READONLY_SNAPSHOT_NAMES) {
    const dest = path.join(cloneDir, name);
    cleanupCloneWorkspace(dest);
    if (!hasMainDir) continue;
    const src = path.join(mainWorkingDirectory, name);
    if (!fs.existsSync(src)) continue;
    try {
      copyReadOnlyTree(src, dest);
    } catch {
      // Best-effort read-only snapshot.
    }
  }
  for (const name of SYMLINK_REFERENCE_NAMES) {
    const dest = path.join(cloneDir, name);
    cleanupCloneWorkspace(dest);
    if (!hasMainDir) continue;
    const src = path.resolve(mainWorkingDirectory, name);
    if (!fs.existsSync(src)) continue;
    try {
      const stat = fs.statSync(src);
      fs.symlinkSync(src, dest, stat.isDirectory() ? "dir" : "file");
    } catch {
      // Best-effort symlink.
    }
  }
  const guideDest = path.join(cloneDir, ALOOK_RICH_FORMAT_GUIDE_FILENAME);
  cleanupCloneWorkspace(guideDest);
  try {
    fs.writeFileSync(guideDest, ALOOK_RICH_FORMAT_GUIDE_CONTENT, { encoding: "utf8", mode: 0o444 });
    fs.chmodSync(guideDest, 0o444);
  } catch {
    // Best-effort read-only managed guide snapshot.
  }
  return cloneDir;
}

export function cleanupCloneWorkspace(cloneDir: string | null): void {
  if (!cloneDir) return;
  try {
    fs.lstatSync(cloneDir);
  } catch {
    return;
  }
  makeWritableRecursive(cloneDir);
  try {
    fs.rmSync(cloneDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

export function buildBotHostConfig(
  botMeta: Omit<DaemonBot, "id"> | undefined,
  overrideHandle?: string,
): HostLaunchContext["config"] {
  return {
    ...(botMeta?.name ? { agentName: botMeta.name } : {}),
    ...(botMeta?.discriminator ? { agentDiscriminator: botMeta.discriminator } : {}),
    ...(overrideHandle
      ? { agentHandle: overrideHandle }
      : botMeta?.name && botMeta?.discriminator
        ? { agentHandle: `@${formatHandle(botMeta.name, botMeta.discriminator)}` }
        : {}),
    ...(botMeta?.description ? { description: botMeta.description } : {}),
    ...(botMeta?.ownerName && botMeta?.ownerDiscriminator
      ? { ownerHandle: `@${formatHandle(botMeta.ownerName, botMeta.ownerDiscriminator)}` }
      : {}),
  };
}

function extractResetsAt(details: unknown): string | undefined {
  if (!details || typeof details !== "object") return undefined;
  const value = (details as { resetsAt?: unknown }).resetsAt;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function adaptDaemonSessionForClone(
  session: DaemonAgentSession,
  meta?: CloneSessionAdapterMeta,
): CloneManagedSession {
  const listeners = new Set<(event: CloneSessionEvent) => void>();
  let started = false;
  let startAttempted = false;
  let closed = false;
  let pumpPromise: Promise<void> | null = null;
  let observedModel: string | null = null;
  const MAX_TRACKED_STEER_IDS = 64;
  const steeredCommandIds = new Set<string>();
  const queuedSteerIds = new Set<string>();
  const trackBounded = (set: Set<string>, id: string) => {
    if (set.size >= MAX_TRACKED_STEER_IDS) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(id);
  };

  const emit = (event: CloneSessionEvent) => {
    for (const listener of [...listeners]) {
      try { listener(event); } catch { /* isolate listener errors */ }
    }
  };
  const emitErrorEvent = (
    type: "turn_failed" | "session_closed",
    err: { code?: string; message?: string; details?: unknown } | undefined,
    fallback: string,
  ) => {
    const resetsAt = extractResetsAt(err?.details);
    emit({
      type,
      reason: err?.message ?? err?.code ?? fallback,
      ...(err?.code ? { code: err.code } : {}),
      ...(resetsAt ? { resetsAt } : {}),
    });
  };

  const ensurePump = () => {
    if (pumpPromise) return;
    pumpPromise = (async () => {
      try {
        for await (const event of session.events as AsyncIterable<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>>) {
          switch (event.type) {
            case "session_started":
              if (typeof event.backendSessionId === "string" && event.backendSessionId.trim().length > 0) {
                emit({ type: "session_started", externalSessionId: event.backendSessionId });
              }
              break;
            case "session_activity":
              if (!closed) {
                emit({ type: "session_activity", observation: event.observation });
              }
              break;
            case "model_observed":
              if (
                event.observation?.model
                && event.observation.source !== "aggregate"
                && (!event.attribution || event.attribution.scope === "root")
              ) {
                observedModel = event.observation.model;
                emit({ type: "model_observed", model: observedModel });
              }
              break;
            case "token_usage_status":
              emit({
                type: "token_usage_status",
                ...(meta?.backendId ? { backendId: meta.backendId } : {}),
                status: event.status,
              });
              break;
            case "token_usage": {
              const resolvedModel =
                event.model
                ?? observedModel
                ?? session.snapshot?.()?.observedModel?.model
                ?? meta?.configuredModel
                ?? null;
              emit({
                type: "token_usage",
                ...(meta?.backendId ? { backendId: meta.backendId } : {}),
                usage: event.usage,
                ...(resolvedModel !== null
                  ? { model: resolvedModel }
                  : event.model !== undefined
                    ? { model: event.model }
                    : {}),
                ...(event.byModel && event.byModel.length > 0 ? { byModel: event.byModel } : {}),
                ...(event.identity ? { identity: event.identity } : {}),
              });
              break;
            }
            case "rate_limits":
              emit({
                type: "rate_limits",
                ...(meta?.backendId ? { backendId: meta.backendId } : {}),
                quota: event.quota,
              });
              break;
            case "turn_started":
              emit({ type: "turn_started" });
              break;
            case "assistant_message_delta":
            case "assistant_reasoning_delta":
            case "assistant_message_completed":
            case "assistant_reasoning_completed":
            case "tool_started":
              emit({ type: "turn_activity", output: true });
              break;
            case "backend_turn_started":
            case "work_heartbeat":
            case "tool_finished":
            case "compaction_started":
            case "compaction_finished":
            case "review_started":
            case "review_finished":
            case "internal_progress":
              emit({ type: "turn_activity" });
              break;
            case "turn_completed":
              if (event.result?.outcome === "failed") {
                emitErrorEvent("turn_failed", event.result.error, "turn_failed");
              } else {
                emit({
                  type: "turn_completed",
                  ...(event.result?.outcome === "interrupted" ? { interrupted: true } : {}),
                });
              }
              break;
            case "command_failed": {
              const cmdId = typeof event.commandId === "string" ? event.commandId : undefined;
              const wasSteer = cmdId !== undefined && steeredCommandIds.delete(cmdId);
              const wasQueuedSteer = cmdId !== undefined && queuedSteerIds.delete(cmdId);
              if (event.scope === "input" || wasSteer || wasQueuedSteer) {
                if (wasQueuedSteer && cmdId) {
                  emit({
                    type: "steer_returned",
                    reason: event.error?.message ?? event.error?.code ?? "command_failed",
                    commandId: cmdId,
                  });
                }
                break;
              }
              emitErrorEvent("turn_failed", event.error, "command_failed");
              break;
            }
            case "command_returned": {
              const returnedId = event.message?.id ?? event.input?.commandId;
              if (returnedId) queuedSteerIds.delete(returnedId);
              if (returnedId && steeredCommandIds.delete(returnedId)) {
                emit({ type: "steer_returned", reason: event.reason || "command_returned", commandId: returnedId });
              } else {
                emit({ type: "turn_failed", reason: event.reason || "command_returned" });
              }
              break;
            }
            case "session_failed":
              if (!closed) {
                closed = true;
                emitErrorEvent("session_closed", event.error, "session_failed");
              }
              break;
            case "session_closed":
              if (!closed) {
                closed = true;
                const exitCode = "exitCode" in event.result ? event.result.exitCode : null;
                const signal = "signal" in event.result ? event.result.signal : null;
                const abnormal = !event.result.requested
                  && (signal !== null || (exitCode !== null && exitCode !== 0));
                emit({
                  type: "session_closed",
                  reason: event.result.outcome,
                  ...(abnormal ? { code: sanitizeExitErrorCode(signal, exitCode) } : {}),
                });
              }
              break;
            default:
              break;
          }
        }
      } catch (err) {
        if (!closed) {
          closed = true;
          emit({ type: "session_closed", reason: err instanceof Error ? err.message : "event_stream_error" });
        }
      } finally {
        if (!closed) {
          closed = true;
          emit({ type: "session_closed", reason: "event_stream_ended" });
        }
      }
    })();
  };

  const midTurnDelivery = session.capabilities?.midTurnDelivery;
  return {
    ...(meta?.backendId ? { backendId: meta.backendId } : {}),
    ...(meta?.accountId !== undefined ? { accountId: meta.accountId } : {}),
    ...(meta?.sessionScope !== undefined ? { sessionScope: meta.sessionScope } : {}),
    ...(meta?.hasCustomEndpoint ? { hasCustomEndpoint: true } : {}),
    ...(meta?.configuredModel !== undefined ? { configuredModel: meta.configuredModel } : {}),
    ...(midTurnDelivery ? { midTurnDelivery } : {}),
    onEvent(listener) {
      listeners.add(listener);
      ensurePump();
      return () => listeners.delete(listener);
    },
    async send(input) {
      if (input.steer) {
        if (!started) return { delivered: false };
        const id = randomUUID();
        trackBounded(steeredCommandIds, id);
        try {
          const receipt = await session.send({ id, kind: "user" as const, text: input.text, delivery: "steer_only" });
          if (receipt.status === "accepted" || receipt.status === "queued") {
            if (receipt.status === "queued") trackBounded(queuedSteerIds, id);
            return { delivered: true, commandId: id };
          }
          steeredCommandIds.delete(id);
          queuedSteerIds.delete(id);
          return { delivered: false };
        } catch (err) {
          steeredCommandIds.delete(id);
          queuedSteerIds.delete(id);
          throw err;
        }
      }
      const msg = { id: randomUUID(), kind: "user" as const, text: input.text };
      if (!started && startAttempted) {
        throw Object.assign(new Error("clone session failed on initial start"), { fatal: true });
      }
      startAttempted = true;
      const receipt = started ? await session.send(msg) : await session.start(msg);
      if (receipt.status === "rejected" || receipt.status === "skipped") {
        const reason = "reason" in receipt && typeof receipt.reason === "string" ? receipt.reason : undefined;
        const code = "error" in receipt && typeof receipt.error?.code === "string" ? receipt.error.code : undefined;
        const resetsAt = "error" in receipt ? extractResetsAt(receipt.error?.details) : undefined;
        const msgText = ("error" in receipt && (receipt.error?.message || receipt.error?.code))
          || reason
          || `clone send ${receipt.status}`;
        throw Object.assign(
          new Error(msgText),
          !started ? { fatal: true } : {},
          code ? { code } : {},
          resetsAt ? { resetsAt } : {},
        );
      }
      started = true;
      return { delivered: true };
    },
    ...(typeof session.interrupt === "function"
      ? {
          async interrupt(reason: string) {
            await session.interrupt({ requestId: randomUUID(), reason });
          },
        }
      : {}),
    async close() {
      try {
        await session.stop({ reason: "owner_request", forceAfterMs: 2_000 });
      } finally {
        if (pumpPromise) {
          await pumpPromise.catch(() => {});
        }
      }
    },
  };
}

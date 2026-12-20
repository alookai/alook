import {
  type LocalBridgeWorkRespondRequest,
  type LocalBridgeWorkSendRequest,
  type LocalBridgeWorkSnapshotResponse,
  type LocalBridgeWorkSteerRequest,
  type LocalBridgeWorkStopRequest,
  type WorkHostCommand,
  type WorkLiveTurnSnapshot,
} from "@alook/shared/community-cli-contract";
import type { BuiltinBackendId } from "@alook/agent-driver";
import type { LocalWinCoordinator } from "./local-win-coordinator.js";
import { clampModelId, formatWorkPrompt, isBuiltinBackendId, normalizeEffort } from "./session-helpers.js";

export interface LocalWinWorkHost {
  isClosing(): boolean;
  isRuntimeHealthy(backend: BuiltinBackendId): boolean;
  now(): number;
  getActiveTurnState(channelId: string): {
    turnId: string;
    settled: boolean;
    stopRequested: boolean;
    hasPendingInput(requestId: string): boolean;
  } | null;
  getPendingStartTurnIds(channelId: string): ReadonlySet<string> | undefined;
  hasPendingStop(channelId: string, turnId: string): boolean;
  getLiveSnapshot(channelId: string): WorkLiveTurnSnapshot | null;
  startLocalSend(cmd: Extract<WorkHostCommand, { type: "work:send" }>): void;
  dispatchLocalSteer(cmd: Extract<WorkHostCommand, { type: "work:steer" }>): void;
  dispatchLocalRespond(cmd: Extract<WorkHostCommand, { type: "work:respond" }>): void;
  dispatchStop(channelId: string, turnId: string): void;
}

export function executeLocalWorkSend(
  host: LocalWinWorkHost,
  localWin: LocalWinCoordinator,
  req: LocalBridgeWorkSendRequest,
): { ok: true; turnId: string; deduped?: true } | { ok: false; status: number; error: string } {
  if (host.isClosing()) return { ok: false, status: 503, error: "Alook on this machine is shutting down." };
  if (!req.prompt.trim() && !(req.attachments?.length)) {
    return { ok: false, status: 400, error: "Message content or attachment is required" };
  }
  const existingActive = host.getActiveTurnState(req.channelId);
  const pendingSet = host.getPendingStartTurnIds(req.channelId);
  if (
    (existingActive && !existingActive.settled && existingActive.turnId === req.turnId)
    || pendingSet?.has(req.turnId)
    || localWin.isKnownLocalTurn(req.channelId, req.turnId)
    || localWin.hasSettledTurn(req.channelId, req.turnId)
  ) {
    return { ok: true, turnId: req.turnId, deduped: true };
  }
  if ((existingActive && !existingActive.settled) || (pendingSet?.size ?? 0) > 0) {
    return { ok: false, status: 409, error: "This thread is already working on a request." };
  }
  if (!isBuiltinBackendId(req.runtime) || !host.isRuntimeHealthy(req.runtime)) {
    return { ok: false, status: 409, error: "This AI agent isn't available on this machine." };
  }
  localWin.registerLocalTurn(
    req.channelId,
    req.turnId,
    {
      prompt: req.prompt,
      ...(req.clientNonce ? { clientNonce: req.clientNonce } : {}),
      ...(req.attachments?.length ? { attachments: req.attachments } : {}),
    },
    {
      runtime: req.runtime,
      model: clampModelId(req.model),
      effort: normalizeEffort(req.runtime, req.effort ?? null),
      startedAt: new Date(host.now()).toISOString(),
    },
  );
  const ownerHandle = req.ownerHandle?.trim() || undefined;
  host.startLocalSend({
    type: "work:send",
    channelId: req.channelId,
    turnId: req.turnId,
    cwd: req.cwd ?? null,
    runtime: req.runtime,
    model: req.model ?? null,
    effort: req.effort ?? null,
    externalSessionId: req.externalSessionId ?? null,
    prompt: req.prompt,
    ...(req.attachments?.length ? { attachments: req.attachments } : {}),
    ...(ownerHandle ? { ownerHandle } : {}),
    sender: req.sender ?? { role: "owner", handle: ownerHandle ?? "" },
  });
  return { ok: true, turnId: req.turnId };
}

export function executeLocalWorkSteer(
  host: LocalWinWorkHost,
  localWin: LocalWinCoordinator,
  req: LocalBridgeWorkSteerRequest,
): { ok: true; steerId: string; deduped?: true } | { ok: false; status: number; error: string } {
  if (host.isClosing()) return { ok: false, status: 503, error: "Alook on this machine is shutting down." };
  if (!formatWorkPrompt(req.prompt, req.attachments).trim()) {
    return { ok: false, status: 400, error: "Steer content or attachment is required" };
  }
  const active = host.getActiveTurnState(req.channelId);
  const isActive = Boolean(active && !active.settled && active.turnId === req.turnId && !active.stopRequested);
  const isPending = Boolean(
    host.getPendingStartTurnIds(req.channelId)?.has(req.turnId)
    && !host.hasPendingStop(req.channelId, req.turnId),
  );
  if (!isActive && !isPending) return { ok: false, status: 409, error: "This task has already finished." };
  if (!localWin.markSteerFirstSeen(req.channelId, req.turnId, req.steerId)) {
    return { ok: true, steerId: req.steerId, deduped: true };
  }
  host.dispatchLocalSteer({
    type: "work:steer",
    channelId: req.channelId,
    turnId: req.turnId,
    steerId: req.steerId,
    prompt: req.prompt,
    ...(req.attachments?.length ? { attachments: req.attachments } : {}),
  });
  return { ok: true, steerId: req.steerId };
}

export function executeLocalWorkRespond(
  host: LocalWinWorkHost,
  localWin: LocalWinCoordinator,
  req: LocalBridgeWorkRespondRequest,
): { ok: true; requestId: string; deduped?: true } | { ok: false; status: number; error: string } {
  if (host.isClosing()) return { ok: false, status: 503, error: "Alook on this machine is shutting down." };
  if (localWin.hasSeenRespond(req.channelId, req.turnId, req.requestId)) {
    return { ok: true, requestId: req.requestId, deduped: true };
  }
  const active = host.getActiveTurnState(req.channelId);
  if (!active || active.settled || active.turnId !== req.turnId) {
    return { ok: false, status: 409, error: "This task has already finished." };
  }
  if (!active.hasPendingInput(req.requestId)) {
    return { ok: false, status: 404, error: "Pending input not found" };
  }
  localWin.markRespondFirstSeen(req.channelId, req.turnId, req.requestId);
  host.dispatchLocalRespond({
    type: "work:respond",
    channelId: req.channelId,
    turnId: req.turnId,
    requestId: req.requestId,
    ...(req.optionId !== undefined ? { optionId: req.optionId } : {}),
    ...(req.text !== undefined ? { text: req.text } : {}),
    ...(req.approved !== undefined ? { approved: req.approved } : {}),
  });
  return { ok: true, requestId: req.requestId };
}

export function executeLocalWorkStop(
  host: LocalWinWorkHost,
  req: LocalBridgeWorkStopRequest,
): { ok: true; stopped: boolean; turnId?: string } {
  const active = host.getActiveTurnState(req.channelId);
  const pendingSet = host.getPendingStartTurnIds(req.channelId);
  const targetTurnId = req.turnId
    ?? (active && !active.settled ? active.turnId : undefined)
    ?? pendingSet?.values().next().value;
  if (!targetTurnId) return { ok: true, stopped: false };
  const isActive = Boolean(active && !active.settled && active.turnId === targetTurnId);
  const isPending = Boolean(pendingSet?.has(targetTurnId));
  if (!isActive && !isPending) return { ok: true, stopped: false, turnId: targetTurnId };
  host.dispatchStop(req.channelId, targetTurnId);
  return { ok: true, stopped: true, turnId: targetTurnId };
}

export function executeCancelUnsyncedLocalTurn(
  host: LocalWinWorkHost,
  localWin: LocalWinCoordinator,
  channelId: string,
  turnId: string,
): boolean {
  const result = localWin.cancelUnsynced(channelId, turnId);
  if (!result.cancelled) return false;
  if (result.stillRunning) {
    const active = host.getActiveTurnState(channelId);
    const isActive = Boolean(active && !active.settled && active.turnId === turnId);
    const isPending = Boolean(host.getPendingStartTurnIds(channelId)?.has(turnId));
    if (isActive || isPending) host.dispatchStop(channelId, turnId);
  }
  return true;
}

export function buildLocalWorkSnapshot(
  host: LocalWinWorkHost,
  localWin: LocalWinCoordinator,
  channelId: string,
): LocalBridgeWorkSnapshotResponse {
  const live = host.getLiveSnapshot(channelId);
  if (live) return { ok: true, channelId, live, terminal: null };
  return { ok: true, channelId, live: null, terminal: localWin.getTerminalSnapshot(channelId) };
}

import { randomUUID } from "node:crypto";
import type { HostCommand } from "@alook/shared";
import { normalizeChannelKey } from "../credentials/inbox-ack-beacon-store.js";
import {
  isExplicitDirectWakeNotice,
  isImmediateWakeNotice,
  mergeUnreadNotice,
} from "../server/contract.js";

type WakeCommand = Extract<HostCommand, { type: "agent:wake" }>;

export type WakeCoordinationResult =
  | { state: "accepted" }
  | { state: "suppressed"; coveredSeq: number };

export interface PullObservationToken {
  epoch: number;
  dirtyVersion: number;
  acceptVersion: number;
}

interface AgentDoorbellState {
  epoch: number;
  dirty: boolean;
  dirtyVersion: number;
  acceptVersion: number;
  inFlightLaunchId: string | null;
  inFlightDirtyVersion: number | null;
  inFlightDeferred: boolean;
  waitingForPullLaunchId: string | null;
  waitingForPullDirtyVersion: number | null;
  activeNoticeKey: string | null;
  active: boolean;
  latestWake: WakeCommand | null;
  latestWakeConsumed: boolean;
  dispatch: ((command: WakeCommand) => void | Promise<void>) | null;
}

const noticeKeyOf = (cmd: WakeCommand): string => {
  const base = `${normalizeChannelKey(cmd.unreadNotice.channel)}:${cmd.unreadNotice.latestSeq}`;
  const unblock = cmd.unreadNotice.taskAutoUnblocked;
  return unblock ? `${base}:u:${unblock.taskSeq}` : base;
};

/**
 * 0-Map 1-bit unread doorbell + monotonic `sessionEpoch` fence per agent.
 * Server D1 + `InboxAckBeaconStore` are the sole truth for unread state.
 */
export class WakeCoordinator {
  private readonly agents = new Map<string, AgentDoorbellState>();

  async run(
    command: WakeCommand,
    dispatch: (command: WakeCommand) => void | Promise<void>,
    onDesiredAdvance?: (command: WakeCommand) => void,
  ): Promise<WakeCoordinationResult> {
    const state = this.agent(command.agentId);
    const noticeKey = noticeKeyOf(command);
    const immediate = isImmediateWakeNotice(command.unreadNotice);
    const explicitDirect = isExplicitDirectWakeNotice(command.unreadNotice);
    state.dispatch = dispatch;
    if (state.inFlightLaunchId !== null && state.inFlightDeferred && immediate) {
      this.clearInFlight(state);
    }
    if (
      state.inFlightLaunchId === null
      && state.waitingForPullLaunchId !== null
      && explicitDirect
      && noticeKey !== state.activeNoticeKey
    ) {
      state.waitingForPullLaunchId = null;
      state.waitingForPullDirtyVersion = null;
      state.activeNoticeKey = null;
    }
    if (state.inFlightLaunchId !== null || state.waitingForPullLaunchId !== null) {
      const promotesUrgency = state.dirty
        && state.latestWake !== null
        && !isImmediateWakeNotice(state.latestWake.unreadNotice)
        && immediate;
      const isDupPending = state.dirty
        && state.latestWake !== null
        && noticeKey === noticeKeyOf(state.latestWake)
        && !promotesUrgency;
      if ((noticeKey !== state.activeNoticeKey || promotesUrgency) && !isDupPending) {
        onDesiredAdvance?.(command);
        const mergedNotice = state.dirty && state.latestWake !== null
          ? mergeUnreadNotice(state.latestWake.unreadNotice, command.unreadNotice)
          : command.unreadNotice;
        this.markDirty(state);
        state.latestWake = mergedNotice === command.unreadNotice
          ? command
          : { ...command, unreadNotice: mergedNotice };
        state.latestWakeConsumed = true;
      }
      return { state: "suppressed", coveredSeq: command.unreadNotice.latestSeq };
    }
    onDesiredAdvance?.(command);
    const mergedNotice = state.dirty && state.latestWake !== null
      ? mergeUnreadNotice(state.latestWake.unreadNotice, command.unreadNotice)
      : command.unreadNotice;
    state.latestWake = mergedNotice === command.unreadNotice
      ? command
      : { ...command, unreadNotice: mergedNotice };
    state.latestWakeConsumed = false;
    this.markDirty(state);
    await this.flush(state);
    return { state: "accepted" };
  }

  modelSeenGeneration(agentId: string): number {
    return this.agent(agentId).epoch;
  }

  beginInboxPull(agentId: string, launchId?: string): PullObservationToken {
    const state = this.agent(agentId);
    if (launchId !== undefined && state.inFlightLaunchId === launchId) {
      state.inFlightDeferred = false;
    }
    return { epoch: state.epoch, dirtyVersion: state.dirtyVersion, acceptVersion: state.acceptVersion };
  }

  isPullTokenCurrent(agentId: string, token: PullObservationToken): boolean {
    const state = this.agents.get(agentId);
    return state !== undefined
      && state.epoch === token.epoch
      && state.dirtyVersion === token.dirtyVersion
      && state.acceptVersion === token.acceptVersion;
  }

  recordSkipped(agentId: string, epoch: number, launchId?: string, dirtyVersion?: number): void {
    const state = this.agents.get(agentId);
    if (!state || epoch !== state.epoch || !this.clearInFlight(state, launchId)) return;
    if (dirtyVersion !== undefined && state.dirtyVersion === dirtyVersion) state.dirty = false;
    this.flushIfReady(state);
  }

  recordAccepted(
    agentId: string,
    epoch: number,
    options: { truncated?: boolean; fallback?: boolean; launchId?: string; dirtyVersion?: number } = {},
  ): boolean {
    const state = this.agents.get(agentId);
    if (!state || epoch !== state.epoch) return false;
    if (options.launchId !== undefined && state.inFlightLaunchId !== options.launchId) return false;
    const launchDirtyVersion = state.inFlightDirtyVersion;
    state.acceptVersion += 1;
    state.active = true;
    if (options.fallback || options.truncated) {
      const waitingDirtyVersion = options.dirtyVersion ?? launchDirtyVersion ?? state.dirtyVersion;
      if (
        state.dirty
        && state.latestWake !== null
        && isExplicitDirectWakeNotice(state.latestWake.unreadNotice)
      ) {
        this.clearInFlight(state, options.launchId);
        this.flushIfReady(state);
        return true;
      }
      this.clearInFlight(state, options.launchId, false);
      state.waitingForPullLaunchId = options.launchId ?? "";
      state.waitingForPullDirtyVersion = waitingDirtyVersion;
      return true;
    }
    this.clearInFlight(state, options.launchId);
    if (options.dirtyVersion !== undefined && state.dirtyVersion === options.dirtyVersion) state.dirty = false;
    this.flushIfReady(state);
    return true;
  }

  recordReturned(agentId: string, epoch: number, options: { retryable: boolean; launchId?: string }): boolean {
    const state = this.agents.get(agentId);
    if (!state || epoch !== state.epoch) return false;
    const matchedLaunch = options.launchId === undefined || state.inFlightLaunchId === options.launchId;
    const matchedWaiting = state.waitingForPullLaunchId !== null
      && (options.launchId === undefined || state.waitingForPullLaunchId === options.launchId || state.waitingForPullLaunchId === "");
    if (options.retryable) this.markDirty(state, true);
    if (matchedLaunch) this.clearInFlight(state, options.launchId);
    if (matchedWaiting) {
      state.waitingForPullLaunchId = null;
      state.waitingForPullDirtyVersion = null;
      if (state.inFlightLaunchId === null) state.activeNoticeKey = null;
    }
    if (!options.retryable || !state.active) this.flushIfReady(state);
    return true;
  }

  recordPullSettled(agentId: string, token: PullObservationToken, options: { hasMore?: boolean; drained?: boolean } = {}): boolean {
    const state = this.agents.get(agentId);
    if (!state || token.epoch !== state.epoch) return false;
    if (options.hasMore || options.drained === false) return true;
    if (
      state.waitingForPullLaunchId !== null
      && state.waitingForPullDirtyVersion !== null
      && token.dirtyVersion < state.waitingForPullDirtyVersion
    ) {
      return false;
    }
    const wasWaitingForPull = state.waitingForPullLaunchId !== null;
    state.waitingForPullLaunchId = null;
    state.waitingForPullDirtyVersion = null;
    if (state.inFlightLaunchId === null) state.activeNoticeKey = null;
    if (state.dirtyVersion === token.dirtyVersion) state.dirty = false;
    if (wasWaitingForPull || !state.active) this.flushIfReady(state);
    return true;
  }

  clearWaitingForPull(agentId: string): void {
    const state = this.agents.get(agentId);
    if (!state || state.waitingForPullLaunchId === null) return;
    state.waitingForPullLaunchId = null;
    state.waitingForPullDirtyVersion = null;
    if (state.inFlightLaunchId === null) state.activeNoticeKey = null;
    this.flushIfReady(state);
  }

  recordAgentActivity(agentId: string, activity: string): void {
    const state = this.agent(agentId);
    if (activity === "starting" || activity === "running") { state.active = true; return; }
    if (activity !== "idle") return;
    state.active = false;
    state.inFlightDeferred = false;
    state.waitingForPullLaunchId = null;
    state.waitingForPullDirtyVersion = null;
    if (state.inFlightLaunchId === null) state.activeNoticeKey = null;
    this.flushIfReady(state);
  }

  isWakeLaunchActive(agentId: string, launchId: string): boolean {
    const state = this.agents.get(agentId);
    return !state || state.inFlightLaunchId === launchId;
  }

  markInFlightDeferred(agentId: string, launchId: string): void {
    const state = this.agents.get(agentId);
    if (state && state.inFlightLaunchId === launchId) state.inFlightDeferred = true;
  }

  releaseInFlight(agentId: string, launchId?: string, retryable = false): void {
    const state = this.agents.get(agentId);
    if (!state || !this.clearInFlight(state, launchId)) return;
    if (retryable) this.markDirty(state, true);
    if (!retryable || !state.active) this.flushIfReady(state);
  }

  recordDeliveryAck(agentId: string, launchId: string, status: "ok" | "error"): void {
    if (status === "error") this.releaseInFlight(agentId, launchId);
  }

  invalidate(agentId: string, preservePending = false, hasUnackedWork = false, dropLaunchId?: string): void {
    const state = this.agent(agentId);
    const hadWork = state.dirty
      || (state.inFlightLaunchId !== null && state.inFlightLaunchId !== dropLaunchId)
      || (state.waitingForPullLaunchId !== null && state.waitingForPullLaunchId !== dropLaunchId)
      || (hasUnackedWork && dropLaunchId === undefined);
    state.epoch += 1;
    state.inFlightLaunchId = null;
    state.inFlightDirtyVersion = null;
    state.inFlightDeferred = false;
    state.waitingForPullLaunchId = null;
    state.waitingForPullDirtyVersion = null;
    state.activeNoticeKey = null;
    if (preservePending) {
      if (hadWork) this.markDirty(state, true);
    } else {
      state.dirty = false;
      state.latestWake = null;
      state.latestWakeConsumed = false;
    }
  }

  private markDirty(state: AgentDoorbellState, markConsumed = false): void {
    state.dirty = true;
    state.dirtyVersion += 1;
    if (markConsumed && state.latestWake) state.latestWakeConsumed = true;
  }

  private clearInFlight(state: AgentDoorbellState, launchId?: string, clearNoticeKey = true): boolean {
    if (state.inFlightLaunchId === null || (launchId !== undefined && state.inFlightLaunchId !== launchId)) return false;
    state.inFlightLaunchId = null;
    state.inFlightDirtyVersion = null;
    state.inFlightDeferred = false;
    if (clearNoticeKey && state.waitingForPullLaunchId === null) state.activeNoticeKey = null;
    return true;
  }

  private agent(agentId: string): AgentDoorbellState {
    let state = this.agents.get(agentId);
    if (!state) {
      state = {
        epoch: 0, dirty: false, dirtyVersion: 0, acceptVersion: 0, inFlightLaunchId: null,
        inFlightDirtyVersion: null, inFlightDeferred: false, waitingForPullLaunchId: null,
        waitingForPullDirtyVersion: null, activeNoticeKey: null, active: false,
        latestWake: null, latestWakeConsumed: false, dispatch: null,
      };
      this.agents.set(agentId, state);
    }
    return state;
  }

  private flushIfReady(state: AgentDoorbellState): void {
    if (state.dirty && state.inFlightLaunchId === null && state.waitingForPullLaunchId === null) void this.flush(state);
  }

  private async flush(state: AgentDoorbellState): Promise<void> {
    if (!state.dirty || state.inFlightLaunchId !== null || state.waitingForPullLaunchId !== null || !state.dispatch || !state.latestWake) return;
    const cmd: WakeCommand = state.latestWakeConsumed
      ? (() => {
          const replay: WakeCommand = { ...state.latestWake, launchId: `doorbell-${randomUUID()}` };
          delete replay.sessionId;
          return replay;
        })()
      : state.latestWake;
    state.dirty = false;
    state.latestWakeConsumed = true;
    state.inFlightLaunchId = cmd.launchId;
    state.inFlightDirtyVersion = state.dirtyVersion;
    state.inFlightDeferred = state.active && !isImmediateWakeNotice(cmd.unreadNotice);
    state.activeNoticeKey = noticeKeyOf(cmd);
    try {
      await state.dispatch(cmd);
    } catch {
      this.clearInFlight(state, cmd.launchId);
      this.flushIfReady(state);
    }
  }
}

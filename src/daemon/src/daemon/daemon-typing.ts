import type { HostAgentActivity } from "@alook/shared";
import {
  createTypingScopeTracker,
  type AgentProcessManager,
  type TypingChannelScope,
  type TypingScopeTracker,
} from "../manager/index.js";
import type { WsControlChannel } from "../server/ws-control-channel.js";
import type { ChannelFollowWatchdog } from "./channel-follow-watchdog.js";

export interface DaemonTypingDeps {
  typingHeartbeatMs?: number;
  concurrentUnfollowedTypingMaxMs?: number;
  isStopping: () => boolean;
  getManager: () => AgentProcessManager | null;
  getChannel: () => WsControlChannel | null;
  getFollowWatchdog: () => ChannelFollowWatchdog | null;
  reportAgentActivity: (info: { agentId: string; state: HostAgentActivity["state"] }) => void;
}

export interface DaemonTypingController {
  readonly typingTracker: TypingScopeTracker;
  hasHeartbeat: (agentId: string) => boolean;
  activateFollowedTypingChannels: (agentId: string) => void;
  startTypingHeartbeat: (agentId: string) => void;
  activateTypingChannels: (
    agentId: string,
    channels: readonly TypingChannelScope[],
    options?: { passive?: boolean },
  ) => void;
  keepFollowedChannelTyping: (agentId: string, channelId: string, channelRefName?: string) => void;
  emitTypingStopsForUnfollowedScopes: (agentId: string) => void;
  emitTypingStopsAndClear: (agentId: string) => void;
  stopAll: (failures: unknown[]) => void;
}

export function createDaemonTypingController(deps: DaemonTypingDeps): DaemonTypingController {
  const typingTracker: TypingScopeTracker = createTypingScopeTracker();
  const typingHeartbeats = new Map<string, ReturnType<typeof setInterval>>();
  const typingHeartbeatMs = deps.typingHeartbeatMs ?? 5_000;
  const concurrentUnfollowedTypingMaxMs = deps.concurrentUnfollowedTypingMaxMs ?? 30_000;

  function stopTypingHeartbeat(agentId: string): void {
    const timer = typingHeartbeats.get(agentId);
    if (timer) {
      clearInterval(timer);
      typingHeartbeats.delete(agentId);
    }
  }

  // Level-triggered activity re-assert (durability for the profile pill).
  // `onAgentActivity` is edge-triggered, so an `agent_activity` frame dropped
  // during a disconnect window strands the pill on a stale state with no
  // recovery. This re-sends the manager's CURRENT derived activity
  // unconditionally each heartbeat — independent of any transition diff — so a
  // live, never-reconnecting agent's pill self-heals within one interval. The
  // heartbeat only runs while the agent is in a starting/running-family state
  // (torn down on idle/stopping), so it never wrongly asserts "working" for an
  // idle agent. Idempotent on the ws-do side (rewrites the same preset).
  function reassertAgentActivity(agentId: string): void {
    const state = deps.getManager()?.agentActivity(agentId);
    if (state) deps.reportAgentActivity({ agentId, state });
  }

  function followedTypingScopes(agentId: string): TypingChannelScope[] {
    const followed = deps.getFollowWatchdog()?.getFollowedChannels(agentId) ?? [];
    return followed
      .map((entry) => ({ channelId: entry.channelId.trim(), channel: entry.channel }))
      .filter((entry) => entry.channelId.length > 0);
  }

  function activateFollowedTypingChannels(agentId: string): void {
    const scopes = followedTypingScopes(agentId);
    if (scopes.length > 0) activateTypingChannels(agentId, scopes, { passive: true });
  }

  function emitTypingHeartbeatTick(agentId: string): void {
    if (deps.getManager()?.agentActivity(agentId) === "running") {
      for (const scope of followedTypingScopes(agentId)) {
        typingTracker.add(agentId, scope.channelId, scope.channel, undefined, { passive: true });
      }
    }
    const entries = typingTracker.snapshotEntries(agentId);
    const nowMs = Date.now();
    const isConcurrent = typingTracker.isConcurrent(agentId);
    const channel = deps.getChannel();
    const followWatchdog = deps.getFollowWatchdog();
    for (const { channelId, activatedAtMs } of entries) {
      const isFollowed = Boolean(followWatchdog?.findFollowedChannel(agentId, { channelId }));
      if (!isFollowed && isConcurrent && nowMs - activatedAtMs >= concurrentUnfollowedTypingMaxMs) {
        if (typingTracker.remove(agentId, channelId)) {
          channel?.reportAgentTypingStop?.({ agentId, channelId });
        }
        continue;
      }
      channel?.reportAgentTyping?.({ agentId, channelId });
    }
  }

  function startTypingHeartbeat(agentId: string): void {
    stopTypingHeartbeat(agentId);
    // Immediate emit + every 5s while active — comfortably refreshes the
    // client's 8s expiry, and bypasses the ws-do 8s dedup gate (which only
    // guards the client-inbound `community:typing.start` path — daemon
    // metered heartbeats reach clients unconditionally).
    const channel = deps.getChannel();
    for (const channelId of typingTracker.snapshot(agentId)) {
      channel?.reportAgentTyping?.({ agentId, channelId });
    }
    const timer = setInterval(() => {
      emitTypingHeartbeatTick(agentId);
      reassertAgentActivity(agentId);
    }, typingHeartbeatMs);
    timer.unref?.();
    typingHeartbeats.set(agentId, timer);
  }

  function activateTypingChannels(
    agentId: string,
    channels: readonly TypingChannelScope[],
    options?: { passive?: boolean },
  ): void {
    if (deps.isStopping() || channels.length === 0) return;
    const added: string[] = [];
    for (const scope of channels) {
      if (!scope.channelId) continue;
      if (typingTracker.add(agentId, scope.channelId, scope.channel, undefined, options)) {
        added.push(scope.channelId);
      }
    }
    if (added.length === 0) return;
    if (typingHeartbeats.has(agentId)) {
      const channel = deps.getChannel();
      for (const channelId of added) {
        channel?.reportAgentTyping?.({ agentId, channelId });
      }
    }
  }

  function keepFollowedChannelTyping(agentId: string, channelId: string, channelRefName?: string): void {
    if (deps.isStopping() || !channelId || !typingHeartbeats.has(agentId)) return;
    typingTracker.add(agentId, channelId, channelRefName);
    // Always re-emit once after a followed send commits so the browser's
    // `clearTypingIndicator` on `community:message.create` is immediately
    // superseded without waiting for the next 5s heartbeat tick.
    deps.getChannel()?.reportAgentTyping?.({ agentId, channelId });
  }

  function emitTypingStopsForUnfollowedScopes(agentId: string): void {
    const channel = deps.getChannel();
    const followWatchdog = deps.getFollowWatchdog();
    for (const channelId of typingTracker.snapshot(agentId)) {
      if (followWatchdog?.findFollowedChannel(agentId, { channelId })) continue;
      if (typingTracker.remove(agentId, channelId)) {
        channel?.reportAgentTypingStop?.({ agentId, channelId });
      }
    }
    typingTracker.resetConcurrency(agentId);
  }

  function emitTypingStopsForActiveScopes(agentId: string): void {
    const channel = deps.getChannel();
    for (const channelId of typingTracker.snapshot(agentId)) {
      channel?.reportAgentTypingStop?.({ agentId, channelId });
    }
    typingTracker.clear(agentId);
  }

  function emitTypingStopsAndClear(agentId: string): void {
    // Order: emit stops FIRST, then clear tracker. If two transitions fire
    // (running→stopping→idle), the second sees an empty tracker and
    // per-scope loop no-ops — matches the "emit-then-clear" rule in the
    // plan's race-handling section.
    stopTypingHeartbeat(agentId);
    emitTypingStopsForActiveScopes(agentId);
  }

  return {
    typingTracker,
    hasHeartbeat: (agentId) => typingHeartbeats.has(agentId),
    activateFollowedTypingChannels,
    startTypingHeartbeat,
    activateTypingChannels,
    keepFollowedChannelTyping,
    emitTypingStopsForUnfollowedScopes,
    emitTypingStopsAndClear,
    stopAll: (failures) => {
      for (const agentId of [...typingHeartbeats.keys()]) {
        try {
          emitTypingStopsAndClear(agentId);
        } catch (error) {
          failures.push(error);
        }
      }
    },
  };
}

/**
 * Implicit typing.stop on outbound send. Resolves the sent target ref
 * (or direct channelId) to the agent's tracked channelId, removes ONLY that
 * channel from `typingTracker` so the 5s heartbeat does not re-light the
 * replied channel, and emits `agent_typing_stop` for that channel alone.
 * Sibling active channels remain tracked until replied or cleared on turn end / idle.
 */
export function emitImplicitTypingStopOnSend(args: {
  subcommand: string;
  agentId: string;
  targetChannel?: string;
  targetChannelId?: string;
  isFollowed?: boolean;
  typingTracker: Pick<TypingScopeTracker, "remove" | "resolveChannelId">;
  reportAgentTypingStop?: (info: { agentId: string; channelId: string }) => void;
}): void {
  if (args.subcommand !== "send") return;
  if (args.isFollowed) return;
  const channelId = args.targetChannelId
    ?? (args.targetChannel ? args.typingTracker.resolveChannelId(args.agentId, args.targetChannel) : undefined);
  if (!channelId) return;
  if (!args.typingTracker.remove(args.agentId, channelId)) return;
  args.reportAgentTypingStop?.({ agentId: args.agentId, channelId });
}

import type { HostCommand, HostControlChannel } from "../server/contract.js";
import { DM_SERVER, parseRef } from "../server/contract.js";
import type { LocalCloneRuntime } from "../clones/runtime.js";
import { reportAgentCommandError, UnknownBotError } from "../manager/agent-router.js";
import { sanitizeRemoteRuntimeConfig } from "../runtime-config.js";
import type { Logger } from "../logger.js";
import type { BotWriteFence, DaemonBotSyncController } from "./daemon-bot-sync.js";

type WakeCommand = Extract<HostCommand, { type: "agent:wake" }>;

export interface SidechatCoordinatorDeps {
  botSync: Pick<DaemonBotSyncController, "getBot" | "ensureBotRuntime" | "seedBotRuntimeFallback">;
  localClones: Pick<LocalCloneRuntime, "store" | "wakeOrCreateSidechatClone">;
  resolveOwnerHandle: (agentId: string) => string | undefined;
  botWriteFence?: BotWriteFence;
  onBeforeAgent?: (agentId: string) => Promise<void>;
  isRuntimeHealthy?: (runtimeId: string) => boolean;
  ensureRuntimeHealthy?: (runtimeId: string) => Promise<boolean>;
  onWakeObserved?: (cmd: WakeCommand) => void;
  getChannel: () => Pick<HostControlChannel, "reportWakeAck" | "reportSessionError"> | null;
  log?: Logger;
}

export interface SidechatCoordinator {
  isOwnerDmWake: (cmd: Pick<WakeCommand, "agentId" | "unreadNotice">) => boolean;
  tryHandleWake: (cmd: WakeCommand) => boolean | Promise<boolean>;
}

function isDmThreadRef(channelRef: string): boolean {
  try {
    const p = parseRef(channelRef.trim());
    return p.server === DM_SERVER && p.threadRootSeq !== undefined && p.seq === undefined;
  } catch {
    return false;
  }
}

export function isVerifiedOwnerDmThreadRef(channelRef: string, ownerHandle: string | undefined): boolean {
  const cleanOwner = ownerHandle?.trim().replace(/^@+/, "").toLowerCase();
  if (!cleanOwner || !isDmThreadRef(channelRef)) return false;
  return parseRef(channelRef.trim()).channel.toLowerCase() === cleanOwner;
}

export function createSidechatCoordinator(deps: SidechatCoordinatorDeps): SidechatCoordinator {
  const inFlightByChannel = new Map<string, Promise<void>>();

  const isOwnerDmWake = (cmd: Pick<WakeCommand, "agentId" | "unreadNotice">): boolean => {
    const cid = cmd.unreadNotice.channelId;
    if (!cid) return false;
    return isVerifiedOwnerDmThreadRef(cmd.unreadNotice.channel, deps.resolveOwnerHandle(cmd.agentId))
      || Boolean(
        isDmThreadRef(cmd.unreadNotice.channel)
        && deps.localClones.store.findByOwnerDmChannelId(cmd.agentId, cid),
      );
  };

  const serializeByChannel = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const prev = inFlightByChannel.get(key) ?? Promise.resolve();
    const result = prev.then(task, task);
    const tail = result.then(() => undefined, () => undefined);
    inFlightByChannel.set(key, tail);
    void tail.finally(() => { if (inFlightByChannel.get(key) === tail) inFlightByChannel.delete(key); });
    return result;
  };

  const tryHandleWake = (cmd: WakeCommand): boolean | Promise<boolean> => {
    const channelId = cmd.unreadNotice.channelId;
    if (!channelId || !isDmThreadRef(cmd.unreadNotice.channel)) return false;
    const warmMatched = isOwnerDmWake(cmd);
    if (!warmMatched && deps.resolveOwnerHandle(cmd.agentId) !== undefined) return false;
    if (warmMatched) deps.onWakeObserved?.(cmd);

    const fence = deps.botWriteFence?.capture(cmd.agentId);
    const ackOk = () => deps.getChannel()?.reportWakeAck?.({
      agentId: cmd.agentId,
      launchId: cmd.launchId,
      status: "ok",
    });
    const assertAlive = async (requireCached: boolean, requireNotStopped: boolean): Promise<boolean> => {
      const status = fence
        ? deps.botWriteFence!.check(fence, { requireCached, checkModelSeen: false, requireNotStopped })
        : "ok";
      if (status === "removed") throw new UnknownBotError(cmd.agentId);
      if (status === "stopped") {
        await ackOk();
        return false;
      }
      return true;
    };

    return serializeByChannel(`${cmd.agentId}::${channelId}`, async () => {
      try {
        if (!(await assertAlive(false, warmMatched))) return true;
        await deps.onBeforeAgent?.(cmd.agentId);
        if (!isOwnerDmWake(cmd)) {
          if (!(await assertAlive(true, false))) return true;
          return false;
        }
        if (!(await assertAlive(true, warmMatched))) return true;
        if (!warmMatched) deps.onWakeObserved?.(cmd);

        if (!deps.botSync.getBot(cmd.agentId)?.runtime) {
          try { await deps.botSync.ensureBotRuntime(cmd.agentId); } catch {}
          if (!(await assertAlive(true, true))) return true;
          if (!deps.botSync.getBot(cmd.agentId)?.runtime && cmd.config?.runtime) {
            deps.botSync.seedBotRuntimeFallback(cmd.agentId, sanitizeRemoteRuntimeConfig(cmd.config));
          }
        }

        const existing = deps.localClones.store.findByOwnerDmChannelId(cmd.agentId, channelId);
        const targetRuntime = existing?.record.override?.backendId
          ?? deps.botSync.getBot(cmd.agentId)?.runtime
          ?? cmd.config?.runtime;
        if (
          targetRuntime && deps.ensureRuntimeHealthy && deps.isRuntimeHealthy
          && !deps.isRuntimeHealthy(targetRuntime)
        ) {
          await deps.ensureRuntimeHealthy(targetRuntime);
          if (!(await assertAlive(true, true))) return true;
        }

        const { channel: chRef, latestSeq, channelName } = cmd.unreadNotice;
        let routed: boolean;
        try {
          routed = await deps.localClones.wakeOrCreateSidechatClone(
            cmd.agentId,
            channelId,
            chRef,
            latestSeq,
            channelName,
          );
        } catch (err) {
          if (!(await assertAlive(true, true))) return true;
          throw err;
        }
        if (!routed) {
          if (!(await assertAlive(true, true))) return true;
          throw new Error(`Sidechat clone unavailable for bot ${cmd.agentId}`);
        }
        await ackOk();
        return true;
      } catch (err) {
        const code = await reportAgentCommandError(deps.getChannel(), {
          agentId: cmd.agentId,
          launchId: cmd.launchId,
          err,
          includeWakeAckOnRuntimeError: true,
        });
        deps.log?.info("sidechat agent:wake ack", { agentId: cmd.agentId, status: "error", "error.code": code });
        return true;
      }
    });
  };

  return { isOwnerDmWake, tryHandleWake };
}

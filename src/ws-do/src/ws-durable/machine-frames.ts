import { handlePiiResultFrame } from "./machine-pii"
import { handleLocalTriggersResultFrame } from "./machine-local-triggers"
import { handleAccountsResultFrame } from "./machine-accounts"
import { handleEmailApproveSendResultFrame, handleEmailConnectResultFrame, handleImStatusFrame } from "./machine-im"
import { handleRuntimeModelsFrame } from "./machine-models"
import { handleMachineTunnelUplinkFrame } from "./machine-control"
import { handleOwnerBotCertMachineFrame } from "./owner-machine-bot-cert"
import { handleOwnerSecurityBlockFrame } from "./owner-security-blocks"
import { setBoundedMapEntry } from "./bounded-map"
import {
  IDENTITY_KEY,
  MAX_OWNED_BOT_RUNTIME_ENTRIES,
  enqueueMachineRuntimeTask,
  type CommunityMachineIdentity,
  type WsDurableContext,
} from "./internal"
import { handleReadyFrame } from "./machine-ready"
import { getWakeTypingSeq } from "./machine-wake-typing"
import {
  handleDiagnosticCommandAck,
  handleMachineHeartbeatAck,
  handleMachineUpdateStatusFrame,
} from "./machine-lifecycle"
import {
  handleAgentCommandAck,
  handleAgentSessionFrame,
  handleSessionErrorFrame,
} from "./machine-restart"
import type { MachineRestartHooks } from "./machine-restart"
import {
  handleActivityFrame,
  handleAuditFrame,
  handleMachineTelemetryFrame,
} from "./machine-telemetry"

async function getMachineIdentity(
  context: WsDurableContext,
): Promise<CommunityMachineIdentity | undefined> {
  if (context.machineIdentityCache?.value) {
    return context.machineIdentityCache.value
  }
  const identity = await context.ctx.storage.get<CommunityMachineIdentity>(IDENTITY_KEY)
  if (identity && context.machineIdentityCache) {
    context.machineIdentityCache.value = identity
  }
  return identity
}

export async function handleCommunityMachineMessage(
  context: WsDurableContext,
  ws: WebSocket,
  parsed: unknown,
  hooks: MachineRestartHooks,
): Promise<void> {
  if (!parsed || typeof parsed !== "object") return
  const frameType = (parsed as { type?: unknown }).type
  if (typeof frameType !== "string") return

  if (frameType === "ready" || frameType === "agent_activity") {
    const sync = context.machineRuntimeSync
    const ingressSeq = sync ? ++sync.ingressSeq : 0
    const readyWakeSeq = frameType === "ready" ? getWakeTypingSeq(context.ctx) : 0
    if (sync && frameType === "ready") {
      sync.latestReadySeq = ingressSeq
      sync.latestReadySocket = ws
    } else if (sync && frameType === "agent_activity") {
      const rawAgentId = (parsed as { agentId?: unknown }).agentId
      if (typeof rawAgentId === "string" && rawAgentId.length > 0) {
        setBoundedMapEntry(sync.latestActivitySeqByBotId, rawAgentId, ingressSeq, MAX_OWNED_BOT_RUNTIME_ENTRIES)
      }
    }
    await enqueueMachineRuntimeTask(sync, "frameQueue", async () => {
      const identity = await getMachineIdentity(context)
      if (!identity) {
        context.log.warn("community machine message with no cached identity")
        return
      }
      if (frameType === "ready") {
        await handleReadyFrame(context, parsed, identity, ws, ingressSeq, readyWakeSeq)
      } else {
        await handleActivityFrame(context, parsed, identity, ingressSeq)
      }
    })
    return
  }

  const identity = await getMachineIdentity(context)
  if (!identity) {
    context.log.warn("community machine message with no cached identity")
    return
  }

  switch (frameType) {
    case "machine_heartbeat_ack":
      await handleMachineHeartbeatAck(context, ws, parsed, identity)
      return
    case "diagnostics_ack":
      handleDiagnosticCommandAck(context, ws, parsed, identity)
      return
    case "machine_update_status":
      await handleMachineUpdateStatusFrame(context, parsed, identity, ws)
      return
    case "agent_wake_ack":
    case "agent_stopped_ack":
      await handleAgentCommandAck(context, parsed, identity, hooks, ws)
      return
    case "session.error":
      await handleSessionErrorFrame(context, parsed, identity, hooks, ws)
      return
    case "machine_telemetry":
      await handleMachineTelemetryFrame(context, parsed, identity, ws)
      return
    case "agent_session":
      await handleAgentSessionFrame(context, parsed, identity, hooks)
      return
    case "bot_audit_event":
      await handleAuditFrame(context, ws, parsed, identity)
      return
    case "pii_result":
      await handlePiiResultFrame(context, parsed, identity)
      return
    case "local_triggers_result":
      await handleLocalTriggersResultFrame(context, parsed, identity)
      return
    case "accounts_result":
      await handleAccountsResultFrame(context, parsed, identity)
      return
    case "im_status":
      await handleImStatusFrame(context, parsed, identity)
      return
    case "email:connect_result":
      await handleEmailConnectResultFrame(context, parsed, identity)
      return
    case "email:approve_send_result":
      await handleEmailApproveSendResultFrame(context, parsed, identity)
      return
    case "runtime_models":
      await handleRuntimeModelsFrame(context, parsed, identity)
      return
    case "machine:tunnel_res":
      await handleMachineTunnelUplinkFrame(context, parsed)
      return
    case "owner:security_block":
      await handleOwnerSecurityBlockFrame(context, parsed, identity)
      return
    case "owner:bot_cert_renew":
    case "owner:bot_cert_submit":
      await handleOwnerBotCertMachineFrame(context, parsed, identity)
      return
    default:
      return
  }
}

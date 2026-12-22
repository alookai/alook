import { handlePiiResultFrame } from "./machine-pii"
import { handleAccountsResultFrame } from "./machine-accounts"
import { handleEmailApproveSendResultFrame, handleEmailConnectResultFrame, handleImStatusFrame } from "./machine-im"
import { handleRuntimeModelsFrame } from "./machine-models"
import { handleWorkUplinkFrame } from "./machine-work"
import { handleMachineTunnelUplinkFrame } from "./machine-control"
import { IDENTITY_KEY } from "./internal"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"
import { handleReadyFrame } from "./machine-ready"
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
  const identity = await getMachineIdentity(context)
  if (!identity) {
    context.log.warn("community machine message with no cached identity")
    return
  }

  if (!parsed || typeof parsed !== "object") return
  const frameType = (parsed as { type?: unknown }).type
  if (typeof frameType !== "string") return

  switch (frameType) {
    case "machine_heartbeat_ack":
      await handleMachineHeartbeatAck(context, ws, parsed, identity)
      return
    case "diagnostics_ack":
      handleDiagnosticCommandAck(context, ws, parsed, identity)
      return
    case "machine_update_status":
      await handleMachineUpdateStatusFrame(context, parsed, identity)
      return
    case "agent_wake_ack":
    case "agent_stopped_ack":
      await handleAgentCommandAck(context, parsed, identity, hooks)
      return
    case "session.error":
      await handleSessionErrorFrame(context, parsed, identity, hooks)
      return
    case "agent_activity":
      await handleActivityFrame(context, parsed, identity)
      return
    case "machine_telemetry":
      await handleMachineTelemetryFrame(context, parsed, identity)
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
    case "work:session":
    case "work:stream":
    case "work:waiting_input":
    case "work:reconcile":
    case "work:turn_done":
    case "work:check_cwd_result":
    case "work:list_dirs_result":
      await handleWorkUplinkFrame(context, parsed, identity, ws)
      return
    case "machine:tunnel_req":
    case "machine:tunnel_res":
      await handleMachineTunnelUplinkFrame(context, parsed, identity, ws)
      return
    case "ready":
      await handleReadyFrame(context, parsed, identity, ws)
      return
    default:
      return
  }
}

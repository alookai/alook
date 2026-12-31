import type { ManagerEvent, ManagerState, ReduceResult } from "./policy-types.js";
import { freshAgent, withAgent } from "./policy-state-helpers.js";
import {
  onAdmissionAcknowledged,
  onAdmissionSettled,
  onAdmissionStarted,
  onAttachSession,
  onDeliveryRejected,
  onQueueDelivery,
  onRuntimeConfigApplied,
  onRuntimeConfigQueued,
  onSessionClosed,
} from "./policy-admission.js";
import {
  onBackendSession,
  onBeginReset,
  onExit,
  onMemoryCommitted,
  onMemoryMaintenanceAborted,
  onResetSession,
  onRewakeAfterReset,
  onSpawned,
  onStallControlFailed,
  onWake,
} from "./policy-lifecycle.js";
import {
  onRuntimeSignal,
  onSessionActivity,
  onTurnCompleted,
  onTurnStarted,
  onTurnToolLifecycle,
  onTurnWork,
} from "./policy-turn.js";
import { onTick } from "./policy-tick.js";

export * from "./policy-types.js";
export {
  isActivelyWorking,
  interruptedTurnMessage,
  markedReconnectMessage,
} from "./policy-state-helpers.js";
export { dailyResetSlotMs } from "./policy-tick.js";

export function reduceManager(state: ManagerState, event: ManagerEvent): ReduceResult {
  switch (event.type) {
    case "session_activity":
      return onSessionActivity(state, event);

    case "register":
      return withAgent(
        state,
        event.agentId,
        (a) => {
          const base = a ?? freshAgent(event.agentId);
          if (event.idleTimeoutMs === undefined && event.dailyMemoryReset === undefined) return base;
          return {
            ...base,
            ...(event.idleTimeoutMs !== undefined ? { idleTimeoutMs: event.idleTimeoutMs } : {}),
            ...(event.dailyMemoryReset !== undefined ? { dailyMemoryReset: event.dailyMemoryReset } : {}),
          };
        },
        [],
      );

    case "wake":
      return onWake(state, event.agentId, event.message);

    case "spawned":
      return onSpawned(state, event);

    case "queue_delivery":
      return onQueueDelivery(state, event);

    case "backend_session":
      return onBackendSession(state, event);

    case "attach_session":
      return onAttachSession(state, event);

    case "admission_started":
      return onAdmissionStarted(state, event);

    case "admission_settled":
      return onAdmissionSettled(state, event);

    case "admission_acknowledged":
      return onAdmissionAcknowledged(state, event);

    case "reset_session":
      return onResetSession(state, event);

    case "memory_committed":
      return onMemoryCommitted(state, event);

    case "memory_maintenance_aborted":
      return onMemoryMaintenanceAborted(state, event);

    case "begin_reset":
      return onBeginReset(state, event);

    case "rewake_after_reset":
      return onRewakeAfterReset(state, event);

    case "runtime_config_queued":
      return onRuntimeConfigQueued(state, event);

    case "runtime_config_applied":
      return onRuntimeConfigApplied(state, event);

    case "turn_started":
      return onTurnStarted(state, event);

    case "turn_work":
      return onTurnWork(state, event);

    case "turn_tool_started":
      return onTurnToolLifecycle(state, event, "started");

    case "turn_tool_finished":
      return onTurnToolLifecycle(state, event, "finished");

    case "turn_completed":
      return onTurnCompleted(
        state,
        event.agentId,
        event.sessionInstanceId,
        event.nowMs,
        event.turnId,
        event.endReason,
      );

    case "session_closed":
      return onSessionClosed(state, event);

    case "exit":
      return onExit(state, event);

    case "tick":
      return onTick(state, event.nowMs);

    case "runtime_signal":
      return onRuntimeSignal(state, event);

    case "stall_control_failed":
      return onStallControlFailed(state, event);

    case "delivery_rejected":
      return onDeliveryRejected(state, event);
  }
}

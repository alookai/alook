import { z } from "zod";

export const DAEMON_UPDATE_STATUS_PHASES = ["started", "failed", "rolled_back"] as const;
export type DaemonUpdateStatusPhase = (typeof DAEMON_UPDATE_STATUS_PHASES)[number];
export const DaemonUpdateStatusPhaseSchema = z.enum(DAEMON_UPDATE_STATUS_PHASES);

export const DAEMON_UPDATE_STATUS_CODES = [
  "helper_started",
  "not_newer",
  "npm_not_found",
  "permission_denied",
  "network_error",
  "helper_timeout",
  "ownership_mismatch",
  "node_unsupported",
  "rollback_ready",
  "replacement_failed",
  "minisign_failed",
  "sha256_mismatch",
  "size_mismatch",
  "downgrade_rejected",
  "slot_health_failed",
  "slot_lock_timeout",
  "update_failed",
] as const;
export type DaemonUpdateStatusCode = (typeof DAEMON_UPDATE_STATUS_CODES)[number];
export const DaemonUpdateStatusCodeSchema = z.enum(DAEMON_UPDATE_STATUS_CODES);

export const MachineUpdateStatusFrameSchema = z.strictObject({
  type: z.literal("machine_update_status"),
  phase: DaemonUpdateStatusPhaseSchema,
  code: DaemonUpdateStatusCodeSchema,
});
export type MachineUpdateStatusFrame = z.infer<typeof MachineUpdateStatusFrameSchema>;

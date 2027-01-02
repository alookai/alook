import { z } from "zod";
import { ProviderQuotaObservationSchema } from "../models/provider-telemetry";
import { OwnerAuthEnvelopeSchema } from "./owner-auth-envelope";

export const MACHINE_ACCOUNTS_CAPABILITY = "accounts-v1";
export const MACHINE_ACCOUNTS_REACTIVE_CAPABILITY = "accounts-v1-reactive";
export const MACHINE_ACCOUNTS_REQUEST_MAX_BYTES = 8 * 1024;
export const MACHINE_ACCOUNTS_MAX_PER_POOL = 32;

export const MACHINE_ACCOUNTS_ERROR_CODES = [
  "ACCOUNTS_CONFLICT", "ACCOUNTS_UNAVAILABLE", "ACCOUNT_NOT_FOUND", "DEFAULT_ACCOUNT_PROTECTED",
  "ACCOUNT_LIMIT_REACHED", "INVALID_LABEL", "INVALID_REORDER", "AGY_VERSION_UNSUPPORTED",
  "LOGIN_IN_PROGRESS", "LOGIN_NOT_FOUND", "LOGIN_CANCELLED", "LOGIN_TIMEOUT",
  "LOGIN_CODE_INVALID", "LOGIN_START_FAILED", "LOGIN_CODE_FAILED", "LOGIN_CANCEL_FAILED",
  "LOGIN_NETWORK_ERROR", "LOGIN_NO_CREDENTIALS",
  "MACHINE_OFFLINE", "DAEMON_UPDATE_REQUIRED", "RATE_LIMITED", "INVALID_REQUEST",
] as const;
export const MachineAccountsErrorCodeSchema = z.enum(MACHINE_ACCOUNTS_ERROR_CODES);
export type MachineAccountsErrorCode = z.infer<typeof MachineAccountsErrorCodeSchema>;

export const MachineAccountPoolIdSchema = z.enum(["claude", "codex", "agy", "devin", "opencode"]);
export type MachineAccountPoolId = z.infer<typeof MachineAccountPoolIdSchema>;

const REACTIVE_ONLY_ACCOUNT_POOLS: ReadonlySet<MachineAccountPoolId> = new Set(["devin", "opencode"]);

export function isReactiveOnlyAccountPool(poolId: MachineAccountPoolId): boolean {
  return REACTIVE_ONLY_ACCOUNT_POOLS.has(poolId);
}

export function resolveMachineAccountPoolId(backendId: string): MachineAccountPoolId | null {
  if (backendId === "claude" || backendId === "agy" || backendId === "devin" || backendId === "opencode") return backendId;
  return backendId === "codex-cli" || backendId === "codex-app" ? "codex" : null;
}

const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const flowIdSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/);
const accountIdSchema = flowIdSchema.refine((id) => !WINDOWS_RESERVED_NAME_RE.test(id), { error: "reserved account id" });
const requestIdSchema = z.string().trim().min(1).max(64);
const trimmedLabelSchema = z.string().trim().min(1).max(64);
export const ACCOUNT_EMAIL_RE = /^[^\s\u0000-\u001f\u007f]+@[^\s\u0000-\u001f\u007f]+$/;
const accountEmailSchema = z.string().trim().min(1).max(320).regex(ACCOUNT_EMAIL_RE);
const expectedRevision = z.number().int().min(0);
const switchThresholdPercent = z.number().int().min(1).max(50);
const uniqueBy = <T>(items: readonly T[], key: (item: T) => string) => new Set(items.map(key)).size === items.length;

export const MachineAccountSummarySchema = z.object({
  id: accountIdSchema,
  label: z.string().min(1).max(64),
  email: accountEmailSchema.optional(),
  isDefault: z.boolean(),
  order: z.number().int().min(0).max(100),
  status: z.enum(["ready", "auth_required", "logging_in", "error"]),
  cooldownUntil: z.iso.datetime({ offset: true }).optional(),
  quota: ProviderQuotaObservationSchema.optional(),
});
export const MachineAccountLoginFlowSchema = z.object({
  flowId: flowIdSchema,
  status: z.enum(["pending", "awaiting_code", "completed", "failed", "cancelled"]),
  verificationUrl: z.url({ protocol: /^https?$/ }).max(2048).optional(),
  userCode: z.string().min(1).max(64).optional(),
  error: z.string().max(300).optional(),
});
export const MachineAccountPoolStateSchema = z.object({
  poolId: MachineAccountPoolIdSchema,
  activeAccountId: accountIdSchema.nullable(),
  autoSwitchEnabled: z.boolean(),
  switchThresholdPercent,
  accounts: z.array(MachineAccountSummarySchema).max(MACHINE_ACCOUNTS_MAX_PER_POOL).refine((items) => uniqueBy(items, (a) => a.id), { error: "duplicate account id" }),
  loginFlow: MachineAccountLoginFlowSchema.optional(),
});
export const MachineAccountsSnapshotSchema = z.object({
  revision: expectedRevision,
  pools: z.array(MachineAccountPoolStateSchema).max(5).refine((items) => uniqueBy(items, (p) => p.poolId), { error: "duplicate poolId" }),
});

const poolOp = z.strictObject({ poolId: MachineAccountPoolIdSchema });
const revPoolOp = poolOp.extend({ expectedRevision });
const accountOp = revPoolOp.extend({ accountId: accountIdSchema });

export const MachineAccountsOperationSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("list"), refreshQuota: z.boolean().optional() }),
  revPoolOp.extend({ type: z.literal("switch"), accountId: accountIdSchema.nullable() }),
  revPoolOp.extend({ type: z.literal("set_policy"), autoSwitchEnabled: z.boolean(), switchThresholdPercent }),
  revPoolOp.extend({
    type: z.literal("reorder"),
    accountIds: z.array(accountIdSchema).min(1).max(MACHINE_ACCOUNTS_MAX_PER_POOL).refine((ids) => uniqueBy(ids, (id) => id), { error: "accountIds must be unique" }),
  }),
  accountOp.extend({ type: z.literal("rename"), label: trimmedLabelSchema }),
  accountOp.extend({ type: z.literal("remove") }),
  poolOp.extend({ type: z.literal("login_start"), accountId: accountIdSchema.optional(), label: trimmedLabelSchema.optional() }),
  poolOp.extend({ type: z.literal("login_submit_code"), flowId: flowIdSchema, code: z.string().trim().min(1).max(4096) }),
  poolOp.extend({ type: z.literal("login_cancel"), flowId: flowIdSchema }),
]);
export const MachineAccountsRequestSchema = z.strictObject({
  requestId: requestIdSchema,
  operation: MachineAccountsOperationSchema,
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
});
export const MachineAccountsManageCommandSchema = MachineAccountsRequestSchema.extend({
  type: z.literal("accounts:manage"),
});
export const MachineAccountsEventSchema = z.object({
  kind: z.enum(["auto_switched", "login_progress"]),
  poolId: MachineAccountPoolIdSchema,
  fromAccountId: accountIdSchema.nullable().optional(),
  toAccountId: accountIdSchema.nullable().optional(),
  reason: z.string().max(200).optional(),
});
export const MachineAccountsErrorSchema = z.object({
  code: z.string().trim().min(1).max(64),
  message: z.string().min(1).max(300),
});
export const MachineAccountsResultFrameSchema = z.object({
  type: z.literal("accounts_result"),
  requestId: requestIdSchema.optional(),
  snapshot: MachineAccountsSnapshotSchema,
  event: MachineAccountsEventSchema.optional(),
  error: MachineAccountsErrorSchema.optional(),
});

export type MachineAccountSummary = z.infer<typeof MachineAccountSummarySchema>;
export type MachineAccountLoginFlow = z.infer<typeof MachineAccountLoginFlowSchema>;
export type MachineAccountPoolState = z.infer<typeof MachineAccountPoolStateSchema>;
export type MachineAccountsSnapshot = z.infer<typeof MachineAccountsSnapshotSchema>;
export type MachineAccountsOperation = z.infer<typeof MachineAccountsOperationSchema>;
export type MachineAccountsManageCommand = z.infer<typeof MachineAccountsManageCommandSchema>;
export type MachineAccountsEvent = z.infer<typeof MachineAccountsEventSchema>;
export type MachineAccountsResultFrame = z.infer<typeof MachineAccountsResultFrameSchema>;

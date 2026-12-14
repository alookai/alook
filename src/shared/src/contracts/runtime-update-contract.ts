import { z } from "zod";

export const RUNTIME_UPDATE_CAPABILITY = "runtime-update-v1";

export const RUNTIME_INSTALL_METHODS = [
  "npm",
  "pnpm",
  "brew",
  "native",
  "app_managed",
  "unknown",
] as const;
export const RuntimeInstallMethodSchema = z.enum(RUNTIME_INSTALL_METHODS);
export type RuntimeInstallMethod = z.infer<typeof RuntimeInstallMethodSchema>;

export const RUNTIME_UPDATE_CAPABILITIES = [
  "supported",
  "manual",
  "app_managed",
] as const;
export const RuntimeUpdateCapabilitySchema = z.enum(RUNTIME_UPDATE_CAPABILITIES);
export type RuntimeUpdateCapability = z.infer<typeof RuntimeUpdateCapabilitySchema>;

export const RUNTIME_UPDATE_STATUSES = [
  "queued",
  "updating",
  "succeeded",
  "failed",
] as const;
export const RuntimeUpdateStatusSchema = z.enum(RUNTIME_UPDATE_STATUSES);
export type RuntimeUpdateStatus = z.infer<typeof RuntimeUpdateStatusSchema>;

export const RUNTIME_UPDATE_ERROR_MESSAGE_MAX = 300;

export const KNOWN_RUNTIME_IDS = [
  "claude",
  "codex-app",
  "codex-cli",
  "cursor",
  "grok",
  "opencode",
  "pi",
  "agy",
  "qoder",
  "copilot",
  "cursor-sdk",
  "pi-durable",
] as const;
export const KnownRuntimeIdSchema = z.enum(KNOWN_RUNTIME_IDS);
export type KnownRuntimeId = z.infer<typeof KnownRuntimeIdSchema>;

const KNOWN_RUNTIME_ID_SET: ReadonlySet<string> = new Set(KNOWN_RUNTIME_IDS);

export function isKnownRuntimeId(value: string): value is KnownRuntimeId {
  return KNOWN_RUNTIME_ID_SET.has(value);
}

export const MachineUpdateRuntimeCommandSchema = z.strictObject({
  type: z.literal("machine:update_runtime"),
  requestId: z.string().min(1).max(128),
  runtimeId: KnownRuntimeIdSchema,
});
export type MachineUpdateRuntimeCommand = z.infer<typeof MachineUpdateRuntimeCommandSchema>;

export const HostRuntimeUpdateStatusFrameSchema = z.strictObject({
  type: z.literal("runtime_update_status"),
  requestId: z.string().min(1).max(128),
  runtimeId: KnownRuntimeIdSchema,
  status: RuntimeUpdateStatusSchema,
  previousVersion: z.string().max(64).optional(),
  newVersion: z.string().max(64).optional(),
  errorCode: z.string().min(1).max(64).optional(),
  errorMessage: z.string().max(RUNTIME_UPDATE_ERROR_MESSAGE_MAX).optional(),
});
export type HostRuntimeUpdateStatusFrame = z.infer<typeof HostRuntimeUpdateStatusFrameSchema>;

export type RuntimeLatestVersionSource =
  | { readonly kind: "npm"; readonly packageName: string }
  | { readonly kind: "none" };

export const RUNTIME_LATEST_VERSION_SOURCES: Readonly<Record<KnownRuntimeId, RuntimeLatestVersionSource>> = {
  claude: { kind: "npm", packageName: "@anthropic-ai/claude-code" },
  "codex-cli": { kind: "npm", packageName: "@openai/codex" },
  "codex-app": { kind: "none" },
  opencode: { kind: "npm", packageName: "opencode-ai" },
  pi: { kind: "npm", packageName: "@earendil-works/pi-coding-agent" },
  agy: { kind: "none" },
  cursor: { kind: "none" },
  grok: { kind: "none" },
  qoder: { kind: "none" },
  copilot: { kind: "none" },
  "cursor-sdk": { kind: "none" },
  "pi-durable": { kind: "none" },
};

export const RuntimeLatestVersionsResponseSchema = z.strictObject({
  versions: z.record(z.string(), z.string().max(64).nullable()),
  fetchedAt: z.iso.datetime(),
});
export type RuntimeLatestVersionsResponse = z.infer<typeof RuntimeLatestVersionsResponseSchema>;

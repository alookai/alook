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
  qoder: { kind: "npm", packageName: "@qoder-ai/qoder-agent-sdk" },
  copilot: { kind: "npm", packageName: "@github/copilot-sdk" },
  "cursor-sdk": { kind: "none" },
  "pi-durable": { kind: "npm", packageName: "@earendil-works/pi-durable" },
};

export const RuntimeLatestVersionsResponseSchema = z.strictObject({
  versions: z.record(z.string(), z.string().max(64).nullable()),
  fetchedAt: z.iso.datetime(),
});
export type RuntimeLatestVersionsResponse = z.infer<typeof RuntimeLatestVersionsResponseSchema>;

export function getRuntimeManualUpdateCommand(
  runtimeId: string,
  installMethod?: RuntimeInstallMethod,
): string | null {
  if (installMethod === "app_managed") return null;
  switch (runtimeId) {
    case "claude":
      if (installMethod === "npm") return "npm install -g @anthropic-ai/claude-code@latest";
      if (installMethod === "pnpm") return "pnpm add -g @anthropic-ai/claude-code@latest";
      if (installMethod === "brew") return "brew upgrade --cask claude-code";
      return "claude update";
    case "codex-cli":
      if (installMethod === "pnpm") return "pnpm add -g @openai/codex@latest";
      if (installMethod === "brew") return "brew upgrade codex";
      return "npm install -g @openai/codex@latest";
    case "opencode":
      if (installMethod === "npm") return "npm install -g opencode-ai@latest";
      if (installMethod === "pnpm") return "pnpm add -g opencode-ai@latest";
      if (installMethod === "brew") return "brew upgrade opencode";
      return "opencode upgrade";
    case "pi":
      if (installMethod === "pnpm") return "pnpm add -g @earendil-works/pi-coding-agent@latest";
      return "npm install -g @earendil-works/pi-coding-agent@latest";
    case "qoder":
      if (installMethod === "pnpm") return "pnpm add -g @qoder-ai/qoder-agent-sdk@latest";
      return "npm install -g @qoder-ai/qoder-agent-sdk@latest";
    case "copilot":
      if (installMethod === "pnpm") return "pnpm add -g @github/copilot-sdk@latest";
      return "npm install -g @github/copilot-sdk@latest";
    case "pi-durable":
      if (installMethod === "pnpm") return "pnpm add -g @earendil-works/pi-durable@latest";
      return "npm install -g @earendil-works/pi-durable@latest";
    default:
      return null;
  }
}

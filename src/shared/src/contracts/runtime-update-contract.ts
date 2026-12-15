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

export const RUNTIME_UPDATE_CAPABILITIES = ["supported", "manual", "app_managed"] as const;
export const RuntimeUpdateCapabilitySchema = z.enum(RUNTIME_UPDATE_CAPABILITIES);
export type RuntimeUpdateCapability = z.infer<typeof RuntimeUpdateCapabilitySchema>;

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
  runtimeId: KnownRuntimeIdSchema,
});
export type MachineUpdateRuntimeCommand = z.infer<typeof MachineUpdateRuntimeCommandSchema>;

export type RuntimeLatestVersionSource =
  | { readonly kind: "npm"; readonly packageName: string }
  | { readonly kind: "none" };

const NONE: RuntimeLatestVersionSource = { kind: "none" };

export const RUNTIME_LATEST_VERSION_SOURCES: Readonly<Record<KnownRuntimeId, RuntimeLatestVersionSource>> = {
  claude: { kind: "npm", packageName: "@anthropic-ai/claude-code" },
  "codex-cli": { kind: "npm", packageName: "@openai/codex" },
  opencode: { kind: "npm", packageName: "opencode-ai" },
  pi: { kind: "npm", packageName: "@earendil-works/pi-coding-agent" },
  "codex-app": NONE,
  agy: NONE,
  cursor: NONE,
  grok: NONE,
  qoder: NONE,
  copilot: NONE,
  "cursor-sdk": NONE,
  "pi-durable": NONE,
};

export const RuntimeLatestVersionsResponseSchema = z.strictObject({
  versions: z.record(z.string(), z.string().max(64).nullable()),
  fetchedAt: z.iso.datetime(),
});
export type RuntimeLatestVersionsResponse = z.infer<typeof RuntimeLatestVersionsResponseSchema>;

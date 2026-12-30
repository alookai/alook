import { z } from "zod";
import { OwnerAuthEnvelopeSchema } from "./owner-auth-contract";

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
  "devin",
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
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
});
export type MachineUpdateRuntimeCommand = z.infer<typeof MachineUpdateRuntimeCommandSchema>;

export type RuntimeLatestVersionSource =
  | { readonly kind: "npm"; readonly packageName: string }
  | { readonly kind: "json-version"; readonly url: string }
  | { readonly kind: "acp-registry"; readonly agentId: string; readonly url: string }
  | { readonly kind: "none" };

const NONE: RuntimeLatestVersionSource = { kind: "none" };
const ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

export const RUNTIME_LATEST_VERSION_SOURCES: Readonly<Record<KnownRuntimeId, RuntimeLatestVersionSource>> = {
  claude: { kind: "npm", packageName: "@anthropic-ai/claude-code" },
  "codex-cli": { kind: "npm", packageName: "@openai/codex" },
  opencode: { kind: "npm", packageName: "opencode-ai" },
  pi: { kind: "npm", packageName: "@earendil-works/pi-coding-agent" },
  grok: { kind: "npm", packageName: "@xai-official/grok" },
  agy: {
    kind: "json-version",
    url: "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json",
  },
  cursor: { kind: "acp-registry", agentId: "cursor", url: ACP_REGISTRY_URL },
  devin: { kind: "acp-registry", agentId: "devin", url: ACP_REGISTRY_URL },
  "codex-app": NONE,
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

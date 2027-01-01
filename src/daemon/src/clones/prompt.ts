import { buildCliSystemPrompt, type ClonePromptModeInput } from "../drivers/system-prompt.js";
import type { HostLaunchConfig } from "../manager/host-context.js";

export type CloneSystemPromptInput = ClonePromptModeInput & {
  hostConfig?: HostLaunchConfig;
};

function sanitizeSingleLine(value: string): string {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ").trim();
}

function sanitizeHostConfig(config: HostLaunchConfig): HostLaunchConfig {
  return {
    ...config,
    ...(config.agentName !== undefined ? { agentName: sanitizeSingleLine(config.agentName) } : {}),
    ...(config.agentHandle !== undefined ? { agentHandle: sanitizeSingleLine(config.agentHandle) } : {}),
    ...(config.ownerHandle !== undefined ? { ownerHandle: sanitizeSingleLine(config.ownerHandle) } : {}),
    ...(config.description !== undefined ? { description: sanitizeSingleLine(config.description) } : {}),
  };
}

/**
 * Builds the clone's `AGENTS.md` from the single-source `buildCliSystemPrompt`
 * with `mode = clone`, preserving Alook's shared mental model (identity, refs,
 * history, group-chat collaboration, waking/memory reads, privacy) while
 * omitting main-bot-only write sections.
 */
export function buildCloneSystemPrompt(input: CloneSystemPromptInput): string {
  const safeCloneHandle = sanitizeSingleLine(input.cloneHandle);
  const safeParentHandle = sanitizeSingleLine(input.parentHandle);
  const hostConfig: HostLaunchConfig = sanitizeHostConfig(
    input.hostConfig ?? {
      agentHandle: `@${safeCloneHandle.replace(/^@+/, "")}`,
    },
  );
  return buildCliSystemPrompt(hostConfig, {
    clone: {
      cloneHandle: safeCloneHandle,
      parentHandle: safeParentHandle,
      purpose: sanitizeSingleLine(input.purpose),
      ...(input.ownerDmRef ? { ownerDmRef: sanitizeSingleLine(input.ownerDmRef) } : {}),
    },
  });
}

import { buildCliSystemPrompt, type ClonePromptModeInput } from "../drivers/system-prompt.js";
import type { HostLaunchConfig } from "../manager/host-context.js";

export type CloneSystemPromptInput = ClonePromptModeInput & {
  hostConfig?: HostLaunchConfig;
};

/**
 * Builds the clone's `AGENTS.md` from the single-source `buildCliSystemPrompt`
 * with `mode = clone`, preserving Alook's shared mental model (identity, refs,
 * history, group-chat collaboration, waking/memory reads, privacy) while
 * omitting main-bot-only write sections.
 */
export function buildCloneSystemPrompt(input: CloneSystemPromptInput): string {
  const hostConfig: HostLaunchConfig = input.hostConfig ?? {
    agentHandle: `@${input.cloneHandle.replace(/^@+/, "")}`,
  };
  return buildCliSystemPrompt(hostConfig, {
    clone: {
      cloneHandle: input.cloneHandle,
      parentHandle: input.parentHandle,
      purpose: input.purpose,
    },
  });
}

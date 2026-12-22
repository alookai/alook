import { buildCliSystemPrompt, type ClonePromptModeInput } from "../drivers/system-prompt.js";
import type { HostLaunchConfig } from "../manager/host-context.js";
import type { Message } from "../server/contract.js";
import { formatAgentMessage } from "../util/agent-message.js";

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
      purpose: input.purpose,
      ...(input.channelBase ? { channelBase: input.channelBase } : {}),
      ...(input.remoteLocalOnly ? { remoteLocalOnly: true } : {}),
    },
  });
}

export function formatLocalUnreadPrompt(
  messages: readonly Message[],
  hasMore: boolean,
  ackBeaconId: string | null,
): string {
  const lines = messages.map((m) => JSON.stringify(formatAgentMessage(m)));
  const beaconSuffix = ackBeaconId ? ` [ack:${ackBeaconId}]` : "";
  const header = messages.length === 1
    ? `You have 1 new unread message${beaconSuffix}:`
    : `You have ${messages.length} new unread messages${beaconSuffix}:`;
  const priorityDirective =
    "If any unread message addresses you, pause your current work immediately to reply and help first, then resume.";
  const parts = [header, "", lines.join("\n")];
  if (ackBeaconId) {
    parts.push(
      "",
      hasMore
        ? `${priorityDirective} More unread remain. Run \`inbox pull --ack ${ackBeaconId}\` to ack and fetch the rest.`
        : `If any unread message addresses you, pause your current work immediately to reply (passing \`--ack ${ackBeaconId}\` on \`message send\`) and help first, then resume. Otherwise run \`inbox pull --ack ${ackBeaconId}\`.`,
    );
  } else if (hasMore) {
    parts.push("", `${priorityDirective} More unread remain. Run \`inbox pull\` to read the rest.`);
  } else {
    parts.push(
      "",
      `${priorityDirective} Otherwise stay silent or continue your work (already marked read, no ack needed).`,
    );
  }
  return parts.join("\n");
}

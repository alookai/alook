import type { DaemonUpdateStatusCode, DaemonUpdateStatusPhase } from "@alook/shared/community-cli-contract";
import type { Logger } from "../logger.js";
import type { HostCommand } from "../server/contract.js";
import { WS_CONTROL_COMMAND_CONSUMED } from "../server/ws-control-channel.js";

export interface SelfUpdateCommandListenerOptions {
  logger?: Pick<Logger, "warn">;
  onStatus?: (status: { phase: DaemonUpdateStatusPhase; code: DaemonUpdateStatusCode }) => void;
}

export function createSelfUpdateCommandListener(
  handleSelfUpdate?: () => void | Promise<void>,
  options: SelfUpdateCommandListenerOptions = {},
) {
  const reportFailure = (error: unknown): void => {
    options.logger?.warn("daemon self-update command handler failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    try {
      options.onStatus?.({ phase: "failed", code: "update_failed" });
    } catch {}
  };
  return (command: HostCommand): void | typeof WS_CONTROL_COMMAND_CONSUMED => {
    if (command.type !== "machine:update") return;
    if (handleSelfUpdate) {
      try {
        Promise.resolve(handleSelfUpdate()).catch(reportFailure);
      } catch (error) {
        reportFailure(error);
      }
    }
    return WS_CONTROL_COMMAND_CONSUMED;
  };
}

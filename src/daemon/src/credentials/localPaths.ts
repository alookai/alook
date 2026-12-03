import { createHash } from "node:crypto";
import * as path from "node:path";

export const LOCAL_MEMORY_COMMIT_PATH = "/__alook/local/commit";
export const LOCAL_PII_PATH = "/__alook/local/pii";
export const LOCAL_MESSAGE_REMINDER_PATH = "/__alook/local/message-reminder";

export const LOCAL_REMIND_AFTER_HEADER = "x-alook-remind-after-ms";
export const LOCAL_REMINDER_CLEARED_HEADER = "x-alook-reminder-cleared";

export const LOCAL_BRIDGE_PATH_ENV = "ALOOK_LOCAL_BRIDGE_PATH";
export const LOCAL_BRIDGE_SOCKET_FILENAME = "local-bridge.sock";
export const WINDOWS_LOCAL_BRIDGE_PIPE_PREFIX = "\\\\.\\pipe\\alook-daemon-bridge-";

export function resolveLocalBridgePath(options?: {
  explicitPath?: string;
  daemonDataDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}): string | null {
  const explicit = options?.explicitPath?.trim();
  if (explicit) return explicit;
  const envOverride = (options?.env ?? process.env)[LOCAL_BRIDGE_PATH_ENV]?.trim();
  if (envOverride) return envOverride;
  const dir = options?.daemonDataDir?.trim();
  if (!dir) return null;
  if ((options?.platform ?? process.platform) === "win32") {
    const digest = createHash("sha256").update(dir, "utf8").digest("hex").slice(0, 16);
    return `${WINDOWS_LOCAL_BRIDGE_PIPE_PREFIX}${digest}`;
  }
  return path.join(dir, LOCAL_BRIDGE_SOCKET_FILENAME);
}

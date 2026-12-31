import { createHash } from "node:crypto";
import * as path from "node:path";
export { LOCAL_MAIL_PATH } from "@alook/shared/email-trigger-contract";

export const LOCAL_MEMORY_COMMIT_PATH = "/__alook/local/commit";
export const LOCAL_PII_PATH = "/__alook/local/pii";
export const LOCAL_CLONES_PATH = "/__alook/local/clones";
export const LOCAL_COMPUTER_PATH = "/__alook/local/computer";
export const LOCAL_TRIGGERS_PATH = "/__alook/local/triggers";

export const communityProxyRoutes = {
  channelMessages: (channelId: string) => `/api/community/channels/${channelId}/messages`,
  externalSend: "/api/community/messages/external-send",
  messageForward: "/api/community/messages/forward",
  messageProperties: (messageId: string) => `/api/community/messages/${messageId}/properties`,
  inboxPull: "/api/community/users/me/inbox/pull",
  inboxAck: "/api/community/users/me/inbox/ack",
  inboxSnapshot: "/api/community/users/me/inbox/snapshot",
  profile: "/api/community/users/me/profile",
  avatar: "/api/community/users/me/avatar",
  marks: "/api/community/users/me/marks",
  notifications: "/api/community/users/me/notifications",
  notificationChannel: (channelId: string) => `/api/community/users/me/notifications/channel/${channelId}`,
  notificationServer: (serverId: string) => `/api/community/users/me/notifications/server/${serverId}`,
} as const;

export const LOCAL_BRIDGE_PATH_ENV = "ALOOK_LOCAL_BRIDGE_PATH";
const LOCAL_BRIDGE_TOKEN_PATH_ENV = "ALOOK_LOCAL_BRIDGE_TOKEN_PATH";
const LOCAL_BRIDGE_SOCKET_FILENAME = "local-bridge.sock";
const LOCAL_BRIDGE_TOKEN_FILENAME = "local-bridge.token";
const WINDOWS_LOCAL_BRIDGE_PIPE_PREFIX = "\\\\.\\pipe\\alook-daemon-bridge-";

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

export function resolveLocalBridgeTokenPath(options: {
  socketPath: string;
  explicitTokenPath?: string;
  daemonDataDir?: string;
  env?: NodeJS.ProcessEnv;
}): string | null {
  const explicit = options.explicitTokenPath?.trim();
  if (explicit) return explicit;
  const envOverride = (options.env ?? process.env)[LOCAL_BRIDGE_TOKEN_PATH_ENV]?.trim();
  if (envOverride) return envOverride;
  if (options.socketPath.startsWith("\\\\.\\pipe\\")) {
    const dir = options.daemonDataDir?.trim();
    return dir ? path.join(dir, LOCAL_BRIDGE_TOKEN_FILENAME) : null;
  }
  const parentDir = path.dirname(options.socketPath);
  return parentDir ? path.join(parentDir, LOCAL_BRIDGE_TOKEN_FILENAME) : null;
}

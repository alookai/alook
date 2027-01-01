export const USER_WS_CONNECTION_VALIDATION_NONCE_MAX_LENGTH = 64;
export const USER_WS_CLIENT_ACTIVITY_EVENT = "client.activity";
export const USER_WS_DESKTOP_ROLE_EVENT = "client.desktop_role";
export const DESKTOP_ACTIVE_TTL_MS = 180_000;
export const MOBILE_PUSH_DESKTOP_DEFER_SECONDS = 120;

export type UserWsClientKind = "desktop" | "web" | "mobile";
export type UserWsDesktopRole = "main_computer" | "secondary_desktop";

export type UserWsClientActivityFrame = {
  type: typeof USER_WS_CLIENT_ACTIVITY_EVENT;
  active: boolean;
};

export type UserWsDesktopRoleFrame = {
  type: typeof USER_WS_DESKTOP_ROLE_EVENT;
  role: UserWsDesktopRole;
};

export type UserWsConnectionPing = {
  type: "connection.ping";
  nonce: string;
};

export type UserWsConnectionPong = {
  type: "connection.pong";
  nonce: string;
};

function isConnectionValidationFrame(
  value: unknown,
  type: UserWsConnectionPing["type"] | UserWsConnectionPong["type"],
): value is UserWsConnectionPing | UserWsConnectionPong {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const frame = value as Record<string, unknown>;
  return Object.keys(frame).length === 2
    && frame.type === type
    && typeof frame.nonce === "string"
    && frame.nonce.length > 0
    && frame.nonce.length <= USER_WS_CONNECTION_VALIDATION_NONCE_MAX_LENGTH
    && /^[A-Za-z0-9_-]+$/.test(frame.nonce);
}

export function isUserWsConnectionPing(value: unknown): value is UserWsConnectionPing {
  return isConnectionValidationFrame(value, "connection.ping");
}

export function isUserWsConnectionPong(value: unknown): value is UserWsConnectionPong {
  return isConnectionValidationFrame(value, "connection.pong");
}

export function isUserWsClientKind(value: unknown): value is UserWsClientKind {
  return value === "desktop" || value === "web" || value === "mobile";
}

export function isUserWsClientActivityFrame(value: unknown): value is UserWsClientActivityFrame {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const frame = value as Record<string, unknown>;
  return Object.keys(frame).length === 2
    && frame.type === USER_WS_CLIENT_ACTIVITY_EVENT
    && typeof frame.active === "boolean";
}

export function isUserWsDesktopRoleFrame(value: unknown): value is UserWsDesktopRoleFrame {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const frame = value as Record<string, unknown>;
  return Object.keys(frame).length === 2
    && frame.type === USER_WS_DESKTOP_ROLE_EVENT
    && (frame.role === "main_computer" || frame.role === "secondary_desktop");
}

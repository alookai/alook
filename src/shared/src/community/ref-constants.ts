/**
 * Reserved pseudo-server segments in the Alook path-style ref grammar.
 * Never valid real server names.
 */
export const DM_SERVER = ".dm";
export const GROUP_SERVER = ".group";
export const WORK_SERVER = ".work";
export const LOCAL_SERVER = ".local";
export const LOCAL_CLONES_CHANNEL = "clones";
export const LOCAL_CLONES_REF = `/${LOCAL_SERVER}/${LOCAL_CLONES_CHANNEL}`;

/** Pseudo-server segments reserved by the path-ref grammar (never valid server names). */
export const RESERVED_SERVER_NAMES: ReadonlySet<string> = new Set([
  DM_SERVER,
  GROUP_SERVER,
  WORK_SERVER,
  LOCAL_SERVER,
]);

export function isReservedServerName(name: string): boolean {
  return RESERVED_SERVER_NAMES.has(name.trim().toLowerCase());
}

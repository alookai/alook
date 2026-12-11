import { parseRef } from "./cli-contract";
import { LOCAL_CLONES_CHANNEL, LOCAL_SERVER } from "./ref-constants";

const LOCAL_REF_PREFIX_RE = /^\/+\.local(?:\/|#|$)/i;

export function isLocalRef(rawRef: string): boolean {
  const trimmed = rawRef.trim();
  if (LOCAL_REF_PREFIX_RE.test(trimmed)) return true;
  try {
    return parseRef(trimmed).server === LOCAL_SERVER;
  } catch {
    return false;
  }
}

export function isLocalClonesRef(rawRef: string): boolean {
  try {
    const parsed = parseRef(rawRef.trim());
    return parsed.server === LOCAL_SERVER && parsed.channel === LOCAL_CLONES_CHANNEL;
  } catch {
    return false;
  }
}

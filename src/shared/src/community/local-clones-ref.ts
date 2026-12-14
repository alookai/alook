import { LOCAL_CLONES_CHANNEL, LOCAL_SERVER } from "./ref-constants";

const LOCAL_REF_PREFIX_RE = /^\/+\.local(?:\/|#|$)/i;

function isValidSeqToken(token: string): boolean {
  const raw = token.startsWith("#") ? token.slice(1) : token;
  return Number.isFinite(Number(raw));
}

function isValidThreadTail(segment: string): boolean {
  const stripped = segment.startsWith("#") ? segment.slice(1) : segment;
  const tokens = stripped.split("#");
  if (tokens.length < 1 || tokens.length > 2) return false;
  for (const t of tokens) {
    if (!t || !isValidSeqToken(t)) return false;
  }
  return true;
}

export function isLocalRef(rawRef: string): boolean {
  return LOCAL_REF_PREFIX_RE.test(rawRef.trim());
}

export function isLocalClonesRef(rawRef: string): boolean {
  const trimmed = rawRef.trim();
  if (!trimmed.startsWith("/")) return false;
  const parts = trimmed.slice(1).split("/");
  if (parts.length < 2 || parts.length > 3 || parts[0] !== LOCAL_SERVER) return false;
  if (parts.length === 3) {
    return parts[1] === LOCAL_CLONES_CHANNEL && parts[2]!.startsWith("#") && isValidThreadTail(parts[2]!);
  }
  const chSeg = parts[1]!;
  const hashIdx = chSeg.indexOf("#");
  if (hashIdx >= 0) {
    return chSeg.slice(0, hashIdx) === LOCAL_CLONES_CHANNEL && isValidSeqToken(chSeg.slice(hashIdx));
  }
  return chSeg === LOCAL_CLONES_CHANNEL;
}

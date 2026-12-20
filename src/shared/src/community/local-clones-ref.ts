import { LOCAL_CLONES_CHANNEL, LOCAL_CLONES_REF, LOCAL_SERVER } from "./ref-constants";

const LOCAL_REF_PREFIX_RE = /^\/+\.local(?:\/|#|$)/i;
const POS_INT_RE = /^[1-9]\d*$/;
export const LOCAL_MACHINE_ID_RE = /^cm_[A-Za-z0-9_-]{1,64}$/;
export const LOCAL_BEACON_RE = /^l[0-9a-f]{3}$/i;
export const REMOTE_BEACON_RE = /^(cm_[A-Za-z0-9_-]{1,64}):([rR][0-9a-fA-F]{3})$/;

export interface ParsedLocalClonesTarget {
  machineId: string | null;
  channelBase: string;
  threadSeq: number | null;
  seq: number | null;
}

export const isLocalRef = (rawRef: string): boolean => LOCAL_REF_PREFIX_RE.test(rawRef.trim());
export const isValidLocalMachineId = (raw: string): boolean => LOCAL_MACHINE_ID_RE.test(raw);
export const isLocalBeaconSyntax = (raw: string): boolean => LOCAL_BEACON_RE.test(raw.trim());

export function parseRemoteBeacon(raw: string): { machineId: string; shortId: string } | null {
  const m = REMOTE_BEACON_RE.exec(raw.trim());
  return m ? { machineId: m[1]!, shortId: m[2]!.toLowerCase() } : null;
}

export function formatLocalClonesBase(machineId?: string | null): string {
  const clean = machineId?.trim();
  return clean && isValidLocalMachineId(clean) ? `/${LOCAL_SERVER}/${clean}` : LOCAL_CLONES_REF;
}

function parseSeqToken(token: string, strict: boolean): number | null {
  if (strict) {
    if (!POS_INT_RE.test(token)) return null;
    const n = Number(token);
    return Number.isSafeInteger(n) && n >= 1 ? n : null;
  }
  const n = Number(token);
  return Number.isFinite(n) ? n : null;
}

function splitLocalClonesRef(rawRef: string, strict: boolean): ParsedLocalClonesTarget | null {
  const trimmed = rawRef.trim();
  if (!trimmed.startsWith("/")) return null;
  const parts = trimmed.slice(1).split("/");
  if (parts.length < 2 || parts.length > 3 || parts[0] !== LOCAL_SERVER) return null;
  const chSeg = parts[1]!;
  const hashIdx = parts.length === 2 ? chSeg.indexOf("#") : -1;
  const baseName = hashIdx >= 0 ? chSeg.slice(0, hashIdx) : chSeg;
  const isSelf = baseName === LOCAL_CLONES_CHANNEL;
  if (!isSelf && !isValidLocalMachineId(baseName)) return null;
  const machineId = isSelf ? null : baseName;
  const channelBase = isSelf ? LOCAL_CLONES_REF : `/${LOCAL_SERVER}/${baseName}`;
  if (parts.length === 2) {
    if (hashIdx < 0) return { machineId, channelBase, threadSeq: null, seq: null };
    const seq = parseSeqToken(chSeg.slice(hashIdx + 1), strict);
    return seq === null ? null : { machineId, channelBase, threadSeq: null, seq };
  }
  const tail = parts[2]!;
  if (!tail.startsWith("#")) return null;
  const tokens = tail.slice(1).split("#");
  if (tokens.length < 1 || tokens.length > 2 || !tokens[0]) return null;
  const threadSeq = parseSeqToken(tokens[0], strict);
  if (threadSeq === null) return null;
  if (tokens.length === 1) return { machineId, channelBase, threadSeq, seq: null };
  if (!tokens[1]) return null;
  const seq = parseSeqToken(tokens[1], strict);
  return seq === null ? null : { machineId, channelBase, threadSeq, seq };
}

export const isLocalClonesRef = (rawRef: string): boolean => splitLocalClonesRef(rawRef, false) !== null;
export const parseLocalClonesTarget = (rawRef: string): ParsedLocalClonesTarget | null => splitLocalClonesRef(rawRef, true);

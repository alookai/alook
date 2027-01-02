import { CHANNEL_TRAITS, type StoredChannelType } from "../lib/community-roles";
import { parseNameAndTag } from "../lib/discriminator";
import { DM_SERVER, GROUP_SERVER, LOCAL_SERVER } from "./ref-constants";

export type Seq = number;
export type ChannelRef = string;

export interface ParsedRef {
  /** Server segment (a real server id/handle, or `.dm`). */
  server: string;
  /** Channel name (or DM peer when `server === DM_SERVER`). */
  channel: string;
  /** Thread root seq when the ref points into a thread (`/server/channel/#N`). */
  threadRootSeq?: Seq;
  /** Message seq when the ref pins a specific message (`/server/channel#N`). */
  seq?: Seq;
}

/** "#12" → 12 ; "12" → 12. */
export function parseSeq(s: string): Seq {
  const n = Number(s.startsWith("#") ? s.slice(1) : s);
  if (!Number.isFinite(n)) throw new Error(`bad seq: ${s}`);
  return n;
}

function parseThreadTail(segment: string): { threadRootSeq: Seq; seq?: Seq } {
  const stripped = segment.startsWith("#") ? segment.slice(1) : segment;
  const tokens = stripped.split("#");
  if (tokens.length < 1 || tokens.length > 2) {
    throw new Error(`bad thread ref tail: #${stripped}`);
  }
  for (const t of tokens) {
    if (!t) throw new Error(`bad thread ref tail: #${stripped} (empty seq)`);
  }
  const threadRootSeq = parseSeq(tokens[0]);
  if (tokens.length === 1) return { threadRootSeq };
  return { threadRootSeq, seq: parseSeq(tokens[1]) };
}

/** Parse a canonical path ref (`/<server>/<channel>[#N | /#N[#M]]`) into its parts. */
export function parseRef(ref: ChannelRef): ParsedRef {
  if (!ref.startsWith("/")) throw new Error(`ref must start with "/": ${ref}`);
  const body = ref.slice(1);
  const parts = body.split("/");
  if (parts.length < 2) throw new Error(`ref needs /<server>/<channel>: ${ref}`);
  if (parts.length > 3) throw new Error(`ref has too many segments: ${ref}`);
  const server = parts[0];
  if (server !== DM_SERVER && server !== GROUP_SERVER && server !== LOCAL_SERVER && !parseNameAndTag(server)) {
    throw new Error(`server ref must use a name#discriminator handle: ${ref}`);
  }
  let seq: Seq | undefined;

  if (parts.length === 3 && parts[2].startsWith("#")) {
    const tail = parseThreadTail(parts[2]);
    return { server, channel: parts[1], ...tail };
  }

  if (parts.length >= 3) {
    throw new Error(`ref has too many segments: ${ref}`);
  }

  const chSeg = parts[1];

  if (server === DM_SERVER) {
    const lastHash = chSeg.lastIndexOf("#");
    if (lastHash < 0) return { server, channel: chSeg };
    const firstHash = chSeg.indexOf("#");
    const tail = chSeg.slice(lastHash + 1);
    const isBareHandle = firstHash === lastHash && /^\d{4,}$/.test(tail);
    if (isBareHandle) return { server, channel: chSeg };
    if (!tail || !/^\d+$/.test(tail) || (lastHash > 0 && chSeg.charCodeAt(lastHash - 1) === 35)) {
      return { server, channel: chSeg };
    }
    seq = parseSeq(tail);
    return { server, channel: chSeg.slice(0, lastHash), seq };
  }

  const hashIdx = chSeg.indexOf("#");
  if (hashIdx >= 0) {
    seq = parseSeq(chSeg.slice(hashIdx));
    return { server, channel: chSeg.slice(0, hashIdx), seq };
  }
  return { server, channel: chSeg };
}

/** Format a ParsedRef back to a path ref. */
export function formatRef(p: {
  server: string;
  channel: string;
  threadRootSeq?: Seq;
  seq?: Seq;
}): ChannelRef {
  const base = `/${p.server}/${p.channel}`;
  if (p.threadRootSeq !== undefined) {
    return p.seq === undefined ? `${base}/#${p.threadRootSeq}` : `${base}/#${p.threadRootSeq}#${p.seq}`;
  }
  return p.seq === undefined ? base : `${base}#${p.seq}`;
}

/** Format a canonical full message ref from an existing channel/DM/thread ref and seq. */
export function formatCanonicalMessageRef(channelRef: ChannelRef, seq: Seq): ChannelRef {
  try {
    const parsed = parseRef(channelRef);
    return formatRef({
      server: parsed.server,
      channel: parsed.channel,
      ...(parsed.threadRootSeq !== undefined ? { threadRootSeq: parsed.threadRootSeq } : {}),
      seq,
    });
  } catch {
    return `${channelRef}#${seq}`;
  }
}

/** Parse a canonical message ref carrying a positive integer `#seq` into `{ channelRef, seq }`. */
export function parseFullMessageRef(rawRef: string): { channelRef: ChannelRef; seq: Seq } | null {
  const trimmed = rawRef.trim();
  if (!trimmed) return null;
  try {
    const parsed = parseRef(trimmed);
    if (typeof parsed.seq !== "number" || !Number.isSafeInteger(parsed.seq) || parsed.seq <= 0) {
      return null;
    }
    const channelRef = formatRef({
      server: parsed.server,
      channel: parsed.channel,
      ...(parsed.threadRootSeq !== undefined ? { threadRootSeq: parsed.threadRootSeq } : {}),
    });
    return { channelRef, seq: parsed.seq };
  } catch {
    return null;
  }
}

export function isDmRef(rawRef: string): boolean {
  try {
    return parseRef(rawRef.trim()).server === DM_SERVER;
  } catch {
    return false;
  }
}

export type CanonicalRefScope = {
  type: StoredChannelType;
  /** Server handle (channel arm). Absent/irrelevant for a DM or group DM. */
  serverHandle?: string;
  /** The channel's own stored name — the top-level channel's name. */
  name?: string;
  /** Parent channel display name — for by-root-seq. */
  parentName?: string;
  /** Thread root message seq — for by-root-seq. */
  rootSeq?: Seq;
  /** DM peer handle segment (`name#0042`) — for by-peer-identity. */
  peerSegment?: string;
  /** Group DM short channel id (`[0-9a-z]{8}`) — for by-group-id or group thread by-root-seq. */
  groupId?: string;
  /** Optional message seq inside the scoped conversation. */
  seq?: Seq;
};

export function formatCanonicalRef(scope: CanonicalRefScope): ChannelRef | null {
  const addressing = CHANNEL_TRAITS[scope.type].addressing;
  const seqPart = scope.seq !== undefined ? { seq: scope.seq } : {};
  switch (addressing) {
    case "by-server-name": {
      if (scope.serverHandle === undefined || scope.name === undefined) return null;
      return formatRef({ server: scope.serverHandle, channel: scope.name, ...seqPart });
    }
    case "by-root-seq": {
      const server = scope.groupId !== undefined
        ? GROUP_SERVER
        : scope.peerSegment !== undefined
          ? DM_SERVER
          : scope.serverHandle;
      const channel = scope.groupId !== undefined
        ? scope.groupId
        : scope.peerSegment !== undefined
          ? scope.peerSegment
          : scope.parentName;
      if (scope.rootSeq === undefined || server === undefined || channel === undefined) return null;
      return formatRef({ server, channel, threadRootSeq: scope.rootSeq, ...seqPart });
    }
    case "by-peer-identity": {
      if (scope.peerSegment === undefined) return null;
      return formatRef({ server: DM_SERVER, channel: scope.peerSegment, ...seqPart });
    }
    case "by-group-id": {
      if (scope.groupId === undefined) return null;
      return formatRef({ server: GROUP_SERVER, channel: scope.groupId, ...seqPart });
    }
    default: {
      const _never: never = addressing;
      return _never;
    }
  }
}

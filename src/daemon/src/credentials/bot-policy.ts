import { assertNever } from "@alook/shared";
import { formatRef, isLocalClonesRef, isLocalRef, parseRef } from "../server/contract.js";

export const BOT_CAPABILITIES = [
  "chat:read",
  "chat:write",
  "artifact:write",
  "computer:exec",
  "schedule:write",
  "external:comms",
  "memory:write",
  "bot:self_admin",
] as const;

export type BotCapability = (typeof BOT_CAPABILITIES)[number];

const BOT_CAPABILITY_SET: ReadonlySet<string> = new Set(BOT_CAPABILITIES);

export function isBotCapability(value: string): value is BotCapability {
  return BOT_CAPABILITY_SET.has(value);
}

export type WriteScope =
  | { readonly kind: "all" }
  | {
      readonly kind: "allowlist";
      readonly localClones: boolean;
      readonly cloudChannelIds: ReadonlySet<string>;
      readonly cloudChannelRefs: ReadonlySet<string>;
    };

export interface BotPolicy {
  readonly capabilities: ReadonlySet<BotCapability>;
  readonly writeScope: WriteScope;
}

export type ScopeTargetKind =
  | "none"
  | "local_clones_body"
  | "send_body_and_path"
  | "upload_target_or_unscoped"
  | "body_channel_ref"
  | "query_ref"
  | "body_source_msg_ref"
  | "schedule_item_guard"
  | "ack_cursors_body";

export interface PolicyNarrowing {
  readonly deny?: readonly BotCapability[];
  readonly allow?: readonly BotCapability[];
  readonly writeScope?: WriteScope;
}

export interface ProxyAuthorizationTarget {
  readonly pathChannelId?: string;
  readonly pathMessageId?: string;
  readonly bodyChannelRef?: string;
  readonly queryTargetRefs?: readonly string[];
  readonly queryChannelIds?: readonly string[];
  readonly queryRefs?: readonly string[];
  readonly bodySourceRef?: string;
  readonly scheduleItemSourceChannelId?: string | null;
  readonly scheduleItemNewSourceRef?: string | null;
  readonly scheduleItemReadFailed?: boolean;
  readonly ackCursors?: readonly unknown[] | null;
}

export type PolicyDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly status: 403;
      readonly code: "capability_denied" | "scope_denied";
      readonly error: string;
    };

export const MAIN_BOT_CAPABILITIES: readonly BotCapability[] = BOT_CAPABILITIES;

export const MAIN_BOT_POLICY: BotPolicy = {
  capabilities: new Set<BotCapability>(BOT_CAPABILITIES),
  writeScope: { kind: "all" },
};

export const CLONE_DENY: readonly BotCapability[] = [
  "memory:write",
  "bot:self_admin",
  "external:comms",
];

export function normalizeChannelRef(raw: string): string | null {
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  try {
    const parsed = parseRef(lower);
    if (parsed.seq !== undefined) return null;
    return formatRef(parsed).toLowerCase();
  } catch {
    return null;
  }
}

export function isOwnerDmSidechatRef(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  if (!lower) return false;
  try {
    const parsed = parseRef(lower);
    return parsed.server === ".dm" && parsed.threadRootSeq !== undefined && parsed.seq === undefined;
  } catch {
    return false;
  }
}

export function normalizeChannelRefOrLower(raw: string): string {
  return normalizeChannelRef(raw) ?? raw.trim().toLowerCase();
}

export function singleBoundCloudChannelId(policy: BotPolicy): string | undefined {
  if (policy.writeScope.kind !== "allowlist" || policy.writeScope.cloudChannelIds.size !== 1) {
    return undefined;
  }
  return [...policy.writeScope.cloudChannelIds][0];
}

export function extractChannelRefFromMessageRef(raw: string): string | null {
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  try {
    const parsed = parseRef(lower);
    if (parsed.seq === undefined) return null;
    return formatRef({
      server: parsed.server,
      channel: parsed.channel,
      ...(parsed.threadRootSeq !== undefined ? { threadRootSeq: parsed.threadRootSeq } : {}),
    }).toLowerCase();
  } catch {
    return null;
  }
}

function normalizeScope(scope: WriteScope): WriteScope {
  if (scope.kind === "all") return { kind: "all" };
  const ids = new Set<string>();
  for (const id of scope.cloudChannelIds) {
    const clean = id.trim();
    if (clean) ids.add(clean);
  }
  const refs = new Set<string>();
  for (const ref of scope.cloudChannelRefs) {
    const normalized = normalizeChannelRefOrLower(ref);
    if (normalized) refs.add(normalized);
  }
  return {
    kind: "allowlist",
    localClones: scope.localClones,
    cloudChannelIds: ids,
    cloudChannelRefs: refs,
  };
}

export function intersectWriteScope(parent: WriteScope, child: WriteScope): WriteScope {
  const p = normalizeScope(parent);
  const c = normalizeScope(child);
  if (p.kind === "all") return c;
  if (c.kind === "all") return p;
  const cloudChannelIds = new Set<string>();
  for (const id of p.cloudChannelIds) {
    if (c.cloudChannelIds.has(id)) cloudChannelIds.add(id);
  }
  const cloudChannelRefs = new Set<string>();
  for (const ref of p.cloudChannelRefs) {
    if (c.cloudChannelRefs.has(ref)) cloudChannelRefs.add(ref);
  }
  return {
    kind: "allowlist",
    localClones: p.localClones && c.localClones,
    cloudChannelIds,
    cloudChannelRefs,
  };
}

export function attenuatePolicy(parent: BotPolicy, narrow: PolicyNarrowing): BotPolicy {
  const allowSet = narrow.allow ? new Set<BotCapability>(narrow.allow) : null;
  const denySet = narrow.deny ? new Set<BotCapability>(narrow.deny) : null;
  const capabilities = new Set<BotCapability>();
  for (const cap of parent.capabilities) {
    if (allowSet && !allowSet.has(cap)) continue;
    if (denySet && denySet.has(cap)) continue;
    capabilities.add(cap);
  }
  const writeScope = narrow.writeScope
    ? intersectWriteScope(parent.writeScope, narrow.writeScope)
    : normalizeScope(parent.writeScope);
  return { capabilities, writeScope };
}

export function policyFromCapabilities(
  capabilities: readonly BotCapability[],
  writeScope: WriteScope = { kind: "all" },
): BotPolicy {
  const next = new Set<BotCapability>();
  for (const cap of capabilities) {
    if (isBotCapability(cap)) next.add(cap);
  }
  return { capabilities: next, writeScope: normalizeScope(writeScope) };
}

export function localOnlyClonePolicy(parent: BotPolicy = MAIN_BOT_POLICY): BotPolicy {
  return attenuatePolicy(parent, {
    deny: CLONE_DENY,
    writeScope: {
      kind: "allowlist",
      localClones: true,
      cloudChannelIds: new Set<string>(),
      cloudChannelRefs: new Set<string>(),
    },
  });
}

export function ownerDmClonePolicy(
  parent: BotPolicy,
  ownerDmChannelId: string,
  ownerDmRef: string,
  localClones = true,
): BotPolicy {
  const cleanId = ownerDmChannelId.trim();
  const cleanRef = normalizeChannelRefOrLower(ownerDmRef);
  return attenuatePolicy(parent, {
    deny: CLONE_DENY,
    writeScope: {
      kind: "allowlist",
      localClones,
      cloudChannelIds: cleanId ? new Set([cleanId]) : new Set<string>(),
      cloudChannelRefs: cleanRef ? new Set([cleanRef]) : new Set<string>(),
    },
  });
}

export function bindOwnerDmScope(
  policy: BotPolicy,
  ownerDmChannelId: string,
  ownerDmRef: string,
  parent: BotPolicy = MAIN_BOT_POLICY,
): BotPolicy {
  const capBoundedParent = attenuatePolicy(parent, {
    allow: [...policy.capabilities],
    deny: CLONE_DENY,
  });
  const preserveLocalClones =
    policy.writeScope.kind === "allowlist" ? policy.writeScope.localClones : true;
  return ownerDmClonePolicy(capBoundedParent, ownerDmChannelId, ownerDmRef, preserveLocalClones);
}

function denyScope(error: string): PolicyDecision {
  return { allowed: false, status: 403, code: "scope_denied", error };
}

function denyCapability(error: string): PolicyDecision {
  return { allowed: false, status: 403, code: "capability_denied", error };
}

export function authorizeCapability(
  policy: BotPolicy,
  requiredCapability: BotCapability | undefined,
): PolicyDecision {
  if (!requiredCapability) {
    return denyCapability("route missing required capability");
  }
  if (!policy.capabilities.has(requiredCapability)) {
    return denyCapability(`capability '${requiredCapability}' not granted to this voucher`);
  }
  return { allowed: true };
}

function refAllowed(raw: string | undefined, allowedRefs: ReadonlySet<string>): boolean {
  if (!raw) return false;
  const normalized = normalizeChannelRef(raw);
  return normalized !== null && allowedRefs.has(normalized);
}

export function authorizeProxyRequest(
  policy: BotPolicy,
  matched: { readonly requiredCapability?: BotCapability; readonly scopeTargetKind: ScopeTargetKind },
  targetCtx: ProxyAuthorizationTarget = {},
): PolicyDecision {
  const capCheck = authorizeCapability(policy, matched.requiredCapability);
  if (!capCheck.allowed) return capCheck;

  if (matched.scopeTargetKind === "none" || policy.writeScope.kind === "all") {
    return { allowed: true };
  }

  const scope = policy.writeScope;
  switch (matched.scopeTargetKind) {
    case "local_clones_body": {
      if (!scope.localClones) {
        return denyScope("write to /.local/clones is outside voucher writeScope");
      }
      if (targetCtx.bodyChannelRef !== undefined && !isLocalClonesRef(targetCtx.bodyChannelRef.trim())) {
        return denyScope("local clones chat target must be under /.local/clones");
      }
      return { allowed: true };
    }
    case "send_body_and_path": {
      const pathId = targetCtx.pathChannelId;
      if (pathId && pathId !== "resolve" && !scope.cloudChannelIds.has(pathId)) {
        return denyScope("target channel ID is outside voucher writeScope");
      }
      if (!refAllowed(targetCtx.bodyChannelRef, scope.cloudChannelRefs)) {
        return denyScope("target channel is outside voucher writeScope");
      }
      for (const qRef of [...(targetCtx.queryRefs ?? []), ...(targetCtx.queryTargetRefs ?? [])]) {
        if (!refAllowed(qRef, scope.cloudChannelRefs)) {
          return denyScope("query channel ref is outside voucher writeScope");
        }
      }
      for (const qId of targetCtx.queryChannelIds ?? []) {
        if (!scope.cloudChannelIds.has(qId.trim())) {
          return denyScope("query channel ID is outside voucher writeScope");
        }
      }
      return { allowed: true };
    }
    case "upload_target_or_unscoped": {
      const pathId = targetCtx.pathChannelId;
      const hasExplicitPath = Boolean(pathId && pathId !== "resolve");
      const queryTargetRefs = targetCtx.queryTargetRefs ?? [];
      const queryChannelIds = targetCtx.queryChannelIds ?? [];
      const hasExplicitQuery = queryTargetRefs.length > 0 || queryChannelIds.length > 0;
      if (hasExplicitPath || hasExplicitQuery) {
        if (hasExplicitPath && !scope.cloudChannelIds.has(pathId!)) {
          return denyScope("upload target channel ID is outside voucher writeScope");
        }
        for (const qRef of queryTargetRefs) {
          if (!refAllowed(qRef, scope.cloudChannelRefs)) {
            return denyScope("upload target channel ref is outside voucher writeScope");
          }
        }
        for (const qId of queryChannelIds) {
          if (!scope.cloudChannelIds.has(qId.trim())) {
            return denyScope("upload target channel ID is outside voucher writeScope");
          }
        }
        return { allowed: true };
      }
      if (policy.capabilities.has("artifact:write") || scope.cloudChannelIds.size > 0) {
        return { allowed: true };
      }
      return denyScope("unscoped upload requires artifact:write or a bound cloud channel");
    }
    case "body_channel_ref": {
      if (targetCtx.pathMessageId && targetCtx.pathMessageId !== "resolve") {
        return denyScope("direct message ID property mutations are outside voucher writeScope");
      }
      if (!refAllowed(targetCtx.bodyChannelRef, scope.cloudChannelRefs)) {
        return denyScope("message property target channel is outside voucher writeScope");
      }
      for (const qRef of [...(targetCtx.queryRefs ?? []), ...(targetCtx.queryTargetRefs ?? [])]) {
        if (!refAllowed(qRef, scope.cloudChannelRefs)) {
          return denyScope("query ref is outside voucher writeScope");
        }
      }
      return { allowed: true };
    }
    case "query_ref": {
      const refs = targetCtx.queryRefs ?? [];
      if (refs.length === 0 || !refs.every((r) => refAllowed(r, scope.cloudChannelRefs))) {
        return denyScope("channel rename target is outside voucher writeScope");
      }
      return { allowed: true };
    }
    case "body_source_msg_ref": {
      const sourceRef = targetCtx.bodySourceRef;
      const channelRef = sourceRef ? extractChannelRefFromMessageRef(sourceRef) : null;
      if (!channelRef || !scope.cloudChannelRefs.has(channelRef)) {
        return denyScope("schedule source message channel is outside voucher writeScope");
      }
      return { allowed: true };
    }
    case "schedule_item_guard": {
      if (targetCtx.scheduleItemReadFailed) {
        return denyScope("unable to verify schedule event channel scope");
      }
      const sourceChannelId = targetCtx.scheduleItemSourceChannelId?.trim();
      if (!sourceChannelId || !scope.cloudChannelIds.has(sourceChannelId)) {
        return denyScope("schedule event belongs to a channel outside voucher writeScope");
      }
      if (targetCtx.scheduleItemNewSourceRef !== undefined) {
        const nextChannelRef = targetCtx.scheduleItemNewSourceRef
          ? extractChannelRefFromMessageRef(targetCtx.scheduleItemNewSourceRef)
          : null;
        if (!nextChannelRef || !scope.cloudChannelRefs.has(nextChannelRef)) {
          return denyScope("updated schedule source message channel is outside voucher writeScope");
        }
      }
      return { allowed: true };
    }
    case "ack_cursors_body": {
      if (scope.cloudChannelIds.size === 0 && scope.cloudChannelRefs.size === 0) {
        return denyScope("inbox ack is outside voucher writeScope");
      }
      const cursors = targetCtx.ackCursors;
      if (!Array.isArray(cursors) || cursors.length === 0) {
        return denyScope("inbox ack requires a non-empty cursors array within voucher writeScope");
      }
      for (const entry of cursors) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          return denyScope("inbox ack cursor entry is invalid");
        }
        const rec = entry as Record<string, unknown>;
        const rawChannel = typeof rec.channel === "string" ? rec.channel.trim() : "";
        if (!rawChannel || isLocalRef(rawChannel) || !refAllowed(rawChannel, scope.cloudChannelRefs)) {
          return denyScope("inbox ack cursor channel is outside voucher writeScope");
        }
        if (rec.channelId !== undefined && rec.channelId !== null) {
          if (typeof rec.channelId !== "string" || !scope.cloudChannelIds.has(rec.channelId.trim())) {
            return denyScope("inbox ack cursor channelId is outside voucher writeScope");
          }
        }
      }
      return { allowed: true };
    }
    default:
      return assertNever(matched.scopeTargetKind);
  }
}

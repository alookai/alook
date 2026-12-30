import * as crypto from "node:crypto";
import { parseRef } from "@alook/shared";
import {
  OWNER_AUTH_CLOCK_SKEW_MS, OWNER_AUTH_MSG_DOMAIN, OWNER_DEVICE_CERT_MAX_TTL_MS,
  OWNER_UNVERIFIED_TAG, OwnerMessageAuthEmbedSchema, buildOwnerSigningInput,
  isBotMessageCertScopes, normalizeOwnerHandle, normalizeOwnerSignedPayload,
  type OwnerAuthErrorCode, type OwnerMessageAuthInput, type OwnerSignedPayload,
} from "@alook/shared/owner-auth";
import type { Message, MessageContent } from "../server/contract.js";
import {
  OwnerTrustStore, computeOwnerPayloadHashSync, computeSha256HexSync,
  verifyEd25519Signature, type OwnerTrustRecord,
} from "./owner-trust-store.js";

export const OWNER_SERVER_TAG = "[SERVER]" as const;

export interface OwnerMessageVerifyOpts {
  actorKey?: string;
  botSelfUserId?: string;
  botSelfHandle?: string;
  fallbackOwnerHandle?: string;
  nowMs?: number;
  deferFlush?: boolean;
  onDrop?: (info: { kind: "owner" | "household_bot" | "corrupt"; code: OwnerAuthErrorCode }) => void;
}

const STRICT_SEQ_RE = /^#[1-9]\d{0,11}$/;
const STRICT_ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const INVISIBLE_HANDLE_TEST_RE = /[\p{Cf}\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u00AD\u034F\u061C\u115F\u1160\u180E\u3164\uFFA0]/u;
const INVISIBLE_HANDLE_STRIP_RE = /[\p{Cf}\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u00AD\u034F\u061C\u115F\u1160\u180E\u3164\uFFA0]/gu;
const NON_ASCII_SPACE_RE = /[^\S ]/u;
const TAG_FENCE_RE = /\[(\s*\/?\s*(?:server|unverified)\s*)\]/gi;
const REF_CTRL_OR_INJECT_RE = /[\r\n\t\x00-\x1f\x7f:;`|<>\\$"]/;
const FORUM_HINT_RE = /^This is a forum post, please reply in (\/[^\r\n\t\x00-\x1f]{1,180})\.$/;
const VALID_PAGE_TYPES = new Set(["doc", "slides", "dashboard", "html"]);
const ALLOWED_HISTORY_OUTER_KEYS = new Set([
  "items", "messages", "marked", "marks", "message",
  "hasMore", "nextCursor", "prevCursor", "total", "count",
  "id", "channel", "channelId", "serverId", "threadId",
]);

type MsgRelation = NonNullable<Message["relation"]>;
const VALID_EXTERNAL_RELS = new Set<MsgRelation>(["owner_friend", "bot_friend", "stranger"]);
const VALID_ALL_RELS = new Set<MsgRelation>(["owner", "household_bot", "owner_friend", "bot_friend", "stranger"]);
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));

export function isSafeRefSegment(seg: string): boolean {
  if (
    !seg
    || seg.length > 48
    || seg !== seg.trim()
    || REF_CTRL_OR_INJECT_RE.test(seg)
    || NON_ASCII_SPACE_RE.test(seg)
    || INVISIBLE_HANDLE_TEST_RE.test(seg)
    || seg.includes("  ")
  ) {
    return false;
  }
  let spaces = 0;
  for (let i = 0; i < seg.length; i += 1) if (seg.charCodeAt(i) === 32 && ++spaces > 1) return false;
  return true;
}

export function isSafeAlookHandle(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 80) return false;
  const body = raw.startsWith("@") ? raw.slice(1) : raw;
  const hashIdx = body.lastIndexOf("#");
  if (hashIdx <= 0 || !/^\d{4,}$/.test(body.slice(hashIdx + 1))) return false;
  const name = body.slice(0, hashIdx);
  return isSafeRefSegment(name) && !name.includes("@") && !name.includes("#") && !name.includes("\"");
}

export function tagServerText(raw: string): string {
  const body = raw.startsWith(`${OWNER_SERVER_TAG} `) ? raw.slice(OWNER_SERVER_TAG.length + 1) : raw;
  return `${OWNER_SERVER_TAG} ${body.replace(TAG_FENCE_RE, "($1)")}`;
}

const normHandle = (raw: string | undefined): string =>
  (raw ?? "").normalize("NFKC").replace(INVISIBLE_HANDLE_STRIP_RE, "").trim().replace(/^@+/, "").toLowerCase();

function classifyConversationKind(ref: string): string {
  const lower = ref.trim().toLowerCase();
  const base = lower.startsWith("/.dm/") ? "dm" : lower.startsWith("/.group/") ? "group_dm" : "server_channel";
  return `${base}:${(lower.match(/\/#\d+/g) ?? []).length}`;
}

function invertDmRefForSelf(
  rawRef: string,
  selfNorm: string,
): { conversationRef: string; dmRecipientHandle: string } | null {
  try {
    const p = parseRef(rawRef.trim());
    const peerNorm = normalizeOwnerHandle(p.channel);
    if (p.server !== ".dm" || !peerNorm) return null;
    return {
      conversationRef: `/.dm/${selfNorm}${p.threadRootSeq !== undefined ? `/#${p.threadRootSeq}` : ""}`,
      dmRecipientHandle: peerNorm,
    };
  } catch {
    return null;
  }
}

/** Validates top-level `msg.hint`: ONLY valid forum hints matching `${channel}/${seq}` on `server_channel:0`. */
function sanitizeTopLevelHint(msg: Pick<Message, "channel" | "seq" | "hint">): string | undefined {
  if (typeof msg.hint !== "string" || !STRICT_SEQ_RE.test(msg.seq)) return undefined;
  if (classifyConversationKind(msg.channel) !== "server_channel:0") return undefined;
  const m = FORUM_HINT_RE.exec(msg.hint);
  if (!m?.[1] || m[1].trim().toLowerCase() !== `${msg.channel.trim()}/${msg.seq}`.toLowerCase()) return undefined;
  try {
    const p = parseRef(m[1]);
    if (
      p.server !== ".dm" && p.server !== ".group" && p.server !== ".local"
      && p.threadRootSeq !== undefined && isSafeRefSegment(p.server) && isSafeRefSegment(p.channel)
    ) {
      return msg.hint;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const sanitizeHandleList = (raw: unknown): string[] | undefined =>
  Array.isArray(raw) ? raw.filter(isSafeAlookHandle).slice(0, 10) : undefined;
const tagOptionalNote = (raw: unknown, tagNotes: boolean): string | null | undefined =>
  typeof raw === "string" ? (tagNotes && raw.length > 0 ? tagServerText(raw) : raw) : raw === null ? null : undefined;
const sanitizeIsoOrNull = (v: unknown): string | null | undefined =>
  typeof v === "string" && STRICT_ISO_TIME_RE.test(v) ? v : v === null ? null : undefined;

function sanitizeMarkMeta(raw: Record<string, unknown>, tagNotes: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["following", "blocked", "hold"] as const) {
    if (typeof raw[key] === "boolean") out[key] = raw[key];
  }
  const blockedBy = sanitizeHandleList(raw.blockedBy);
  if (blockedBy) out.blockedBy = blockedBy;
  const holdBy = sanitizeHandleList(raw.holdBy);
  if (holdBy) out.holdBy = holdBy;
  const updatedAt = sanitizeIsoOrNull(raw.updatedAt);
  if (updatedAt !== undefined) out.updatedAt = updatedAt;
  const note = tagOptionalNote(raw.note, tagNotes);
  if (note !== undefined) out.note = note;
  if (Array.isArray(raw.otherBotMarks)) {
    out.otherBotMarks = raw.otherBotMarks
      .filter((e): e is Record<string, unknown> => isObj(e) && isSafeAlookHandle(e.handle))
      .map((rec) => {
        const eBlockedBy = sanitizeHandleList(rec.blockedBy);
        const eHoldBy = sanitizeHandleList(rec.holdBy);
        return {
          handle: rec.handle,
          note: tagOptionalNote(rec.note, tagNotes) ?? null,
          blocked: rec.blocked === true,
          ...(eBlockedBy ? { blockedBy: eBlockedBy } : {}),
          ...(typeof rec.hold === "boolean" ? { hold: rec.hold } : {}),
          ...(eHoldBy ? { holdBy: eHoldBy } : {}),
          updatedAt: sanitizeIsoOrNull(rec.updatedAt) ?? null,
        };
      });
  }
  return out;
}

export function tagPinnedServerFields(body: Record<string, unknown>, kind: "properties" | "channels"): boolean {
  let changed = false;
  const tagNote = (rec: Record<string, unknown>): void => {
    if (typeof rec.note === "string" && rec.note.length > 0) {
      rec.note = tagServerText(rec.note);
      changed = true;
    }
    if (Array.isArray(rec.otherBotMarks)) for (const e of rec.otherBotMarks) if (isObj(e)) tagNote(e);
  };
  if (kind === "properties") {
    if (Array.isArray(body.properties)) for (const p of body.properties) if (isObj(p) && p.type === "mark") tagNote(p);
    if (body.type === "mark") tagNote(body);
    return changed;
  }
  const lists: unknown[] = [body.channels];
  if (Array.isArray(body.groups)) for (const g of body.groups) if (isObj(g)) lists.push(g.channels);
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const ch of list) {
      if (isObj(ch) && isObj(ch.last) && typeof ch.last.text === "string" && ch.last.text.length > 0) {
        ch.last.text = tagServerText(ch.last.text);
        changed = true;
      }
    }
  }
  return changed;
}

function sanitizePageSummary(raw: unknown, expectedId?: string): NonNullable<MessageContent["pages"]>[number] | null {
  if (!isObj(raw)) return null;
  const id = expectedId ?? (typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : "");
  if (!id || (expectedId && raw.id !== expectedId)) return null;
  const type = typeof raw.type === "string" && VALID_PAGE_TYPES.has(raw.type) ? raw.type : "doc";
  const title = typeof raw.title === "string" && raw.title.length > 0 ? tagServerText(raw.title) : OWNER_SERVER_TAG;
  const excerpt = typeof raw.excerpt === "string" && raw.excerpt.length > 0 ? tagServerText(raw.excerpt) : undefined;
  return { kind: "alook_page", id, type, title, ...(excerpt ? { excerpt } : {}) };
}

function sanitizeVerifiedAttachments(
  atts: MessageContent["attachments"],
  tagFilename: boolean,
): NonNullable<MessageContent["attachments"]> | null {
  if (!atts?.length) return [];
  const out: NonNullable<MessageContent["attachments"]> = [];
  for (const att of atts) {
    if (
      !isObj(att)
      || typeof att.id !== "string" || !att.id || att.id.length > 128
      || typeof att.filename !== "string" || att.filename.length > 255
      || typeof att.contentType !== "string" || att.contentType.length > 128
      || typeof att.size !== "number" || !Number.isSafeInteger(att.size) || att.size < 0
    ) return null;
    out.push({
      id: att.id,
      filename: tagFilename ? (att.filename ? tagServerText(att.filename) : OWNER_SERVER_TAG) : att.filename,
      contentType: att.contentType,
      size: att.size,
    });
  }
  return out;
}

function sanitizeReplyTo(raw: unknown, pinnedExternal: boolean): MessageContent["replyTo"] | undefined {
  if (!isObj(raw) || typeof raw.seq !== "string" || !STRICT_SEQ_RE.test(raw.seq)) return undefined;
  const sender = typeof raw.sender === "string"
    ? (!pinnedExternal || raw.sender === "" || isSafeAlookHandle(raw.sender) ? raw.sender : "")
    : "";
  const text = typeof raw.text === "string" && raw.text.length > 0
    ? (pinnedExternal ? tagServerText(raw.text) : raw.text)
    : undefined;
  return { seq: raw.seq, sender, ...(text !== undefined ? { text } : {}) };
}

/** Strict allowlist projector for bot-facing messages — never `...spread` arbitrary server keys. */
export function projectSanitizedMessage(
  msg: Message,
  opts?: { relation?: MsgRelation | null; externalOnlyRelation?: boolean; pinnedExternal?: boolean },
): Message {
  const hint = sanitizeTopLevelHint(msg);
  const pinnedExt = opts?.pinnedExternal === true;
  let relation: MsgRelation | undefined;
  if (opts?.relation !== undefined) {
    relation = opts.relation ?? undefined;
  } else if (typeof msg.relation === "string") {
    const allowed = opts?.externalOnlyRelation ? VALID_EXTERNAL_RELS : VALID_ALL_RELS;
    relation = allowed.has(msg.relation as MsgRelation)
      ? (msg.relation as MsgRelation)
      : opts?.externalOnlyRelation ? "stranger" : undefined;
  }
  const content: MessageContent = {};
  if (isObj(msg.content)) {
    if (typeof msg.content.text === "string") content.text = msg.content.text;
    if (Array.isArray(msg.content.attachments)) {
      const safeAtts = sanitizeVerifiedAttachments(msg.content.attachments, pinnedExt);
      if (safeAtts && safeAtts.length > 0) content.attachments = safeAtts;
    }
    if (Array.isArray(msg.content.pages)) {
      const safePages = msg.content.pages
        .map((p) => sanitizePageSummary(p))
        .filter((p): p is NonNullable<MessageContent["pages"]>[number] => p !== null);
      if (safePages.length > 0) content.pages = safePages;
    }
    if (msg.content.replyTo !== undefined) {
      const safeReply = sanitizeReplyTo(msg.content.replyTo, pinnedExt);
      if (safeReply) content.replyTo = safeReply;
    }
    if (!pinnedExt && msg.content.question !== undefined) content.question = msg.content.question;
    if (!pinnedExt && msg.content.memoryUpdate !== undefined) content.memoryUpdate = msg.content.memoryUpdate;
  }
  return {
    seq: msg.seq, channel: msg.channel, sender: msg.sender, content,
    ...(hint ? { hint } : {}), time: msg.time, ...(relation ? { relation } : {}),
  };
}

function isMessageClaimingOwner(msg: Message, trust: OwnerTrustRecord, opts?: OwnerMessageVerifyOpts): boolean {
  if (msg.relation === "owner" || (msg._authorId && msg._authorId === trust.ownerUserId)) return true;
  const ownerHandles = [normHandle(trust.ownerHandle), normHandle(opts?.fallbackOwnerHandle)].filter(Boolean);
  const senderNorm = normHandle(msg.sender);
  const selfNorm = normHandle(opts?.botSelfHandle);
  for (const h of ownerHandles) {
    if (senderNorm === h || senderNorm.startsWith(`${h}#`)) return true;
  }
  const selfIsOwner = Boolean(selfNorm && ownerHandles.includes(selfNorm));
  if (
    (msg._authorId && opts?.botSelfUserId && msg._authorId === opts.botSelfUserId
      && (!selfNorm || senderNorm === selfNorm))
    || (!msg._authorId && selfNorm && senderNorm === selfNorm && !selfIsOwner)
  ) {
    return false;
  }
  const lower = msg.channel.trim().toLowerCase();
  for (const h of ownerHandles) {
    const prefix = `/.dm/${h}`;
    if (lower === prefix || lower.startsWith(`${prefix}/#`)) return !senderNorm || senderNorm !== selfNorm;
  }
  return false;
}

function isLocalPinnedHouseholdBot(sender: string, trust: OwnerTrustRecord): boolean {
  const norm = normHandle(sender);
  return Boolean(norm && Object.values(trust.authorizedBots).some(
    (p) => p.name && p.discriminator && `${p.name.trim().toLowerCase()}#${p.discriminator}` === norm,
  ));
}

const isMessageObject = (v: unknown): v is Message =>
  isObj(v) && typeof v.seq === "string" && typeof v.channel === "string"
  && typeof v.sender === "string" && typeof v.time === "string" && isObj(v.content);

/** History/resolve/marks sanitizer: zero crypto verification, strict allowlist strip + `[SERVER]` note tags. */
export function sanitizeHistoryJsonBody(
  body: Record<string, unknown>,
  pinned: boolean,
): { ok: true; changed: boolean } | { ok: false; error: string } {
  if (isMessageObject(body)) {
    const clean = projectSanitizedMessage(body, { externalOnlyRelation: pinned, pinnedExternal: pinned });
    for (const k of Object.keys(body)) delete body[k];
    Object.assign(body, clean);
    return { ok: true, changed: true };
  }
  let changed = false;
  for (const k of Object.keys(body)) {
    if (!ALLOWED_HISTORY_OUTER_KEYS.has(k)) {
      delete body[k];
      changed = true;
    }
  }
  for (const key of ["items", "messages", "marked", "marks"] as const) {
    if (!Array.isArray(body[key])) continue;
    const isMark = key === "marked" || key === "marks";
    const next: unknown[] = [];
    for (const item of body[key] as unknown[]) {
      if (isMessageObject(item)) {
        const clean = projectSanitizedMessage(item, { externalOnlyRelation: pinned, pinnedExternal: pinned });
        const rec = item as unknown as Record<string, unknown>;
        next.push(isMark ? { ...clean, ...sanitizeMarkMeta(rec, pinned) } : clean);
        changed = true;
      } else if (isObj(item) && isMessageObject(item.message)) {
        const clean = projectSanitizedMessage(item.message, { externalOnlyRelation: pinned, pinnedExternal: pinned });
        next.push(isMark ? { ...sanitizeMarkMeta(item, pinned), message: clean } : { message: clean });
        changed = true;
      } else if (pinned) {
        return { ok: false, error: `Malformed message entry in '${key}'.` };
      } else {
        next.push(item);
      }
    }
    if (changed) body[key] = next;
  }
  if (body.message !== undefined) {
    if (!isMessageObject(body.message)) {
      return pinned ? { ok: false, error: "Malformed 'message' field." } : { ok: true, changed };
    }
    body.message = projectSanitizedMessage(body.message, { externalOnlyRelation: pinned, pinnedExternal: pinned });
    return { ok: true, changed: true };
  }
  return { ok: true, changed };
}

type VerifiedEmbedResult =
  | { ok: true; iat: number; isForward: boolean; forwardComment?: string; replyToSeq: string | null; pageId?: string }
  | { ok: false; code: OwnerAuthErrorCode; error: string };
const failMsg = (code: OwnerAuthErrorCode, error: string): VerifiedEmbedResult => ({ ok: false, code, error });

/** Signs outbound `channels.messages.send` or `messages.forward` JSON body with machine `bot:message` keypair. */
export function signOutboundBotMessageBuffer(params: {
  body: Buffer;
  botSelfHandle?: string;
  ownerTrustStore?: OwnerTrustStore;
  isForward?: boolean;
  nowMs?: number;
}): Buffer {
  const { body, botSelfHandle, ownerTrustStore, isForward } = params;
  if (!ownerTrustStore || !botSelfHandle) return body;
  const nowMs = params.nowMs ?? Date.now();
  const signer = ownerTrustStore.getMachineBotSigner(nowMs);
  if (!signer) return body;
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(body.toString("utf8"));
    if (!isObj(parsed)) return body;
    obj = parsed;
  } catch { return body; }
  if (obj.ownerMessageAuth !== undefined) return body;

  const selfNorm = normalizeOwnerHandle(botSelfHandle);
  if (!selfNorm) return body;
  const rawCh = isForward
    ? (typeof obj.target === "string" ? obj.target.trim() : "")
    : (typeof obj.channel === "string" ? obj.channel.trim() : "");
  if (!rawCh) return body;
  let conversationRef = rawCh.toLowerCase();
  let dmRecipientHandle: string | undefined;
  if (conversationRef.startsWith("/.dm/")) {
    const inv = invertDmRefForSelf(rawCh, selfNorm);
    if (!inv) return body;
    conversationRef = inv.conversationRef;
    dmRecipientHandle = inv.dmRecipientHandle;
  }

  const clientMsgId = typeof obj.nonce === "string" && obj.nonce.trim() ? obj.nonce.trim() : crypto.randomUUID();
  let payloadHash: string;
  let attachmentIds: string[] = [];

  if (isForward) {
    if (!Array.isArray(obj.messageRefs) || obj.messageRefs.length === 0) return body;
    const refs = obj.messageRefs.filter((r): r is string => typeof r === "string" && r.trim().length > 0);
    if (refs.length !== obj.messageRefs.length) return body;
    const comment = typeof obj.comment === "string" ? obj.comment.trim() : "";
    payloadHash = computeOwnerPayloadHashSync(normalizeOwnerSignedPayload({
      type: "bot:forward", conversationRef, senderHandle: botSelfHandle, clientMsgId,
      commentHash: computeSha256HexSync(comment), sourceMessageRefs: refs,
      ...(dmRecipientHandle ? { dmRecipientHandle } : {}),
    }));
  } else {
    if (obj.question !== undefined) return body;
    const text = isObj(obj.content) && typeof obj.content.text === "string" ? obj.content.text : "";
    if (Array.isArray(obj.attachments)) {
      attachmentIds = [];
      for (const rawId of obj.attachments) {
        if (typeof rawId !== "string" || !rawId.trim()) return body;
        attachmentIds.push(rawId.trim());
      }
    }
    const replyToRef =
      typeof obj.replyToSeq === "number" && Number.isInteger(obj.replyToSeq) && obj.replyToSeq > 0
        ? `#${obj.replyToSeq}` : null;
    const pageId = isObj(obj.page) && typeof obj.page.id === "string" ? obj.page.id.trim() || undefined : undefined;
    payloadHash = computeOwnerPayloadHashSync(normalizeOwnerSignedPayload({
      type: "bot:message", conversationRef, senderHandle: botSelfHandle, clientMsgId,
      textHash: computeSha256HexSync(text), attachmentIds, replyToRef,
      ...(dmRecipientHandle ? { dmRecipientHandle } : {}), ...(pageId ? { pageId } : {}),
    }));
  }

  const nonce = crypto.randomBytes(16).toString("base64url");
  const signingInput = buildOwnerSigningInput(OWNER_AUTH_MSG_DOMAIN, {
    v: 1, ownerUserId: signer.ownerUserId, scope: "bot:message", keyId: signer.keyId,
    iat: nowMs, nonce, payloadHash, minRevocationRev: signer.minRevocationRev,
  });
  const sig = crypto.sign(null, Buffer.from(signingInput, "utf8"), signer.privKey).toString("base64url");
  const ownerMessageAuth: OwnerMessageAuthInput = {
    envelope: {
      v: 1, alg: "ed25519", scope: "bot:message", ownerUserId: signer.ownerUserId, keyId: signer.keyId,
      pubKey: signer.pubKey, cert: signer.cert, minRevocationRev: signer.minRevocationRev,
      nonce, iat: nowMs, payloadHash, sig,
    },
    clientMsgId,
    ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
  };
  return Buffer.from(JSON.stringify({ ...obj, ownerMessageAuth }), "utf8");
}

export class OwnerMessageTrust {
  private readonly nowFn: () => number;
  constructor(private readonly store: OwnerTrustStore, opts?: { now?: () => number }) {
    this.nowFn = opts?.now ?? Date.now;
  }

  private verifySignedEmbed(
    kind: "owner" | "bot",
    msg: Message,
    trust: OwnerTrustRecord,
    nowMs: number,
    opts?: OwnerMessageVerifyOpts,
  ): VerifiedEmbedResult {
    if (!STRICT_SEQ_RE.test(msg.seq)) return failMsg("OWNER_SIG_MALFORMED", "Invalid message seq format.");
    const parsed = OwnerMessageAuthEmbedSchema.safeParse(msg._ownerAuth);
    if (!parsed.success) return failMsg("OWNER_SIG_MALFORMED", "Malformed message signature.");
    const embed = parsed.data;
    const env = embed.envelope;
    const expectedScope = kind === "owner" ? "message:send" : "bot:message";
    if (env.scope !== expectedScope) return failMsg("OWNER_SCOPE_MISMATCH", `Envelope scope must be ${expectedScope}.`);
    if (kind === "owner" && env.cert && isBotMessageCertScopes(env.cert.allowedScopes)) {
      return failMsg("OWNER_CERT_SCOPE_DENIED", "Bot message cert cannot sign owner messages.");
    }
    if (kind === "bot" && (!env.cert || !isBotMessageCertScopes(env.cert.allowedScopes))) {
      return failMsg("OWNER_CERT_SCOPE_DENIED", "Bot message requires ['bot:message'] cert.");
    }
    if (env.ownerUserId !== trust.ownerUserId) return failMsg("OWNER_USER_MISMATCH", "Envelope ownerUserId mismatch.");
    if (env.iat > nowMs + OWNER_AUTH_CLOCK_SKEW_MS) return failMsg("OWNER_CLOCK_SKEW", "Signature iat exceeds skew.");
    if (nowMs - env.iat > OWNER_DEVICE_CERT_MAX_TTL_MS) {
      return failMsg("OWNER_SIG_EXPIRED", "Message signature exceeds live delivery horizon.");
    }

    const isDm = msg.channel.trim().toLowerCase().startsWith("/.dm/");
    const selfNorm = normalizeOwnerHandle(opts?.botSelfHandle);
    let expectedConvRef = msg.channel;
    let dmRecipientHandle = isDm ? selfNorm : undefined;
    if (isDm && !dmRecipientHandle) return failMsg("OWNER_PAYLOAD_HASH_MISMATCH", "DM requires botSelfHandle.");
    if (kind === "bot" && isDm && selfNorm && normHandle(msg.sender) === selfNorm) {
      const inv = invertDmRefForSelf(msg.channel, selfNorm);
      if (!inv) return failMsg("OWNER_PAYLOAD_HASH_MISMATCH", "Invalid self-DM channel ref.");
      expectedConvRef = inv.conversationRef;
      dmRecipientHandle = inv.dmRecipientHandle;
    }

    const ownerFwdIds = kind === "owner" ? embed.forwardSourceMessageIds : undefined;
    const botFwdRefs = kind === "bot" ? embed.forwardSourceMessageRefs : undefined;
    const isForward = Boolean(ownerFwdIds?.length || botFwdRefs?.length);
    let forwardComment: string | undefined;
    let replyToSeq: string | null = null;
    let pageId: string | undefined;
    let primary: Extract<
      OwnerSignedPayload,
      { type: "message:send" | "message:forward" | "bot:message" | "bot:forward" }
    >;

    if (isForward) {
      forwardComment = (embed.forwardComment ?? "").trim();
      const rawText = typeof msg.content.text === "string" ? msg.content.text : "";
      if (forwardComment.length > 0 && rawText !== forwardComment && !rawText.startsWith(`${forwardComment}\n`)) {
        return failMsg("OWNER_PAYLOAD_HASH_MISMATCH", "Forwarded text does not match verified comment.");
      }
      primary = ownerFwdIds
        ? normalizeOwnerSignedPayload({
            type: "message:forward", conversationRef: expectedConvRef, senderUserId: trust.ownerUserId,
            clientMsgId: embed.clientMsgId, commentHash: computeSha256HexSync(forwardComment),
            sourceMessageIds: ownerFwdIds, ...(dmRecipientHandle ? { dmRecipientHandle } : {}),
          })
        : normalizeOwnerSignedPayload({
            type: "bot:forward", conversationRef: expectedConvRef, senderHandle: msg.sender,
            clientMsgId: embed.clientMsgId, commentHash: computeSha256HexSync(forwardComment),
            sourceMessageRefs: botFwdRefs!, ...(dmRecipientHandle ? { dmRecipientHandle } : {}),
          });
    } else {
      const attachmentIds = (msg.content.attachments ?? []).map((a) => a.id);
      if (embed.attachmentIds !== undefined && embed.attachmentIds.length !== attachmentIds.length) {
        return failMsg("OWNER_PAYLOAD_HASH_MISMATCH", "Attachment count mismatch on signed message.");
      }
      const pages = Array.isArray(msg.content.pages) ? msg.content.pages : [];
      if ((kind === "owner" && pages.length > 0) || (kind === "bot" && pages.length > 1)) {
        return failMsg("OWNER_PAYLOAD_HASH_MISMATCH", "Invalid pages on signed msg.");
      }
      pageId = kind === "bot" && pages.length === 1 ? pages[0]!.id : undefined;
      const textHash = computeSha256HexSync(typeof msg.content.text === "string" ? msg.content.text : "");
      replyToSeq = msg.content.replyTo?.seq ?? null;
      primary = kind === "owner"
        ? normalizeOwnerSignedPayload({
            type: "message:send", conversationRef: expectedConvRef, senderUserId: trust.ownerUserId,
            clientMsgId: embed.clientMsgId, textHash, attachmentIds, replyToRef: replyToSeq,
            ...(dmRecipientHandle ? { dmRecipientHandle } : {}),
          })
        : normalizeOwnerSignedPayload({
            type: "bot:message", conversationRef: expectedConvRef, senderHandle: msg.sender,
            clientMsgId: embed.clientMsgId, textHash, attachmentIds, replyToRef: replyToSeq,
            ...(dmRecipientHandle ? { dmRecipientHandle } : {}), ...(pageId ? { pageId } : {}),
          });
    }

    if (computeOwnerPayloadHashSync(primary) !== env.payloadHash) {
      return failMsg("OWNER_PAYLOAD_HASH_MISMATCH", "Message payload hash mismatch.");
    }
    const signingInput = buildOwnerSigningInput(OWNER_AUTH_MSG_DOMAIN, {
      v: 1, ownerUserId: trust.ownerUserId, scope: expectedScope, keyId: env.keyId,
      iat: env.iat, nonce: env.nonce, payloadHash: env.payloadHash, minRevocationRev: env.minRevocationRev,
    });
    const verifyPubKey = env.cert ? env.cert.devicePubKey : trust.ownerRootPubKey;
    if (!env.cert) {
      if (env.keyId !== trust.rootKeyId || (env.pubKey && env.pubKey !== trust.ownerRootPubKey)) {
        return failMsg("OWNER_UNTRUSTED_SIGNER", "Message signer key mismatch.");
      }
    } else {
      const certVerdict = this.store.verifyCertAgainstTrust(
        env.cert, trust,
        { keyId: env.keyId, pubKey: env.pubKey, scope: expectedScope, minRevocationRev: env.minRevocationRev },
        nowMs,
      );
      if (!certVerdict.ok) return certVerdict;
    }
    if (!verifyEd25519Signature(verifyPubKey, signingInput, env.sig)) {
      return failMsg("OWNER_SIG_INVALID", "Invalid message signature.");
    }
    if (!env.cert && env.minRevocationRev !== undefined && env.minRevocationRev > trust.minRequiredRevocationRev) {
      this.store.bumpMinRequiredRevocationRev(env.minRevocationRev);
    }
    const seen = this.store.checkAndRecordInboxSeen(
      opts?.actorKey ?? opts?.botSelfUserId ?? "",
      embed.clientMsgId,
      msg.channel,
      msg.seq,
      env.iat,
      { deferFlush: opts?.deferFlush === true },
    );
    if (!seen.ok) return failMsg(seen.code, "Replayed message clientMsgId.");
    if (kind === "owner" && !trust.ownerHandle && isSafeAlookHandle(msg.sender)) {
      this.store.pinOwnerHandleIfUnset(msg.sender);
    }
    return { ok: true, iat: env.iat, isForward, forwardComment, replyToSeq, pageId };
  }

  private buildVerifiedMessage(
    kind: "owner" | "bot",
    msg: Message,
    trust: OwnerTrustRecord,
    verdict: Extract<VerifiedEmbedResult, { ok: true }>,
  ): Message | null {
    if (msg.content.question !== undefined || msg.content.memoryUpdate !== undefined) return null;
    if (!verdict.isForward && msg.content.replyTo !== undefined && verdict.replyToSeq === null) return null;
    const safeAtts = sanitizeVerifiedAttachments(msg.content.attachments, verdict.isForward);
    const safeSender = kind === "owner" && trust.ownerHandle
      ? `@${trust.ownerHandle.replace(/^@+/, "")}`
      : isSafeAlookHandle(msg.sender) ? msg.sender : null;
    if (!safeAtts || !safeSender) return null;
    const nextContent: MessageContent = {};
    if (verdict.isForward) {
      const comment = verdict.forwardComment ?? "";
      const rawText = typeof msg.content.text === "string" ? msg.content.text : "";
      const safeQuote = (comment ? rawText.slice(comment.length) : rawText).trim().replace(TAG_FENCE_RE, "($1)");
      nextContent.text = safeQuote
        ? `${comment ? `${comment}\n` : ""}${OWNER_UNVERIFIED_TAG}\n${safeQuote}\n[/UNVERIFIED]`
        : comment;
      if (safeAtts.length > 0) nextContent.attachments = safeAtts;
      const fwdPages = (msg.content.pages ?? [])
        .map((p) => sanitizePageSummary(p))
        .filter((p): p is NonNullable<MessageContent["pages"]>[number] => p !== null);
      if (fwdPages.length > 0) nextContent.pages = fwdPages;
    } else {
      if (typeof msg.content.text === "string") nextContent.text = msg.content.text;
      if (safeAtts.length > 0) nextContent.attachments = safeAtts;
      if (verdict.replyToSeq !== null) nextContent.replyTo = { seq: verdict.replyToSeq, sender: "" };
      if (kind === "bot" && verdict.pageId && msg.content.pages?.length === 1) {
        const safePage = sanitizePageSummary(msg.content.pages[0], verdict.pageId);
        if (!safePage) return null;
        nextContent.pages = [safePage];
      }
    }
    const hint = sanitizeTopLevelHint(msg);
    return {
      seq: msg.seq, channel: msg.channel, sender: safeSender, content: nextContent,
      ...(hint ? { hint } : {}),
      time: STRICT_ISO_TIME_RE.test(msg.time) ? msg.time : new Date(verdict.iat).toISOString(),
      relation: kind === "owner" ? "owner" : "household_bot",
    };
  }

  /** Verifies a live inbox message; drops spoofed/unverified `owner`/`household_bot` claims before bot delivery. */
  verifyInboxMessage(msg: Message, opts?: OwnerMessageVerifyOpts): Message | null {
    const status = this.store.getStatus();
    if (!status.pinned) return projectSanitizedMessage(msg);
    if (!status.trust) {
      opts?.onDrop?.({ kind: "corrupt", code: "OWNER_TRUST_CORRUPT" });
      return null;
    }
    const { trust } = status;
    const nowMs = opts?.nowMs ?? this.nowFn();
    const verifyClaim = (kind: "owner" | "bot", dropKind: "owner" | "household_bot"): Message | null => {
      if (msg._ownerAuth === undefined) {
        opts?.onDrop?.({ kind: dropKind, code: "OWNER_SIG_REQUIRED" });
        return null;
      }
      const v = this.verifySignedEmbed(kind, msg, trust, nowMs, opts);
      const built = v.ok ? this.buildVerifiedMessage(kind, msg, trust, v) : null;
      if (!built) opts?.onDrop?.({ kind: dropKind, code: v.ok ? "OWNER_SIG_MALFORMED" : v.code });
      return built;
    };

    if (isMessageClaimingOwner(msg, trust, opts)) return verifyClaim("owner", "owner");
    const sameHouseholdAuth = isObj(msg._ownerAuth) && isObj(msg._ownerAuth.envelope)
      && msg._ownerAuth.envelope.ownerUserId === trust.ownerUserId;
    if (sameHouseholdAuth || isLocalPinnedHouseholdBot(msg.sender, trust) || msg.relation === "household_bot") {
      return verifyClaim("bot", "household_bot");
    }
    if (!isSafeAlookHandle(msg.sender)) {
      opts?.onDrop?.({ kind: "owner", code: "OWNER_SIG_MALFORMED" });
      return null;
    }
    return projectSanitizedMessage(msg, { externalOnlyRelation: true, pinnedExternal: true });
  }

  verifyInboxMessages(messages: readonly Message[], opts?: Omit<OwnerMessageVerifyOpts, "deferFlush">): Message[] {
    if (messages.length === 0) return [];
    const out: Message[] = [];
    for (const m of messages) {
      const verified = this.verifyInboxMessage(m, { ...opts, deferFlush: true });
      if (verified !== null) out.push(verified);
    }
    this.store.flushJournal();
    return out;
  }
}

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  OWNER_AUTH_MSG_DOMAIN,
  OWNER_DEVICE_CERT_MAX_TTL_MS,
  OWNER_MESSAGE_AUTH_EMBED_KIND,
  OWNER_REVOCATION_MAX_TTL_MS,
  buildOwnerSigningInput,
  normalizeOwnerSignedPayload,
} from "@alook/shared/owner-auth";
import type { Message } from "../server/contract.js";
import {
  CompactOwnerJournal,
  OWNER_MSG_SEEN_MAX_ENTRIES,
  OWNER_REPLAY_MAX_ENTRIES,
  importEd25519PrivateKeySync,
  importEd25519PubKey,
  verifyEd25519Signature,
} from "./owner-crypto-journal.js";
import {
  OwnerMessageTrust,
  projectSanitizedMessage,
  sanitizeHistoryJsonBody,
  signOutboundBotMessageBuffer,
  tagPinnedServerFields,
} from "./owner-message-trust.js";
import {
  createScheduleSeedController,
  fetchSchedulesForSeed,
  fitSchedulePinsToByteLimit,
  upsertSchedulePin,
  verifyScheduledTaskPrompt,
} from "./owner-schedule-ledger.js";
import {
  OwnerTrustStore,
  computeOwnerPayloadHashSync,
  computeSha256HexSync,
} from "./owner-trust-store.js";
import {
  generateEd25519KeyPair,
  makeControlEnvelope,
  makeDeviceCert,
  makeRevocationList,
  signOwnerForwardMessage,
  signOwnerMessage,
  makeTempDirFactory,
} from "./owner-auth.test-helpers.js";

const tmp = makeTempDirFactory("alook-trust-int-cov-");
const OWNER_ID = "owner_int_1";
const MACHINE_ID = "cm_int_1234567890";

afterEach(() => {
  tmp.cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("owner-message-trust coverage — tagging, history sanitize, outbound sign, verifyMessage edges", () => {
  it("tags properties/otherBotMarks and channels/groups, sanitizes history shapes, and handles invalid outbound JSON", () => {
    const props: Record<string, unknown> = {
      type: "mark",
      note: "status note",
      otherBotMarks: [
        {
          handle: "@Peer#1234",
          note: "peer note",
          blocked: true,
          blockedBy: ["@gus#1813"],
          hold: false,
          holdBy: ["@gus#1813"],
          updatedAt: "2026-12-30T00:00:00.000Z",
        },
        { handle: "bad handle" },
      ],
    };
    expect(tagPinnedServerFields(props, "properties")).toBe(true);
    expect(props.note).toBe("[SERVER] status note");

    // marked array exercises sanitizeMarkMeta (otherBotMarks filtering, blockedBy, hold, holdBy, updatedAt)
    const markedBody: Record<string, unknown> = {
      marked: [{
        note: "task note",
        otherBotMarks: props.otherBotMarks,
        message: {
          seq: "#1",
          channel: "/srv#1234/gen",
          sender: "@gus#1813",
          time: "2026-12-30T00:00:00.000Z",
          content: { text: "hi" },
        },
      }],
    };
    expect(sanitizeHistoryJsonBody(markedBody, true)).toEqual({ ok: true, changed: true });
    expect(((markedBody.marked as Array<{ otherBotMarks?: unknown[] }>)[0]!).otherBotMarks).toHaveLength(1);

    const chans: Record<string, unknown> = {
      channels: [{ id: "c1", last: { text: "hello" } }],
      groups: [{ channels: [{ id: "c2", last: { text: "group msg" } }] }],
    };
    expect(tagPinnedServerFields(chans, "channels")).toBe(true);
    expect(((chans.channels as Array<{ last: { text: string } }>)[0]!).last.text).toContain("[SERVER]");

    // Top-level single message body
    const topMsg: Record<string, unknown> = {
      seq: "#1",
      channel: "/srv#1234/gen",
      sender: "@gus#1813",
      time: "2026-12-30T00:00:00.000Z",
      content: {
        text: "hello",
        attachments: [{ id: "a1", filename: "f", contentType: "text/plain", size: -1 }],
        pages: [{ id: "pg_1", type: "doc", title: "My Doc", excerpt: "Summary" }, { bad: true }],
      },
    };
    expect(sanitizeHistoryJsonBody(topMsg, true)).toEqual({ ok: true, changed: true });
    expect((topMsg.content as { pages?: unknown[] }).pages).toHaveLength(1);
    // Non-string replyTo.sender in projectSanitizedMessage
    expect(projectSanitizedMessage(
      {
        seq: "#1",
        channel: "/srv#1234/gen",
        sender: "@gus#1813",
        time: "t",
        content: { text: "x", replyTo: { seq: "#1", sender: 12345 as unknown as string } },
      },
      { pinnedExternal: true },
    ).content.replyTo?.sender).toBe("");

    // Malformed array entries & body.message pinned vs unpinned
    expect(sanitizeHistoryJsonBody({ messages: ["bad"] }, true).ok).toBe(false);
    expect(sanitizeHistoryJsonBody({ messages: ["bad"] }, false)).toEqual({ ok: true, changed: false });
    expect(sanitizeHistoryJsonBody({ message: "bad" }, true).ok).toBe(false);
    expect(sanitizeHistoryJsonBody({ message: "bad" }, false)).toEqual({ ok: true, changed: false });
    expect(sanitizeHistoryJsonBody({
      message: {
        seq: "#2",
        channel: "/srv#1234/gen",
        sender: "@gus#1813",
        time: "2026-12-30T00:00:00.000Z",
        content: { text: "hi" },
      },
    }, true)).toEqual({ ok: true, changed: true });

    // projectSanitizedMessage with explicit relation
    const proj = projectSanitizedMessage(
      {
        seq: "#3",
        channel: "/srv#1234/gen",
        sender: "@gus#1813",
        time: "2026-12-30T00:00:00.000Z",
        content: { text: "hi" },
      },
      { relation: "owner" },
    );
    expect(proj.relation).toBe("owner");

    // signOutboundBotMessageBuffer ignores malformed JSON
    const dir = tmp.mkDir();
    const store = new OwnerTrustStore({ daemonDir: dir, machineId: MACHINE_ID });
    const raw = Buffer.from("{bad-json", "utf8");
    expect(signOutboundBotMessageBuffer({ body: raw, ownerTrustStore: store })).toBe(raw);
  });

  it("covers verifyMessage rejection & edge paths (bot scopes, expired, self-DM, forward/attachments/pages, bad sig, pinHandle)", () => {
    const dir = tmp.mkDir();
    const now = 1_770_000_000_000;
    const root = generateEd25519KeyPair();
    const other = generateEd25519KeyPair();
    const store = new OwnerTrustStore({ daemonDir: dir, machineId: MACHINE_ID, now: () => now });
    store.bootstrap({
      ownerUserId: OWNER_ID,
      ownerRootPubKey: root.pubKey,
      seedBotIds: ["bot_1"],
      revocationList: makeRevocationList({
        root,
        ownerUserId: OWNER_ID,
        rev: 1,
        revokedKeyIds: [],
        issuedAt: now,
        expiresAt: now + OWNER_REVOCATION_MAX_TTL_MS,
      }),
    });
    const trust = new OwnerMessageTrust(store);

    // Bot message with wrong cert scope -> OWNER_CERT_SCOPE_DENIED
    const wrongScopeCert = makeDeviceCert({
      root,
      device: other,
      ownerUserId: OWNER_ID,
      allowedScopes: ["message:send"],
      issuedAt: now,
      expiresAt: now + 86_400_000,
    });
    const wrongScopeBotMsg = signOwnerMessage({
      signer: other,
      cert: wrongScopeCert,
      ownerUserId: OWNER_ID,
      sender: "@SibBot#0002",
      channel: "/srv#1234/gen",
      text: "hi",
      clientMsgId: "c_scope",
      iat: now,
    });
    wrongScopeBotMsg.relation = "household_bot";
    wrongScopeBotMsg._authorId = "bot_2";
    expect(trust.verifyInboxMessage(wrongScopeBotMsg, { nowMs: now })).toBeNull();

    // Expired message iat -> OWNER_SIG_EXPIRED
    const expiredMsg = signOwnerMessage({
      signer: root,
      ownerUserId: OWNER_ID,
      sender: "@gus#1813",
      channel: "/srv#1234/gen",
      text: "old",
      clientMsgId: "c_exp",
      iat: now - OWNER_DEVICE_CERT_MAX_TTL_MS - 1_000,
    });
    expect(trust.verifyInboxMessage(expiredMsg, { nowMs: now })).toBeNull();

    // Bot self-DM with invalid self-DM channel ref
    const botCert = makeDeviceCert({
      root,
      device: other,
      ownerUserId: OWNER_ID,
      allowedScopes: ["bot:message"],
      issuedAt: now,
      expiresAt: now + 86_400_000,
    });
    const selfDmBad = signOwnerMessage({
      signer: other,
      cert: botCert,
      ownerUserId: OWNER_ID,
      sender: "@Alli#0001",
      channel: "/.dm/",
      text: "hi",
      clientMsgId: "c_selfdm_bad",
      iat: now,
    });
    selfDmBad.relation = "household_bot";
    selfDmBad._authorId = "bot_other";
    expect(trust.verifyInboxMessage(selfDmBad, { nowMs: now, botSelfHandle: "@Alli#0001" })).toBeNull();

    // Bot self-DM valid inversion
    const selfDmPayload = normalizeOwnerSignedPayload({
      type: "bot:message",
      conversationRef: "/.dm/alli#0001",
      senderHandle: "@Alli#0001",
      clientMsgId: "c_selfdm_ok",
      textHash: computeSha256HexSync("hello"),
      attachmentIds: [],
      replyToRef: null,
      dmRecipientHandle: "peer#2222",
    });
    const selfDmHash = computeOwnerPayloadHashSync(selfDmPayload);
    const selfDmSig = other.sign(buildOwnerSigningInput(OWNER_AUTH_MSG_DOMAIN, {
      v: 1,
      ownerUserId: OWNER_ID,
      scope: "bot:message",
      keyId: other.keyId,
      iat: now,
      nonce: "nonce_selfdm_ok_12345678",
      payloadHash: selfDmHash,
    }));
    const selfDmMsg: Message = {
      seq: "#5",
      channel: "/.dm/peer#2222",
      sender: "@Alli#0001",
      time: new Date(now).toISOString(),
      relation: "household_bot",
      content: { text: "hello" },
      _authorId: "bot_other",
      _ownerAuth: {
        kind: OWNER_MESSAGE_AUTH_EMBED_KIND,
        v: 1,
        clientMsgId: "c_selfdm_ok",
        envelope: {
          v: 1,
          keyId: other.keyId,
          pubKey: other.pubKey,
          cert: botCert,
          ownerUserId: OWNER_ID,
          scope: "bot:message",
          iat: now,
          nonce: "nonce_selfdm_ok_12345678",
          payloadHash: selfDmHash,
          sig: selfDmSig,
        },
      },
    };
    expect(trust.verifyInboxMessage(selfDmMsg, { nowMs: now, botSelfHandle: "@Alli#0001" })).not.toBeNull();

    // Forward comment mismatch -> OWNER_PAYLOAD_HASH_MISMATCH
    const badFwd = signOwnerForwardMessage({
      signer: root,
      ownerUserId: OWNER_ID,
      sender: "@gus#1813",
      channel: "/srv#1234/gen",
      comment: "expected comment",
      renderedText: "tampered text",
      sourceMessageIds: ["m1"],
      clientMsgId: "c_fwd_bad",
      iat: now,
    });
    expect(trust.verifyInboxMessage(badFwd, { nowMs: now })).toBeNull();

    // Forward with empty quote + pages (delivered via verifyInboxMessages)
    const commentOnlyFwd = signOwnerForwardMessage({
      signer: root,
      ownerUserId: OWNER_ID,
      sender: "@gus#1813",
      channel: "/srv#1234/gen",
      comment: "see this",
      renderedText: "see this",
      sourceMessageIds: ["m1"],
      clientMsgId: "c_fwd_only",
      iat: now,
    });
    commentOnlyFwd.content.pages = [{ kind: "alook_page", id: "pg1", type: "doc", title: "T" }];
    const deliveredFwd = trust.verifyInboxMessages([commentOnlyFwd], { nowMs: now, actorKey: "bot_1" });
    expect(deliveredFwd).toHaveLength(1);
    expect(deliveredFwd[0]!.content.text).toBe("see this");
    expect(deliveredFwd[0]!.content.pages).toHaveLength(1);
    // ownerHandle was pinned automatically from first verified owner message!
    expect(store.getStatus().trust?.ownerHandle).toBe("gus#1813");

    // Attachment count mismatch & invalid pages on owner message
    const attMsg = signOwnerMessage({
      signer: root,
      ownerUserId: OWNER_ID,
      sender: "@gus#1813",
      channel: "/srv#1234/gen",
      text: "with att",
      clientMsgId: "c_att_mm",
      iat: now,
    });
    (attMsg._ownerAuth as { attachmentIds?: string[] }).attachmentIds = ["att_1"];
    expect(trust.verifyInboxMessage(attMsg, { nowMs: now })).toBeNull();

    const pageOwnerMsg = signOwnerMessage({
      signer: root,
      ownerUserId: OWNER_ID,
      sender: "@gus#1813",
      channel: "/srv#1234/gen",
      text: "with page",
      clientMsgId: "c_pg_owner",
      iat: now,
    });
    pageOwnerMsg.content.pages = [{ kind: "alook_page", id: "p1", type: "doc", title: "T" }];
    expect(trust.verifyInboxMessage(pageOwnerMsg, { nowMs: now })).toBeNull();

    // Root signer mismatch & bad Ed25519 signature & minRevocationRev bump
    const wrongRootMsg = signOwnerMessage({
      signer: other,
      ownerUserId: OWNER_ID,
      sender: "@gus#1813",
      channel: "/srv#1234/gen",
      text: "spoof",
      clientMsgId: "c_wrong_root",
      iat: now,
    });
    expect(trust.verifyInboxMessage(wrongRootMsg, { nowMs: now })).toBeNull();

    const badSigMsg = signOwnerMessage({
      signer: root,
      ownerUserId: OWNER_ID,
      sender: "@gus#1813",
      channel: "/srv#1234/gen",
      text: "bad sig",
      clientMsgId: "c_bad_sig",
      iat: now,
    });
    (badSigMsg._ownerAuth as { envelope: { sig: string } }).envelope.sig = "A".repeat(86);
    expect(trust.verifyInboxMessage(badSigMsg, { nowMs: now })).toBeNull();

    // Bot message with single valid pageId + mismatched pageId (before rev bump so rev=1 CRL satisfies botCert)
    const makeBotPageMsg = (pageId: string, contentPageId: string, clientMsgId: string): Message => {
      const p = normalizeOwnerSignedPayload({
        type: "bot:message",
        conversationRef: "/srv#1234/gen",
        senderHandle: "@SibBot#0002",
        clientMsgId,
        textHash: computeSha256HexSync("page"),
        attachmentIds: [],
        replyToRef: null,
        pageId,
      });
      const h = computeOwnerPayloadHashSync(p);
      const nonce = `nonce_bot_page_${clientMsgId}_123456`;
      const s = other.sign(buildOwnerSigningInput(OWNER_AUTH_MSG_DOMAIN, {
        v: 1,
        ownerUserId: OWNER_ID,
        scope: "bot:message",
        keyId: other.keyId,
        iat: now,
        nonce,
        payloadHash: h,
      }));
      return {
        seq: "#9",
        channel: "/srv#1234/gen",
        sender: "@SibBot#0002",
        time: new Date(now).toISOString(),
        relation: "household_bot",
        content: {
          text: "page",
          pages: [{ kind: "alook_page", id: contentPageId, type: "doc", title: "Report" }],
        },
        _authorId: "bot_2",
        _ownerAuth: {
          kind: OWNER_MESSAGE_AUTH_EMBED_KIND,
          v: 1,
          clientMsgId,
          envelope: {
            v: 1,
            keyId: other.keyId,
            pubKey: other.pubKey,
            cert: botCert,
            ownerUserId: OWNER_ID,
            scope: "bot:message",
            iat: now,
            nonce,
            payloadHash: h,
            sig: s,
          },
        },
      };
    };
    const deliveredPage = trust.verifyInboxMessages([makeBotPageMsg("pg_ok", "pg_ok", "c_pg_ok")], {
      nowMs: now,
      actorKey: "bot_1",
    });
    expect(deliveredPage).toHaveLength(1);
    expect(deliveredPage[0]!.content.pages?.[0]?.id).toBe("pg_ok");
    const droppedMismatchPage = trust.verifyInboxMessages([makeBotPageMsg("pg_ok", "pg_evil", "c_pg_bad")], {
      nowMs: now,
      actorKey: "bot_1",
    });
    expect(droppedMismatchPage).toHaveLength(0);

    const bumpRevMsg = signOwnerMessage({
      signer: root,
      ownerUserId: OWNER_ID,
      sender: "@gus#1813",
      channel: "/srv#1234/gen",
      text: "rev bump",
      clientMsgId: "c_rev_bump",
      iat: now,
      minRevocationRev: 3,
    });
    expect(trust.verifyInboxMessage(bumpRevMsg, { nowMs: now })).not.toBeNull();
    expect(store.getStatus().trust?.minRequiredRevocationRev).toBe(3);
  });
});

describe("owner-crypto-journal coverage — crypto catches, reload, eviction, compaction, corrupt handling", () => {
  it("covers invalid key/sig helpers, journal reload with r/m/c/w + trailing line, eviction, and sync/async compaction", async () => {
    expect(importEd25519PubKey("not-valid-b64")).toBeNull();
    expect(verifyEd25519Signature("bad", "in", "sig")).toBe(false);
    expect(importEd25519PrivateKeySync("not-pkcs8")).toBeNull();

    const dir = tmp.mkDir();
    const journalPath = path.join(dir, "journal.jsonl");
    let now = 1_770_000_000_000;

    // Persist r (live + expired), m (unacked + acked + older than w), c, w, plus trailing truncated line
    const seedLines = [
      JSON.stringify({ k: "r", id: "live_r", e: now + 60_000 }),
      JSON.stringify({ k: "r", id: "exp_r", e: now - 10 }),
      JSON.stringify({ k: "m", id: "old_m", d: "bot:ch:#1", t: 100 }),
      JSON.stringify({ k: "m", id: "live_m", d: "bot:ch:#2", t: 500 }),
      JSON.stringify({ k: "m", id: "acked_m", d: "bot:ch:#3", t: 600, a: 1 }),
      JSON.stringify({ k: "c", a: "bot\0ch", s: 3 }),
      JSON.stringify({ k: "w", t: 200 }),
      "{\"k\":\"r\",\"partial", // partial trailing line -> triggers compactSync on load!
    ].join("\n");
    fs.writeFileSync(journalPath, seedLines, { mode: 0o600 });

    const j = new CompactOwnerJournal(journalPath, () => now);
    const st = j.load();
    expect(st).not.toBe("corrupt");
    if (st === "corrupt") return;
    expect(st.seenMsgs.has("old_m")).toBe(false);
    expect(st.seenMsgs.get("acked_m")?.acked).toBe(true);
    expect(st.ackedWatermarks.get("bot\0ch")).toBe(3);
    expect(st.replayNonces.has("exp_r")).toBe(false);

    // Eviction when seenMsgs exceeds OWNER_MSG_SEEN_MAX_ENTRIES
    for (let i = 0; i <= OWNER_MSG_SEEN_MAX_ENTRIES + 5; i += 1) {
      st.seenMsgs.set(`m_${i}`, { deliveryKey: `b:c:#${i + 10}`, iat: 1000 + i });
    }
    j.evictSeenIfFull(st);
    expect(st.seenMsgs.size).toBe(OWNER_MSG_SEEN_MAX_ENTRIES);
    expect(st.evictedBeforeIat).toBeGreaterThanOrEqual(1000);

    // Trigger scheduled async compaction via lineCount >= max(OWNER_JOURNAL_COMPACT_LINES, live * 2)
    st.lineCount = 20_000;
    j.queue({ k: "c", a: "bot\0ch", s: 4 });
    j.flush(now);
    await new Promise((r) => setImmediate(r));

    // Trigger sync compaction via byteSize approaching OWNER_JOURNAL_SYNC_COMPACT_BYTES
    st.byteSize = 2 * 1024 * 1024;
    j.queue({ k: "c", a: "bot\0ch", s: 5 });
    j.flush(now);
    expect(st.byteSize).toBeLessThan(2 * 1024 * 1024);

    // Corrupt non-trailing line -> load returns "corrupt" and flush drops pending
    const corruptPath = path.join(dir, "corrupt.jsonl");
    fs.writeFileSync(corruptPath, "{bad-json\n{\"k\":\"w\",\"t\":1}\n", { mode: 0o600 });
    const jBad = new CompactOwnerJournal(corruptPath, () => now);
    expect(jBad.load()).toBe("corrupt");
    jBad.queue({ k: "w", t: 2 });
    jBad.flush(now);

    // Unknown entry kind -> corrupt
    const badKindPath = path.join(dir, "badkind.jsonl");
    fs.writeFileSync(badKindPath, "{\"k\":\"z\"}\n", { mode: 0o600 });
    expect(new CompactOwnerJournal(badKindPath, () => now).load()).toBe("corrupt");
  });
});

describe("owner-schedule-ledger coverage — byte cap, patch no-op, prompt variants, seed fetch & controller", () => {
  it("covers fitSchedulePinsToByteLimit, upsertSchedulePin, verifyScheduledTaskPrompt, fetchSchedulesForSeed, and controller", async () => {
    // Byte limit eviction
    const pins: Record<string, { id: string; titleHash: string; descHash: string; boundRefHash: string }> = {};
    for (let i = 0; i < 10; i += 1) {
      pins[`bot:s_${i}`] = {
        id: `s_${i}`,
        titleHash: "a".repeat(64),
        descHash: "b".repeat(64),
        boundRefHash: "c".repeat(64),
      };
    }
    const shrunk = fitSchedulePinsToByteLimit({ authorizedSchedules: pins }, 500);
    expect(Object.keys(shrunk.authorizedSchedules).length).toBeLessThan(10);

    // upsertSchedulePin create without desc + sourceMessageRef-only update + idempotent no-op
    const created = upsertSchedulePin({}, "bot_1", "sch_1", { title: "Daily" }, true);
    expect(created).not.toBeNull();
    const bound = upsertSchedulePin(created!, "bot_1", "sch_1", { sourceMessageRef: "/srv#1234/forum#5" }, false);
    expect(bound).not.toBeNull();
    expect(upsertSchedulePin(bound!, "bot_1", "sch_1", { title: "Daily" }, false)).toBeNull();

    // verifyScheduledTaskPrompt: invalid Bound message, no-description EXEC_LINE, forum opener history+reply
    const execLine = "Execute this scheduled task now. Do not merely check whether the schedule exists.";
    const ackLine = "After finishing this scheduled task, mark it done with a concise result summary "
      + "(<= 1 KiB): $ALOOK_CLI schedule update sch_1 --ack \"<short result>\"";
    expect(verifyScheduledTaskPrompt(
      [
        "[Scheduled Task — Execute Now]",
        "Task: Daily (sch_1)",
        "Schedule: One-time",
        "Scheduled time (UTC): 2026-12-30T00:00:00.000Z",
        "Bound message: /srv#1234/forum#5",
        execLine,
        ackLine,
      ].join("\n"),
      (id) => created![`bot_1:${id}`],
    )).toBe(false);

    const forumPrompt = [
      "[Scheduled Task — Execute Now]",
      "Task: Daily (sch_1)",
      "Schedule: One-time",
      "Scheduled time (UTC): 2026-12-30T00:00:00.000Z",
      "Bound message: /srv#1234/forum#5",
      execLine,
      "Inspect context if needed: $ALOOK_CLI channel history --channel \"/srv#1234/forum/#5\" --limit 10",
      "Reply to the bound conversation with: $ALOOK_CLI message send --target \"/srv#1234/forum/#5\" --stdin",
      ackLine,
    ].join("\n");
    expect(verifyScheduledTaskPrompt(forumPrompt, (id) => bound![`bot_1:${id}`])).toBe(true);
    expect(verifyScheduledTaskPrompt(
      forumPrompt.replace("--limit 10", "--limit 99"),
      (id) => bound![`bot_1:${id}`],
    )).toBe(false);

    // No-description non-bound prompt
    const noDescPrompt = [
      "[Scheduled Task — Execute Now]",
      "Task: Daily (sch_1)",
      "Schedule: One-time",
      "Scheduled time (UTC): 2026-12-30T00:00:00.000Z",
      execLine,
      ackLine,
    ].join("\n");
    expect(verifyScheduledTaskPrompt(noDescPrompt, (id) => created![`bot_1:${id}`])).toBe(true);

    // fetchSchedulesForSeed: missing key, HTTP 500, malformed rows, network error
    let fetchStep = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      fetchStep += 1;
      if (fetchStep === 1) return new Response("fail", { status: 500 });
      if (fetchStep === 2) {
        return new Response(JSON.stringify({
          events: [
            { id: "sch_ok", title: "T", createdBy: { id: "b3" }, sourceMessage: null },
            { id: "sch_skip", title: "T", createdBy: null },
          ],
        }), { status: 200 });
      }
      throw new Error("net");
    });
    const fetched = await fetchSchedulesForSeed(
      "https://api.example.test///",
      ["b_nokey", "b2", "b3", "b4"],
      (id) => (id === "b_nokey" ? undefined : `key_${id}`),
    );
    expect(fetched.allOk).toBe(false);
    expect(fetched.items).toHaveLength(1);

    // createScheduleSeedController: not ready retry, inFlight restart, enroll UnknownBot vs transient error, reject retry
    vi.useFakeTimers();
    const ac = new AbortController();
    let cacheReady = false;
    let seedReject = true;
    let resolveFirstSeed!: (v: boolean) => void;
    let seedCalls = 0;
    const ctrl = createScheduleSeedController({
      serverUrl: "https://api.example.test",
      stopSignal: ac.signal,
      isStopping: () => false,
      needsScheduleSeed: () => true,
      isBotCacheReady: () => cacheReady,
      listBotIds: () => ["b_unknown", "b_err", "b_ok"],
      getEnrolledKey: (id) => (id === "b_ok" ? "k_ok" : undefined),
      enrollAgent: async (id) => {
        if (id === "b_unknown") throw new Error("unknown_bot");
        throw new Error("transient");
      },
      isUnknownBotError: (err) => err instanceof Error && err.message === "unknown_bot",
      seedExistingSchedulesFromCloud: async () => {
        seedCalls += 1;
        if (seedCalls === 1) {
          return await new Promise<boolean>((r) => { resolveFirstSeed = r; });
        }
        if (seedReject) {
          seedReject = false;
          throw new Error("seed boom");
        }
        return false;
      },
    });
    ctrl.trigger(0); // not ready -> schedules retry
    cacheReady = true;
    await vi.advanceTimersByTimeAsync(2_100); // fires attempt 1 -> starts seedCalls=1
    ctrl.trigger(0); // while inFlight -> sets restartRequested = true
    resolveFirstSeed(false);
    await vi.advanceTimersByTimeAsync(10); // restarts -> seedCalls=2 rejects -> schedules retry
    await vi.advanceTimersByTimeAsync(2_100); // fires retry -> returns false -> schedules retry
    ctrl.clearTimer();
    ac.abort();
    expect(seedCalls).toBeGreaterThanOrEqual(2);
  });
});

describe("owner-trust-store coverage — clamping, corrupt store, replay/crl/cert/root-only/unpinned branches", () => {
  it("covers remaining store edge branches cleanly", () => {
    const dir = tmp.mkDir();
    let now = 1_770_000_000_000;
    const root = generateEd25519KeyPair();
    const other = generateEd25519KeyPair();
    const dev = generateEd25519KeyPair();

    // Unpinned verifyCommand with valid/invalid device cert & bad signature
    const unpinnedStore = new OwnerTrustStore({ daemonDir: dir, machineId: MACHINE_ID, now: () => now });
    const badDevCert = makeDeviceCert({
      root,
      device: dev,
      ownerUserId: OWNER_ID,
      allowedScopes: ["message:send"],
      issuedAt: now,
      expiresAt: now + 86_400_000,
    });
    const envWithExpiredCert = makeControlEnvelope({
      signer: dev,
      cert: badDevCert,
      ownerUserId: OWNER_ID,
      scope: "bot:bind",
      payload: { a: 1 },
      iat: now,
    });
    expect(unpinnedStore.verifyCommand({
      envelope: envWithExpiredCert,
      expectedScope: "bot:bind",
      expectedPayload: { a: 1 },
      now,
    }).ok).toBe(false);

    const goodDevCert = makeDeviceCert({
      root,
      device: dev,
      ownerUserId: OWNER_ID,
      allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      issuedAt: now,
      expiresAt: now + 86_400_000,
    });
    const envGoodUnpinned = makeControlEnvelope({
      signer: dev,
      cert: goodDevCert,
      ownerUserId: OWNER_ID,
      scope: "bot:bind",
      payload: { a: 1 },
      iat: now,
    });
    expect(unpinnedStore.verifyCommand({
      envelope: envGoodUnpinned,
      expectedScope: "bot:bind",
      expectedPayload: { a: 1 },
      now,
    })).toEqual({ ok: true, mode: "unpinned" });

    // Bad sig on unpinned
    expect(unpinnedStore.verifyCommand({
      envelope: { ...envGoodUnpinned, sig: "A".repeat(86) },
      expectedScope: "bot:bind",
      expectedPayload: { a: 1 },
      now,
    })).toMatchObject({ ok: false, code: "OWNER_SIG_INVALID" });

    // Missing pubKey/exp -> OWNER_SIG_MALFORMED
    expect(unpinnedStore.verifyCommand({
      envelope: { ...envGoodUnpinned, exp: undefined },
      expectedScope: "bot:bind",
      expectedPayload: { a: 1 },
      now,
    })).toMatchObject({ ok: false, code: "OWNER_SIG_MALFORMED" });

    // Bootstrap & EEXIST race (clear cache on second bootstrap call)
    expect(unpinnedStore.bootstrap({
      ownerUserId: OWNER_ID,
      ownerRootPubKey: root.pubKey,
      seedBotIds: ["bot_1"],
      seedBotProfiles: { bot_1: { name: "Alli", description: "D", discriminator: "0001" } },
      seedImTriggers: [{
        triggerId: "tr_gm",
        botId: "bot_1",
        provider: "gmail",
        enabled: true,
        name: "GM",
        accessPolicy: "allowlist",
        allowedSenders: ["a@b.com"],
        instruction: "i",
        accountEmail: "me@b.com",
        folderOrLabel: "INBOX",
        outboundPolicy: "approval_required",
        readScope: "folder",
      }],
    }).ok).toBe(true);
    // Re-recording identical bot profile is a no-op
    unpinnedStore.recordAuthorizedBot("bot_1", { name: "Alli", description: "D", discriminator: "0001" });
    // Duplicate allow_sender delta is a no-op
    unpinnedStore.applyAuthorizedImDelta("bot_1", "tr_gm", {
      action: "allow_sender",
      senderId: "A@B.COM",
    });
    // Clamp with readScope=folder + outboundPolicy=approval_required
    const [clamped] = unpinnedStore.clampImTriggersForPullSync([{
      triggerId: "tr_gm",
      botId: "bot_1",
      provider: "gmail",
      enabled: true,
      name: "GM",
      accessPolicy: "allowlist",
      allowedSenders: ["a@b.com"],
      instruction: "i",
      accountEmail: "other@b.com",
      folderOrLabel: "SPAM",
      outboundPolicy: "auto_send",
      readScope: "folder",
    }]);
    expect(clamped?.outboundPolicy).toBe("approval_required");
    expect(clamped?.folderOrLabel).toBe("INBOX");

    // Payload hash mismatch, root-only scope with device cert, untrusted root signer, bad cert issuer sig
    expect(unpinnedStore.verifyCommand({
      envelope: envGoodUnpinned,
      expectedScope: "bot:bind",
      expectedPayload: { different: true },
      now,
    })).toMatchObject({ ok: false, code: "OWNER_PAYLOAD_HASH_MISMATCH" });

    const envRootOnlyWithCert = makeControlEnvelope({
      signer: dev,
      cert: makeDeviceCert({
        root,
        device: dev,
        ownerUserId: OWNER_ID,
        allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
        issuedAt: now,
        expiresAt: now + 86_400_000,
      }),
      ownerUserId: OWNER_ID,
      scope: "bot:bind",
      payload: { r: 1 },
      iat: now,
    });
    expect(unpinnedStore.verifyCommand({
      envelope: envRootOnlyWithCert,
      expectedScope: "bot:bind",
      expectedPayload: { r: 1 },
      requireRootOnly: true,
      now,
    })).toMatchObject({ ok: false, code: "OWNER_ROOT_REQUIRED" });

    const envWrongRoot = makeControlEnvelope({
      signer: other,
      ownerUserId: OWNER_ID,
      scope: "bot:bind",
      payload: { r: 1 },
      iat: now,
    });
    expect(unpinnedStore.verifyCommand({
      envelope: envWrongRoot,
      expectedScope: "bot:bind",
      expectedPayload: { r: 1 },
      now,
    })).toMatchObject({ ok: false, code: "OWNER_UNTRUSTED_SIGNER" });

    const forgedCert = makeDeviceCert({
      root: other,
      device: dev,
      ownerUserId: OWNER_ID,
      allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      issuedAt: now,
      expiresAt: now + 86_400_000,
    });
    const envForgedCert = makeControlEnvelope({
      signer: dev,
      cert: { ...forgedCert, issuerKeyId: root.keyId },
      ownerUserId: OWNER_ID,
      scope: "bot:bind",
      payload: { r: 1 },
      iat: now,
    });
    // Need a fresh CRL so cert verification proceeds past staleness
    const crl = makeRevocationList({
      root,
      ownerUserId: OWNER_ID,
      rev: 2,
      revokedKeyIds: [],
      issuedAt: now,
      expiresAt: now + OWNER_REVOCATION_MAX_TTL_MS,
    });
    expect(unpinnedStore.applyRevocationList(crl).ok).toBe(true);
    // Stale lower rev rejection
    const staleCrl = makeRevocationList({
      root,
      ownerUserId: OWNER_ID,
      rev: 1,
      revokedKeyIds: [],
      issuedAt: now,
      expiresAt: now + OWNER_REVOCATION_MAX_TTL_MS,
    });
    expect(unpinnedStore.applyRevocationList(staleCrl)).toMatchObject({ ok: false, code: "OWNER_REVOCATION_STALE" });
    expect(unpinnedStore.verifyCommand({
      envelope: envForgedCert,
      expectedScope: "bot:bind",
      expectedPayload: { r: 1 },
      now,
    })).toMatchObject({ ok: false, code: "OWNER_CERT_SIG_INVALID" });

    // Revocation sync degraded & stale CRL
    const ep = unpinnedStore.beginRevocationSyncEpoch();
    unpinnedStore.markRevocationSyncFailed(ep);
    expect(unpinnedStore.verifyCommand({
      envelope: envGoodUnpinned,
      expectedScope: "bot:bind",
      expectedPayload: { a: 1 },
      now,
    })).toMatchObject({ ok: false, code: "OWNER_REVOCATION_STALE" });
    unpinnedStore.markRevocationSyncSucceeded(ep);
    const later = now + OWNER_REVOCATION_MAX_TTL_MS + 60_000;
    const longCert = makeDeviceCert({
      root,
      device: dev,
      ownerUserId: OWNER_ID,
      allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      issuedAt: now,
      expiresAt: now + 13 * 86_400_000,
    });
    const envLater = makeControlEnvelope({
      signer: dev,
      cert: longCert,
      ownerUserId: OWNER_ID,
      scope: "bot:bind",
      payload: { a: 1 },
      iat: later,
    });
    expect(unpinnedStore.verifyCommand({
      envelope: envLater,
      expectedScope: "bot:bind",
      expectedPayload: { a: 1 },
      now: later,
    })).toMatchObject({ ok: false, code: "OWNER_REVOCATION_EXPIRED" });

    // Root command bumps minRequiredRevocationRev
    const envRootBump = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      scope: "bot:bind",
      payload: { r: 2 },
      iat: now,
      minRevocationRev: 5,
    });
    expect(unpinnedStore.verifyCommand({
      envelope: envRootBump,
      expectedScope: "bot:bind",
      expectedPayload: { r: 2 },
      now,
    }).ok).toBe(true);
    expect(unpinnedStore.getStatus().trust?.minRequiredRevocationRev).toBe(5);

    // Replay key too long & replay ledger at capacity
    const longNonceEnv = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      scope: "bot:bind",
      payload: { r: 3 },
      iat: now,
      nonce: "n".repeat(160),
    });
    expect(unpinnedStore.verifyCommand({
      envelope: longNonceEnv,
      expectedScope: "bot:bind",
      expectedPayload: { r: 3 },
      now,
    })).toMatchObject({ ok: false, code: "OWNER_SIG_MALFORMED" });

    const capDir = tmp.mkDir();
    const capJournal = path.join(capDir, `${MACHINE_ID}.owner-journal.jsonl`);
    const capLines: string[] = [];
    for (let i = 0; i < OWNER_REPLAY_MAX_ENTRIES; i += 1) {
      capLines.push(JSON.stringify({ k: "r", id: `k_${i}`, e: now + 60_000 }));
    }
    fs.writeFileSync(capJournal, `${capLines.join("\n")}\n`, { mode: 0o600 });
    const capStore = new OwnerTrustStore({ daemonDir: capDir, machineId: MACHINE_ID, now: () => now });
    capStore.bootstrap({ ownerUserId: OWNER_ID, ownerRootPubKey: root.pubKey });
    const capEnv = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      scope: "bot:bind",
      payload: { cap: 1 },
      iat: now,
    });
    expect(capStore.verifyCommand({
      envelope: capEnv,
      expectedScope: "bot:bind",
      expectedPayload: { cap: 1 },
      now,
    })).toMatchObject({ ok: false, code: "OWNER_REPLAY_CAPACITY_EXCEEDED" });

    // Corrupt trust file -> getStatus corrupt & rebind without nativeConfirmed -> 500
    const corruptDir = tmp.mkDir();
    fs.writeFileSync(path.join(corruptDir, `${MACHINE_ID}.owner-trust.json`), "{bad json", { mode: 0o600 });
    const corruptStore = new OwnerTrustStore({ daemonDir: corruptDir, machineId: MACHINE_ID, now: () => now });
    expect(corruptStore.getStatus()).toMatchObject({ corrupt: true });
    expect(corruptStore.rebind({
      ownerUserId: OWNER_ID,
      newOwnerRootPubKey: root.pubKey,
    })).toMatchObject({ ok: false, code: "OWNER_TRUST_CORRUPT" });
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { createMigratedDb } from "../helpers/migrated-db";
import { user } from "../../src/db/schema";
import {
  communityAttachment,
  communityChannel,
  communityMessage,
  communityMessageAttachment,
  communityMessageSeq,
  communityReadState,
  communityReadStateRevision,
  communityServer,
  communityServerMember,
} from "../../src/db/community-schema";
import { SendWorkTurnSchema, WorkLocalOriginSchema } from "../../src/community/work-threads";
import { communityMachine } from "../../src/db/community-machine-schema";
import { workProject, workThreadMeta } from "../../src/db/work-threads-schema";
import * as workThread from "../../src/db/queries/community/work-thread";
import * as attentionQueries from "../../src/db/queries/community/attention";
import * as readStateQueries from "../../src/db/queries/community/read-state";
import * as agentInboxQueries from "../../src/db/queries/community/agent-inbox";
import * as messageQueries from "../../src/db/queries/community/message";
import * as dmQueries from "../../src/db/queries/community/dm";
import * as channelQueries from "../../src/db/queries/community/channel";
import * as membersResolver from "../../src/db/queries/community/members-resolver";
import * as notifEligibility from "../../src/db/queries/community/notification-eligibility";
import * as refResolve from "../../src/db/queries/community/ref-resolve";
import { communityChannelMember } from "../../src/db/community-schema";

describe("work_thread unreads, attention isolation, and read receipts", () => {
  let database: ReturnType<typeof createMigratedDb>;

  beforeEach(async () => {
    database = createMigratedDb();
    const { db } = database;
    await db.insert(user).values([
      { id: "owner", name: "Owner", discriminator: "0001", email: "owner@example.test" },
      { id: "stranger", name: "Stranger", discriminator: "0002", email: "stranger@example.test" },
      { id: "bot-1", name: "HelperBot", discriminator: "0003", email: "bot@example.test", isBot: true, ownerId: "owner" },
    ]).run();
    await db.insert(communityMachine).values({
      id: "mach-1",
      userId: "owner",
      displayName: "MacBook",
      status: "online",
      availableRuntimes: [{ id: "claude", name: "Claude Code", models: ["claude-sonnet-4-6"] }],
    }).run();
  });

  afterEach(() => database.sqlite.close());

  it("does not advance owner last_read_seq in completeWorkTurn, popAndStartQueuedWorkTurn, or reconcileUnsyncedLocalWorkTurn", async () => {
    const { db } = database;
    const thread = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      runtime: "claude",
      title: "Watermark test",
    });

    const prompt1 = await messageQueries.createMessage(db, {
      id: "wt-prompt-1",
      channelId: thread.channelId,
      authorId: "owner",
      content: "First prompt",
      clientNonce: "user-prompt-1",
    });
    expect(prompt1.seq).toBe(1);

    const readAfterPrompt = await db
      .select()
      .from(communityReadState)
      .where(and(eq(communityReadState.channelId, thread.channelId), eq(communityReadState.userId, "owner")))
      .get();
    expect(readAfterPrompt?.lastReadSeq).toBe(1);

    // 1. Start Turn 1, enqueue Turn 2 while Turn 1 is running, then complete Turn 1 -> must NOT advance last_read_seq
    await workThread.startWorkTurn(db, { channelId: thread.channelId, ownerUserId: "owner", turnId: "turn-1" });
    const queued = await workThread.enqueueWorkPrompt(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      item: {
        id: "q-2",
        content: "Queued prompt 2",
        createdAt: new Date().toISOString(),
      },
    });
    expect(queued.ok).toBe(true);

    const done1 = await workThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "turn-1",
      status: "completed",
      finalText: "Assistant reply 1",
      blocks: [{ kind: "text", text: "Assistant reply 1" }],
    });
    expect(done1 && !done1.isDuplicate).toBe(true);
    expect(done1!.message.seq).toBe(2);

    const readAfterComplete = await db
      .select()
      .from(communityReadState)
      .where(and(eq(communityReadState.channelId, thread.channelId), eq(communityReadState.userId, "owner")))
      .get();
    expect(readAfterComplete?.lastReadSeq).toBe(1);

    // 2. popAndStartQueuedWorkTurn must NOT advance owner last_read_seq OR bump community_read_state_revision
    const revBeforePop = await db
      .select()
      .from(communityReadStateRevision)
      .where(eq(communityReadStateRevision.userId, "owner"))
      .get();
    const popped = await workThread.popAndStartQueuedWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "turn-2",
    });
    expect(popped?.message.seq).toBe(3);
    expect(popped?.message.readStateRevision).toBeUndefined();

    const revAfterPop = await db
      .select()
      .from(communityReadStateRevision)
      .where(eq(communityReadStateRevision.userId, "owner"))
      .get();
    expect(revAfterPop?.revision).toBe(revBeforePop?.revision);

    const readAfterPop = await db
      .select()
      .from(communityReadState)
      .where(and(eq(communityReadState.channelId, thread.channelId), eq(communityReadState.userId, "owner")))
      .get();
    expect(readAfterPop?.lastReadSeq).toBe(1);

    // Finish turn-2 cleanly
    const done2 = await workThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "turn-2",
      status: "completed",
      finalText: "Assistant reply 2",
      blocks: [{ kind: "text", text: "Assistant reply 2" }],
    });
    expect(done2?.message.seq).toBe(4);

    // Advance read receipt explicitly to seq 4 before testing reconcileUnsyncedLocalWorkTurn
    await readStateQueries.bumpReadCursor(db, "owner", { channelId: thread.channelId }, 4);

    // 3. reconcileUnsyncedLocalWorkTurn: local prompt advances watermark to seq 5, assistant reply (seq 6) does NOT
    const localResult = await workThread.reconcileUnsyncedLocalWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "turn-local-3",
      status: "completed",
      finalText: "Local assistant reply",
      blocks: [{ kind: "text", text: "Local assistant reply" }],
      localOrigin: { prompt: "Local prompt", clientNonce: "local-prompt-3" },
    });
    expect(localResult && !localResult.alreadyPersisted).toBe(true);
    expect(localResult!.userMessage?.seq).toBe(5);
    expect(localResult!.assistantMessage?.seq).toBe(6);

    const readAfterLocal = await db
      .select()
      .from(communityReadState)
      .where(and(eq(communityReadState.channelId, thread.channelId), eq(communityReadState.userId, "owner")))
      .get();
    expect(readAfterLocal?.lastReadSeq).toBe(5);
  });

  it("projects unread completed and waiting_input work_threads into attention without leaking to strangers, bots, DMs, or normal self-messages", async () => {
    const { db } = database;
    const project = await workThread.upsertWorkProject(db, "owner", {
      machineId: "mach-1",
      name: "alook",
      cwd: "/repo/alook",
      gitBranch: "main",
    });

    // Thread A: unread completed assistant reply + extra soft-deleted assistant reply
    const threadUnread = await workThread.createWorkThread(db, "owner", {
      projectId: project.id,
      machineId: "mach-1",
      runtime: "claude",
      title: "Unread done thread",
    });
    await messageQueries.createMessage(db, {
      id: "wt-a-user-1",
      channelId: threadUnread.channelId,
      authorId: "owner",
      content: "Run tests",
    });
    await workThread.startWorkTurn(db, { channelId: threadUnread.channelId, ownerUserId: "owner", turnId: "t-a-1" });
    const doneA = await workThread.completeWorkTurn(db, {
      channelId: threadUnread.channelId,
      machineId: "mach-1",
      turnId: "t-a-1",
      status: "completed",
      finalText: "Tests green",
      blocks: [{ kind: "text", text: "Tests green" }],
    });
    await db.insert(communityMessage).values({
      id: "wt-a-deleted",
      channelId: threadUnread.channelId,
      authorId: "owner",
      content: "Deleted assistant reply",
      seq: 99,
      clientNonce: "srv:work-turn:deleted",
      deletedAt: new Date().toISOString(),
    }).run();

    // Thread B: waiting_input with 0 unread messages
    const threadWaiting = await workThread.createWorkThread(db, "owner", {
      projectId: project.id,
      machineId: "mach-1",
      runtime: "claude",
      title: "Waiting for permission",
    });
    await workThread.startWorkTurn(db, { channelId: threadWaiting.channelId, ownerUserId: "owner", turnId: "t-b-1" });
    await workThread.setWorkThreadWaitingInput(db, {
      channelId: threadWaiting.channelId,
      machineId: "mach-1",
      turnId: "t-b-1",
      waiting: true,
    });

    // Thread C: already read completed thread -> excluded
    const threadRead = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      runtime: "claude",
      title: "Already read thread",
    });
    await workThread.startWorkTurn(db, { channelId: threadRead.channelId, ownerUserId: "owner", turnId: "t-c-1" });
    const doneC = await workThread.completeWorkTurn(db, {
      channelId: threadRead.channelId,
      machineId: "mach-1",
      turnId: "t-c-1",
      status: "completed",
      finalText: "Done C",
      blocks: [{ kind: "text", text: "Done C" }],
    });
    await readStateQueries.bumpReadCursor(db, "owner", { channelId: threadRead.channelId }, doneC!.message.seq);

    // Thread D: archived in work_thread_meta -> excluded
    const threadArchivedMeta = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      runtime: "claude",
      title: "Archived meta thread",
    });
    await workThread.startWorkTurn(db, { channelId: threadArchivedMeta.channelId, ownerUserId: "owner", turnId: "t-d-1" });
    await workThread.completeWorkTurn(db, {
      channelId: threadArchivedMeta.channelId,
      machineId: "mach-1",
      turnId: "t-d-1",
      status: "completed",
      finalText: "Done D",
      blocks: [{ kind: "text", text: "Done D" }],
    });
    await workThread.updateWorkThreadMeta(db, "owner", threadArchivedMeta.channelId, { archived: true });

    // Thread E: archived on community_channel only -> excluded
    const threadArchivedChannel = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      runtime: "claude",
      title: "Archived channel thread",
    });
    await workThread.startWorkTurn(db, { channelId: threadArchivedChannel.channelId, ownerUserId: "owner", turnId: "t-e-1" });
    await workThread.setWorkThreadWaitingInput(db, {
      channelId: threadArchivedChannel.channelId,
      machineId: "mach-1",
      turnId: "t-e-1",
      waiting: true,
    });
    await db.update(communityChannel).set({ archived: 1 }).where(eq(communityChannel.id, threadArchivedChannel.channelId)).run();

    // Ordinary text channel with owner self-message having srv:work-turn:% clientNonce -> MUST NOT count as unread
    await db.insert(communityServer).values({
      id: "srv-1",
      name: "Normal Server",
      discriminator: "0001",
      ownerId: "owner",
    }).run();
    await db.insert(communityServerMember).values({
      id: "mem-owner",
      serverId: "srv-1",
      userId: "owner",
      role: "owner",
    }).run();
    await db.insert(communityChannel).values({
      id: "ch-text-1",
      serverId: "srv-1",
      name: "general",
      type: "text",
      creatorId: "owner",
    }).run();
    await messageQueries.createMessage(db, {
      id: "normal-self-msg",
      channelId: "ch-text-1",
      authorId: "owner",
      content: "Spoofed nonce self-msg",
      clientNonce: "srv:work-turn:spoofed",
      skipAuthorWatermark: true,
    });

    // Owner attention projection
    const { projection: ownerProjection, prefetchedChannels } =
      await attentionQueries.getAccountAttentionProjectionWithChannels(db, "owner");

    expect(ownerProjection.included.workThreads).toHaveLength(2);
    expect(ownerProjection.included.workThreads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          channelId: threadWaiting.channelId,
          projectId: project.id,
          machineId: "mach-1",
          title: "Waiting for permission",
          status: "waiting_input",
          lastUnreadSeq: 0,
          unreadCount: 0,
          pendingInput: null,
        }),
        expect.objectContaining({
          channelId: threadUnread.channelId,
          projectId: project.id,
          machineId: "mach-1",
          title: "Unread done thread",
          status: "idle",
          lastUnreadSeq: doneA!.message.seq,
          unreadCount: 1,
          pendingInput: null,
        }),
      ]),
    );

    const workScopes = ownerProjection.scopes.filter((s) => s.kind === "work_thread");
    expect(workScopes).toHaveLength(2);
    expect(workScopes).toEqual(
      expect.arrayContaining([
        {
          scopeId: threadWaiting.channelId,
          channelId: threadWaiting.channelId,
          serverId: null,
          parentChannelId: null,
          kind: "work_thread",
          ordinaryUnread: false,
          needsInput: true,
          lastUnreadSeq: 0,
          lastAttentionSeq: null,
          attentionCount: 0,
        },
        {
          scopeId: threadUnread.channelId,
          channelId: threadUnread.channelId,
          serverId: null,
          parentChannelId: null,
          kind: "work_thread",
          ordinaryUnread: true,
          passiveUnread: true,
          lastUnreadSeq: doneA!.message.seq,
          unreadCount: 1,
          lastAttentionSeq: null,
          attentionCount: 0,
        },
      ]),
    );

    // Normal text channel self-message did NOT leak as unread
    expect(ownerProjection.scopes.some((s) => s.channelId === "ch-text-1")).toBe(false);
    // prefetchedChannels includes both work threads with 0 extra lookups needed
    expect(prefetchedChannels.map((c) => c.id)).toEqual(
      expect.arrayContaining([threadUnread.channelId, threadWaiting.channelId]),
    );
    // Normal DMs are completely unaffected
    expect(await dmQueries.listDMs(db, "owner")).toEqual([]);

    // Stranger attention MUST NEVER see owner's work threads
    const { projection: strangerProjection } =
      await attentionQueries.getAccountAttentionProjectionWithChannels(db, "stranger");
    expect(strangerProjection.scopes).toEqual([]);
    expect(strangerProjection.included.workThreads).toBeUndefined();

    // Bot inbox/pull MUST NEVER receive work_thread messages even if channel IDs are passed directly
    const botSnapshot = await agentInboxQueries.getInboxSnapshotForAgent(db, "bot-1", {
      accessVisibleChannelIds: [threadUnread.channelId, threadWaiting.channelId],
    });
    expect(botSnapshot).toEqual([]);

    const botPull = await agentInboxQueries.listUnreadMessagesForAgent(db, "bot-1", {
      visibleChannelIds: [threadUnread.channelId, threadWaiting.channelId],
      max: 50,
    });
    expect(botPull).toEqual([]);

    // Owner's own agent inbox pull also excludes work_thread even when passed directly
    const ownerAgentSnapshot = await agentInboxQueries.getInboxSnapshotForAgent(db, "owner", {
      accessVisibleChannelIds: [threadUnread.channelId, threadWaiting.channelId],
    });
    expect(ownerAgentSnapshot).toEqual([]);

    const ownerAgentPull = await agentInboxQueries.listUnreadMessagesForAgent(db, "owner", {
      visibleChannelIds: [threadUnread.channelId, threadWaiting.channelId],
      max: 50,
    });
    expect(ownerAgentPull).toEqual([]);

    // First unread work_turn message helper finds only assistant work_turn reply after seq 1
    const firstUnread = await workThread.getFirstWorkTurnMessageAfterSeq(db, {
      channelId: threadUnread.channelId,
      afterSeq: 1,
      throughSeq: doneA!.message.seq,
    });
    expect(firstUnread).toEqual({
      id: doneA!.message.id,
      channelId: threadUnread.channelId,
      seq: doneA!.message.seq,
      authorId: "owner",
    });
    expect(
      await workThread.getFirstWorkTurnMessageAfterSeq(db, {
        channelId: threadUnread.channelId,
        afterSeq: doneA!.message.seq,
        throughSeq: doneA!.message.seq,
      }),
    ).toBeNull();
  });

  it("markAllDmsRead clears completed work_thread unreads while preserving waiting_input until answered", async () => {
    const { db } = database;
    const threadDone = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      runtime: "claude",
      title: "Completed thread",
    });
    await workThread.startWorkTurn(db, { channelId: threadDone.channelId, ownerUserId: "owner", turnId: "t-done" });
    const done = await workThread.completeWorkTurn(db, {
      channelId: threadDone.channelId,
      machineId: "mach-1",
      turnId: "t-done",
      status: "completed",
      finalText: "Finished",
      blocks: [{ kind: "text", text: "Finished" }],
    });

    const threadWait = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      runtime: "claude",
      title: "Waiting thread",
    });
    await workThread.startWorkTurn(db, { channelId: threadWait.channelId, ownerUserId: "owner", turnId: "t-wait-0" });
    await workThread.completeWorkTurn(db, {
      channelId: threadWait.channelId,
      machineId: "mach-1",
      turnId: "t-wait-0",
      status: "completed",
      finalText: "First turn output",
      blocks: [{ kind: "text", text: "First turn output" }],
    });
    await workThread.startWorkTurn(db, { channelId: threadWait.channelId, ownerUserId: "owner", turnId: "t-wait-1" });
    await workThread.setWorkThreadWaitingInput(db, {
      channelId: threadWait.channelId,
      machineId: "mach-1",
      turnId: "t-wait-1",
      waiting: true,
    });

    const { projection: before } = await attentionQueries.getAccountAttentionProjectionWithChannels(db, "owner");
    expect(before.included.workThreads?.map((w) => w.channelId).sort()).toEqual(
      [threadDone.channelId, threadWait.channelId].sort(),
    );

    const markResult = await readStateQueries.markAllDmsRead(db, "owner");
    expect(markResult.count).toBe(2);
    expect(markResult.changed).toBe(true);

    // Completed thread is now read and cleared; waiting_input thread stays in attention with unreadCount: 0
    const { projection: afterMarkAll } = await attentionQueries.getAccountAttentionProjectionWithChannels(db, "owner");
    expect(afterMarkAll.included.workThreads).toEqual([
      expect.objectContaining({
        channelId: threadWait.channelId,
        status: "waiting_input",
        unreadCount: 0,
        lastUnreadSeq: 0,
      }),
    ]);
    expect(afterMarkAll.scopes).toEqual([
      expect.objectContaining({
        channelId: threadWait.channelId,
        kind: "work_thread",
        ordinaryUnread: false,
        needsInput: true,
      }),
    ]);

    // Verify last_read_seq actually advanced on completed thread
    const readRow = await db
      .select()
      .from(communityReadState)
      .where(and(eq(communityReadState.channelId, threadDone.channelId), eq(communityReadState.userId, "owner")))
      .get();
    expect(readRow?.lastReadSeq).toBe(done!.message.seq);

    // Answering the waiting_input clears it from attention
    await workThread.setWorkThreadWaitingInput(db, {
      channelId: threadWait.channelId,
      machineId: "mach-1",
      turnId: "t-wait-1",
      waiting: false,
    });
    const { projection: afterAnswered } = await attentionQueries.getAccountAttentionProjectionWithChannels(db, "owner");
    expect(afterAnswered.included.workThreads).toBeUndefined();
    expect(afterAnswered.scopes).toEqual([]);
  });

  it("reports attentionChangedChannelIds when reconcileMachineWorkThreads transitions waiting_input threads", async () => {
    const { db } = database;
    const threadWait = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      runtime: "claude",
      title: "Waiting thread reconcile",
    });
    await workThread.startWorkTurn(db, { channelId: threadWait.channelId, ownerUserId: "owner", turnId: "t-rec-1" });
    await workThread.setWorkThreadWaitingInput(db, {
      channelId: threadWait.channelId,
      machineId: "mach-1",
      turnId: "t-rec-1",
      waiting: true,
    });

    // Machine reconnects reporting no active turns -> waiting_input thread transitions to failed
    const recFailed = await workThread.reconcileMachineWorkThreads(db, {
      machineId: "mach-1",
      activeTurns: [],
      reason: "daemon restarted",
    });
    expect(recFailed.reconciledFailed.map((t) => t.channelId)).toContain(threadWait.channelId);
    expect(recFailed.attentionChangedChannelIds).toContain(threadWait.channelId);

    // Verify DB row is now failed
    const meta = await db.select().from(workThreadMeta).where(eq(workThreadMeta.channelId, threadWait.channelId)).get();
    expect(meta?.status).toBe("failed");

    // Start a running turn, then reconcile reporting waiting: true -> enters waiting_input
    await workThread.startWorkTurn(db, { channelId: threadWait.channelId, ownerUserId: "owner", turnId: "t-rec-2" });
    const recWaiting = await workThread.reconcileMachineWorkThreads(db, {
      machineId: "mach-1",
      activeTurns: [{ channelId: threadWait.channelId, turnId: "t-rec-2", waiting: true }],
      reason: "reconnected",
    });
    expect(recWaiting.reconciledActive.map((t) => t.channelId)).toContain(threadWait.channelId);
    expect(recWaiting.attentionChangedChannelIds).toContain(threadWait.channelId);
  });

  it("enforces case-sensitive srv:work-turn:* matching, interleaved prompt counting, already-read skip in markAllDmsRead, and missing community_message_seq", async () => {
    const { db } = database;

    // Schema rejects uppercase SRV: clientNonce
    expect(SendWorkTurnSchema.safeParse({ content: "hi", clientNonce: "SRV:work-turn:spoof" }).success).toBe(false);
    expect(WorkLocalOriginSchema.safeParse({ prompt: "hi", clientNonce: "Srv:work-turn:spoof" }).success).toBe(false);

    const thread = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      runtime: "claude",
      title: "Case sensitivity & interleaved prompts",
    });
    await messageQueries.createMessage(db, {
      id: "wt-cs-u1",
      channelId: thread.channelId,
      authorId: "owner",
      content: "Prompt 1",
    });
    // Directly insert an uppercase SRV:work-turn:* user prompt row after seq 1 (simulating legacy/spoofed row)
    await db.insert(communityMessage).values({
      id: "wt-cs-spoof",
      channelId: thread.channelId,
      authorId: "owner",
      content: "Spoofed uppercase nonce",
      seq: 2,
      clientNonce: "SRV:work-turn:spoof",
    }).run();
    await db.update(communityMessageSeq).set({ nextSeq: 2 }).where(eq(communityMessageSeq.channelId, thread.channelId)).run();

    // Must NOT count uppercase SRV:work-turn:* as unread or as New boundary target
    const { projection: projSpoof } = await attentionQueries.getAccountAttentionProjectionWithChannels(db, "owner");
    expect(projSpoof.included.workThreads).toBeUndefined();
    expect(await workThread.getFirstWorkTurnMessageAfterSeq(db, {
      channelId: thread.channelId,
      afterSeq: 1,
      throughSeq: 2,
    })).toBeNull();

    // Interleaved: assistant turn 1 (seq 3), queued user prompt (seq 4, skipAuthorWatermark), assistant turn 2 (seq 5), trailing queued prompt (seq 6)
    await workThread.startWorkTurn(db, { channelId: thread.channelId, ownerUserId: "owner", turnId: "t-i-1" });
    const done1 = await workThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "t-i-1",
      status: "completed",
      finalText: "Reply 1",
      blocks: [{ kind: "text", text: "Reply 1" }],
    });
    await messageQueries.createMessage(db, {
      id: "wt-cs-u2",
      channelId: thread.channelId,
      authorId: "owner",
      content: "Queued prompt mid",
      skipAuthorWatermark: true,
    });
    await workThread.startWorkTurn(db, { channelId: thread.channelId, ownerUserId: "owner", turnId: "t-i-2" });
    const done2 = await workThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "t-i-2",
      status: "completed",
      finalText: "Reply 2",
      blocks: [{ kind: "text", text: "Reply 2" }],
    });
    await messageQueries.createMessage(db, {
      id: "wt-cs-u3",
      channelId: thread.channelId,
      authorId: "owner",
      content: "Queued prompt trailing",
      skipAuthorWatermark: true,
    });

    // unreadCount counts ONLY the 2 lowercase srv:work-turn:* replies, and lastUnreadSeq is done2.seq (NOT trailing user prompt seq!)
    const { projection: projInterleaved } = await attentionQueries.getAccountAttentionProjectionWithChannels(db, "owner");
    expect(projInterleaved.included.workThreads).toEqual([
      expect.objectContaining({
        channelId: thread.channelId,
        unreadCount: 2,
        lastUnreadSeq: done2!.message.seq,
      }),
    ]);
    expect(await workThread.getFirstWorkTurnMessageAfterSeq(db, {
      channelId: thread.channelId,
      afterSeq: 1,
      throughSeq: done2!.message.seq + 1,
    })).toEqual({
      id: done1!.message.id,
      channelId: thread.channelId,
      seq: done1!.message.seq,
      authorId: "owner",
    });

    // Missing community_message_seq row still surfaces unread assistant reply cleanly
    await db.delete(communityMessageSeq).where(eq(communityMessageSeq.channelId, thread.channelId)).run();
    const { projection: projMissingSeq } = await attentionQueries.getAccountAttentionProjectionWithChannels(db, "owner");
    expect(projMissingSeq.included.workThreads).toHaveLength(1);

    // Already-read second work thread is skipped by listActiveWorkThreadChannelIdsForOwner / markAllDmsRead
    const alreadyRead = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      runtime: "claude",
      title: "Already read skip",
    });
    await workThread.startWorkTurn(db, { channelId: alreadyRead.channelId, ownerUserId: "owner", turnId: "t-ar-1" });
    const arDone = await workThread.completeWorkTurn(db, {
      channelId: alreadyRead.channelId,
      machineId: "mach-1",
      turnId: "t-ar-1",
      status: "completed",
      finalText: "Done AR",
      blocks: [{ kind: "text", text: "Done AR" }],
    });
    expect(arDone && !arDone.isDuplicate && arDone.wasWaitingInput).toBe(false);
    await readStateQueries.bumpReadCursor(db, "owner", { channelId: alreadyRead.channelId }, arDone!.message.seq);
    expect(await workThread.listActiveWorkThreadChannelIdsForOwner(db, "owner")).toEqual([thread.channelId]);

    // completeWorkTurn reports wasWaitingInput: true when clearing a waiting_input turn in D1
    await workThread.startWorkTurn(db, { channelId: alreadyRead.channelId, ownerUserId: "owner", turnId: "t-ar-wait" });
    await workThread.setWorkThreadWaitingInput(db, {
      channelId: alreadyRead.channelId,
      machineId: "mach-1",
      turnId: "t-ar-wait",
      waiting: true,
    });
    const clearedWait = await workThread.completeWorkTurn(db, {
      channelId: alreadyRead.channelId,
      machineId: "mach-1",
      turnId: "t-ar-wait",
      status: "completed",
      finalText: "Answered and done",
      blocks: [{ kind: "text", text: "Answered and done" }],
    });
    expect(clearedWait && !clearedWait.isDuplicate && clearedWait.wasWaitingInput).toBe(true);
  });

  it("bounds buildAttentionWorkThreadsQuery with limit and skips empty messageCount=0 threads with missing message_seq", async () => {
    const { db } = database;

    // Brand-new empty idle thread (messageCount = 0, no community_message_seq row) -> must be excluded
    const emptyThread = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      runtime: "claude",
      title: "Empty new thread",
    });

    // Create 3 unread threads to verify explicit limit cap
    const createdIds: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const t = await workThread.createWorkThread(db, "owner", {
        machineId: "mach-1",
        runtime: "claude",
        title: `Unread thread ${i}`,
      });
      await workThread.startWorkTurn(db, { channelId: t.channelId, ownerUserId: "owner", turnId: `t-lim-${i}` });
      await workThread.completeWorkTurn(db, {
        channelId: t.channelId,
        machineId: "mach-1",
        turnId: `t-lim-${i}`,
        status: "completed",
        finalText: `Reply ${i}`,
        blocks: [{ kind: "text", text: `Reply ${i}` }],
      });
      createdIds.push(t.channelId);
    }

    const allRows = await workThread.listAttentionWorkThreadsForOwner(db, "owner");
    expect(allRows).toHaveLength(3);
    expect(allRows.map((row) => row.id)).not.toContain(emptyThread.channelId);

    const limitedRows = await workThread.listAttentionWorkThreadsForOwner(db, "owner", 2);
    expect(limitedRows).toHaveLength(2);
    expect(limitedRows.every((row) => createdIds.includes(row.id))).toBe(true);
  });

  it("counts invited bot replies and work-agent approval cards in work_thread unreads and New target while ignoring system, deleted, and empty messages", async () => {
    const { db } = database;
    const thread = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      runtime: "claude",
      title: "Invited bot & approval unread test",
    });

    const ownerPrompt = await messageQueries.createMessage(db, {
      id: "wt-owner-prompt",
      channelId: thread.channelId,
      authorId: "owner",
      content: "Please check with HelperBot",
      clientNonce: "prompt-1",
    });
    expect(ownerPrompt.seq).toBe(1);

    // System, whitespace-only, and silent completed NO_REPLY turns must NOT trigger unread or New divider
    await messageQueries.createMessage(db, {
      id: "wt-system-msg",
      channelId: thread.channelId,
      authorId: "bot-1",
      authorKind: "bot",
      type: "system",
      content: "HelperBot joined the thread",
      clientNonce: "sys-1",
    });
    await messageQueries.createMessage(db, {
      id: "wt-empty-bot-msg",
      channelId: thread.channelId,
      authorId: "bot-1",
      authorKind: "bot",
      content: "   \n  ",
      clientNonce: "empty-bot-1",
    });
    await workThread.startWorkTurn(db, { channelId: thread.channelId, ownerUserId: "owner", turnId: "t-silent" });
    await workThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "t-silent",
      status: "completed",
      finalText: "",
      blocks: [],
    });

    expect(await workThread.listAttentionWorkThreadsForOwner(db, "owner")).toEqual([]);
    expect(
      await workThread.getFirstWorkTurnMessageAfterSeq(db, {
        channelId: thread.channelId,
        ownerUserId: "owner",
        afterSeq: 1,
        throughSeq: 10,
      }),
    ).toBeNull();

    // Non-empty invited bot message triggers unread + New divider target
    const botReply = await messageQueries.createMessage(db, {
      id: "wt-bot-reply",
      channelId: thread.channelId,
      authorId: "bot-1",
      authorKind: "bot",
      content: "HelperBot finished the audit.",
      clientNonce: "bot-reply-1",
    });

    // Attachment-only invited bot sticker message (empty content) also counts as unread
    const botStickerMsg = await messageQueries.createMessage(db, {
      id: "wt-bot-sticker",
      channelId: thread.channelId,
      authorId: "bot-1",
      authorKind: "bot",
      content: "",
      clientNonce: "bot-sticker-1",
    });
    await db.insert(communityAttachment).values({
      id: "att-wt-sticker",
      uploaderId: "bot-1",
      r2Key: "attachments/sha256/deadbeef",
      filename: "ok.webp",
      contentType: "image/webp",
      size: 64,
      displayMode: "sticker",
    }).run();
    await db.insert(communityMessageAttachment).values({
      messageId: botStickerMsg.id,
      attachmentId: "att-wt-sticker",
      position: 0,
    }).run();

    // Work-agent approval card (authored under ownerUserId with skipAuthorWatermark: true) also counts as unread
    const approvalCard = await messageQueries.createMessage(db, {
      id: "wt-approval-card",
      channelId: thread.channelId,
      authorId: "owner",
      authorKind: "bot",
      type: "bot_creation_request",
      content: "Request to create 1 bot",
      clientNonce: "bot-creation:req-1",
      skipAuthorWatermark: true,
    });

    const unreadRows = await workThread.listAttentionWorkThreadsForOwner(db, "owner");
    expect(unreadRows).toHaveLength(1);
    expect(unreadRows[0]).toMatchObject({
      id: thread.channelId,
      unreadCount: 3,
      lastUnreadSeq: approvalCard.seq,
    });

    const firstUnread = await workThread.getFirstWorkTurnMessageAfterSeq(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      afterSeq: ownerPrompt.seq,
      throughSeq: approvalCard.seq,
    });
    expect(firstUnread).toMatchObject({
      id: botReply.id,
      seq: botReply.seq,
      authorId: "bot-1",
    });

    // Advancing read cursor past bot replies still keeps approvalCard as first unread target
    const approvalTarget = await workThread.getFirstWorkTurnMessageAfterSeq(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      afterSeq: botStickerMsg.seq,
      throughSeq: approvalCard.seq,
    });
    expect(approvalTarget).toMatchObject({
      id: approvalCard.id,
      seq: approvalCard.seq,
    });
  });

  it("keeps legacy pre-PR#2157 work_threads (without an owner channel_member row) readable and routable to the owner for real-time WS delivery and Inbox", async () => {
    const { db, sqlite } = database;
    const thread = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      title: "Legacy Workbench Thread",
      runtime: "claude",
    });

    // Simulate a pre-PR#2157 thread that only existed in community_channel + work_thread_meta (no owner access row).
    sqlite
      .prepare("DELETE FROM community_channel_member WHERE channel_id = ? AND user_id = ?")
      .run(thread.channelId, "owner");

    const ownerReadable = await channelQueries.listReadableChannelsForUser(db, "owner", [thread.channelId]);
    expect(ownerReadable.map((r) => r.id)).toEqual([thread.channelId]);

    const strangerReadable = await channelQueries.listReadableChannelsForUser(db, "stranger", [thread.channelId]);
    expect(strangerReadable).toEqual([]);

    const contentRecipients = await membersResolver.resolveChannelContentRecipientUserIds(db, thread.channelId);
    expect(contentRecipients).toContain("owner");

    const notifRecipients = await membersResolver.resolveChannelNotificationRecipientUserIds(db, thread.channelId);
    expect(notifRecipients).toContain("owner");

    const accessible = await workThread.listAccessibleWorkThreadsForUser(db, "owner");
    expect(accessible.map((r) => r.channelId)).toContain(thread.channelId);

    const refTarget = await refResolve.resolveGroupRefTargetForMember(db, "owner", {
      groupId: thread.channelId,
      channelType: "work_thread",
    });
    expect(refTarget).toMatchObject({ kind: "channel", channelId: thread.channelId });

    // Invited bot reply marks owner eligible & readable even without an owner channel_member row.
    const botReply = await messageQueries.createMessage(db, {
      id: "legacy-bot-reply",
      channelId: thread.channelId,
      authorId: "bot-1",
      authorKind: "bot",
      content: "Legacy thread bot update",
      clientNonce: "legacy-bot-1",
    });
    const eligibility = await notifEligibility.resolveNotificationEligibilityForUsers(db, ["owner", "stranger"], botReply.id);
    expect(eligibility.get("owner")?.isReadable).toBe(true);
    expect(eligibility.get("stranger")?.isReadable).toBe(false);
    expect(await db.select().from(communityChannelMember).where(eq(communityChannelMember.channelId, thread.channelId))).toEqual([]);
  });

  it("suppresses NO_REPLY with trailing newlines/read-only tools on completion and excludes legacy persisted NO_REPLY\\n\\n rows from SQLite unread queries", async () => {
    const { db } = database;
    const thread = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      title: "Silent Reply Guard",
      runtime: "claude",
    });

    const ownerPrompt = await messageQueries.createMessage(db, {
      id: "wt-nr-prompt",
      channelId: thread.channelId,
      authorId: "owner",
      content: "@HelperBot#0003 can you check this?",
      clientNonce: "nr-prompt-1",
    });

    // 1. Thread agent runs search + read-only $ALOOK_CLI command and ends with "NO_REPLY\n\n" -> suppressed (message === null)
    await workThread.startWorkTurn(db, { channelId: thread.channelId, ownerUserId: "owner", turnId: "t-nr-1" });
    const silentDone = await workThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "t-nr-1",
      status: "completed",
      finalText: "NO_REPLY\n\n",
      blocks: [
        { kind: "reasoning", text: "Owner is speaking directly to HelperBot." },
        { kind: "tool_call", callId: "s1", name: "Grep", category: "search", target: "NO_REPLY", status: "completed" },
        { kind: "tool_call", callId: "c1", name: "Bash", category: "command", target: "$ALOOK_CLI channel history --target /Alook#5620/gus-uiux", status: "completed" },
        { kind: "text", text: "NO_REPLY\n\n" },
      ],
    });
    expect(silentDone).toMatchObject({ isDuplicate: false, message: null });

    // 2. Legacy persisted NO_REPLY\n\n and `NO_REPLY`\n\n work_turn rows in SQLite must NOT count as unread or New divider
    const workEmbed = JSON.stringify([
      {
        kind: "work_turn",
        turnId: "t-legacy-nr",
        runtime: "claude",
        status: "completed",
        blocks: [{ kind: "text", text: "NO_REPLY\n\n" }],
      },
    ]);
    await messageQueries.createMessage(db, {
      id: "wt-legacy-nr-1",
      channelId: thread.channelId,
      authorId: "owner",
      authorKind: "bot",
      content: "NO_REPLY\n\n",
      embeds: workEmbed,
      clientNonce: "srv:work-turn:t-legacy-nr-1",
      skipAuthorWatermark: true,
    });
    await messageQueries.createMessage(db, {
      id: "wt-legacy-nr-2",
      channelId: thread.channelId,
      authorId: "owner",
      authorKind: "bot",
      content: "  `NO_REPLY` \r\n\t",
      embeds: workEmbed,
      clientNonce: "srv:work-turn:t-legacy-nr-2",
      skipAuthorWatermark: true,
    });

    expect(await workThread.listAttentionWorkThreadsForOwner(db, "owner")).toEqual([]);
    expect(
      await workThread.getFirstWorkTurnMessageAfterSeq(db, {
        channelId: thread.channelId,
        ownerUserId: "owner",
        afterSeq: ownerPrompt.seq,
        throughSeq: 20,
      }),
    ).toBeNull();

    // 3. Non-silent turn with edit tool + trailing NO_REPLY\n\n persists the edit trace, strips NO_REPLY\n\n, and still triggers unread
    await workThread.startWorkTurn(db, { channelId: thread.channelId, ownerUserId: "owner", turnId: "t-nr-edit" });
    const editDone = await workThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "t-nr-edit",
      status: "completed",
      finalText: "NO_REPLY\n\n",
      blocks: [
        { kind: "tool_call", callId: "e1", name: "edit_file", category: "edit", target: "src/app.ts", status: "completed" },
        { kind: "text", text: "NO_REPLY\n\n" },
      ],
    });
    expect(editDone?.message).not.toBeNull();
    expect(editDone?.message?.content).toBe("");
    const persistedEmbeds = JSON.parse(editDone?.message?.embeds ?? "[]") as Array<{ blocks?: Array<{ kind: string }> }>;
    expect(persistedEmbeds[0]?.blocks?.map((b) => b.kind)).toEqual(["tool_call"]);

    const attentionRows = await workThread.listAttentionWorkThreadsForOwner(db, "owner");
    expect(attentionRows).toHaveLength(1);
    expect(attentionRows[0]).toMatchObject({
      id: thread.channelId,
      unreadCount: 1,
      lastUnreadSeq: editDone?.message?.seq,
    });

    // 4. Local-Win reconcile path also suppresses NO_REPLY\n\n with read-only tools and strips trailing NO_REPLY\n\n on edit turns
    const localSilent = await workThread.reconcileUnsyncedLocalWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "t-local-silent",
      status: "completed",
      finalText: "NO_REPLY\n\n",
      blocks: [
        { kind: "tool_call", callId: "lc1", name: "Bash", category: "command", target: "$ALOOK_CLI inbox pull", status: "completed" },
        { kind: "text", text: "NO_REPLY\n\n" },
      ],
      localOrigin: {
        prompt: "@HelperBot#0003 ping",
        userClientNonce: "local-nr-u1",
      },
    });
    expect(localSilent).toMatchObject({ alreadyPersisted: false, assistantMessage: null });

    const localEdit = await workThread.reconcileUnsyncedLocalWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "t-local-edit",
      status: "completed",
      finalText: "NO_REPLY\n\n",
      blocks: [
        { kind: "tool_call", callId: "le1", name: "edit_file", category: "edit", target: "src/b.ts", status: "completed" },
        { kind: "text", text: "NO_REPLY\n\n" },
      ],
      localOrigin: {
        prompt: "Update b.ts",
        userClientNonce: "local-nr-u2",
      },
    });
    expect(localEdit && !localEdit.alreadyPersisted ? localEdit.assistantMessage?.content : undefined).toBe("");
  });

  it("keeps multi-line/over-200-char Bash NO_REPLY turns persisted, scopes SQLite NO_REPLY exclusion to srv:work-turn:*, and denies soft-deleted work_thread owners (P1-1, P1-3, P2-1)", async () => {
    const { db, sqlite } = database;
    const thread = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      title: "P1-1 P1-3 P2-1 Guard",
      runtime: "claude",
    });

    const prompt = await messageQueries.createMessage(db, {
      id: "wt-guard-u1",
      channelId: thread.channelId,
      authorId: "owner",
      content: "Run cleanup",
      clientNonce: "guard-u1",
    });

    // P1-1: multi-line mutating Bash + NO_REPLY must NOT be dropped by completeWorkTurn
    await workThread.startWorkTurn(db, { channelId: thread.channelId, ownerUserId: "owner", turnId: "t-multiline-bash" });
    const multiDone = await workThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "t-multiline-bash",
      status: "completed",
      finalText: "NO_REPLY\n\n",
      blocks: [
        { kind: "tool_call", callId: "mb1", name: "Bash", category: "command", target: "git status\nrm -rf ./dist", status: "completed" },
        { kind: "text", text: "NO_REPLY\n\n" },
      ],
    });
    expect(multiDone && !multiDone.isDuplicate ? multiDone.message : null).not.toBeNull();

    // P1-3: non-work-turn messages containing NO_REPLY (both non-null and NULL client_nonce) remain visible in SQLite unread queries
    const botNrNonNull = await messageQueries.createMessage(db, {
      id: "wt-bot-nr-1",
      channelId: thread.channelId,
      authorId: "bot-1",
      authorKind: "bot",
      content: "NO_REPLY",
      clientNonce: "bot-msg-nr-1",
    });
    const botNrNullNonce = await messageQueries.createMessage(db, {
      id: "wt-bot-nr-2",
      channelId: thread.channelId,
      authorId: "bot-1",
      authorKind: "bot",
      content: "`NO_REPLY`",
    });

    const attentionAfterBot = await workThread.listAttentionWorkThreadsForOwner(db, "owner");
    expect(attentionAfterBot).toHaveLength(1);
    expect(attentionAfterBot[0]).toMatchObject({
      id: thread.channelId,
      unreadCount: 3,
      lastUnreadSeq: botNrNullNonce.seq,
    });

    const firstAfterMulti = await workThread.getFirstWorkTurnMessageAfterSeq(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      afterSeq: multiDone && !multiDone.isDuplicate ? multiDone.message!.seq : prompt.seq,
      throughSeq: botNrNullNonce.seq,
    });
    expect(firstAfterMulti).toMatchObject({ id: botNrNonNull.id, seq: botNrNonNull.seq });

    const secondAfterBot = await workThread.getFirstWorkTurnMessageAfterSeq(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      afterSeq: botNrNonNull.seq,
      throughSeq: botNrNullNonce.seq,
    });
    expect(secondAfterBot).toMatchObject({ id: botNrNullNonce.id, seq: botNrNullNonce.seq });

    // P2-1: soft-deleted owner fails channelReadableSql even without/with owner membership
    sqlite.prepare('UPDATE "user" SET "deletedAt" = ? WHERE id = ?').run("2026-12-18T00:00:00.000Z", "owner");
    const deletedOwnerReadable = await channelQueries.listReadableChannelsForUser(db, "owner", [thread.channelId]);
    expect(deletedOwnerReadable).toEqual([]);
  });

  it("listRunningWorkThreadsForOwner returns only active non-archived running threads with project names ordered by updatedAt desc", async () => {
    const { db } = database;
    await db.insert(workProject).values({ id: "proj-1", ownerUserId: "owner", machineId: "mach-1", name: "alook", cwd: "/repo/alook" }).run();
    const runProj = await workThread.createWorkThread(db, "owner", { machineId: "mach-1", runtime: "claude", title: "Running project thread", projectId: "proj-1" });
    const runScratch = await workThread.createWorkThread(db, "owner", { machineId: "mach-1", runtime: "claude", title: "Running scratch" });
    const idleThread = await workThread.createWorkThread(db, "owner", { machineId: "mach-1", runtime: "claude", title: "Idle thread" });
    const archivedRunning = await workThread.createWorkThread(db, "owner", { machineId: "mach-1", runtime: "claude", title: "Archived running" });
    await db.insert(communityMachine).values({ id: "mach-other", userId: "stranger", displayName: "Other", status: "online", availableRuntimes: [{ id: "claude", name: "Claude", models: ["claude-sonnet-4-6"] }] }).run();
    const otherOwner = await workThread.createWorkThread(db, "stranger", { machineId: "mach-other", runtime: "claude", title: "Other owner" });

    await db.update(workThreadMeta).set({ status: "running", updatedAt: "2026-12-18T01:00:00.000Z" }).where(eq(workThreadMeta.channelId, runProj.channelId)).run();
    await db.update(workThreadMeta).set({ status: "running", updatedAt: "2026-12-18T02:00:00.000Z" }).where(eq(workThreadMeta.channelId, runScratch.channelId)).run();
    await db.update(workThreadMeta).set({ status: "idle", updatedAt: "2026-12-18T03:00:00.000Z" }).where(eq(workThreadMeta.channelId, idleThread.channelId)).run();
    await db.update(workThreadMeta).set({ status: "running", archivedAt: "2026-12-18T02:30:00.000Z", updatedAt: "2026-12-18T03:00:00.000Z" }).where(eq(workThreadMeta.channelId, archivedRunning.channelId)).run();
    await db.update(workThreadMeta).set({ status: "running", updatedAt: "2026-12-18T04:00:00.000Z" }).where(eq(workThreadMeta.channelId, otherOwner.channelId)).run();

    const rows = await workThread.listRunningWorkThreadsForOwner(db, "owner");
    expect(rows).toEqual([
      { channelId: runScratch.channelId, title: "Running scratch", projectId: null, projectName: null, updatedAt: "2026-12-18T02:00:00.000Z", lastMessageAt: null },
      { channelId: runProj.channelId, title: "Running project thread", projectId: "proj-1", projectName: "alook", updatedAt: "2026-12-18T01:00:00.000Z", lastMessageAt: null },
    ]);
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createMigratedDb } from "../helpers/migrated-db";
import { user } from "../../src/db/schema";
import { communityAttachment, communityChannel, communityMessage, communityMessageAttachment } from "../../src/db/community-schema";
import { communityMachine } from "../../src/db/community-machine-schema";
import { workThreadMeta } from "../../src/db/work-threads-schema";
import {
  WORK_TOOL_DIFF_PREVIEW_MAX_BYTES,
  WORK_TOOL_OUTPUT_PREVIEW_MAX_BYTES,
  WORK_TURN_EMBED_MAX_BYTES,
  applyWorkStreamPatch,
  clampWorkTurnEmbed,
  type WorkTurnEmbed,
} from "../../src/community/work-threads";
import * as workThread from "../../src/db/queries/community/work-thread";
import * as channelQueries from "../../src/db/queries/community/channel";
import * as membersResolver from "../../src/db/queries/community/members-resolver";
import * as dmQueries from "../../src/db/queries/community/dm";
import * as deleteMedia from "../../src/db/queries/community/delete-media";
import * as machineQueries from "../../src/db/queries/community/machine";
import * as botCreation from "../../src/db/queries/community/bot-creation";
import * as serverSetup from "../../src/db/queries/community/server-setup";
import * as accountDeletion from "../../src/db/queries/account-deletion";

describe("work threads on migrated SQLite", () => {
  let database: ReturnType<typeof createMigratedDb>;

  beforeEach(async () => {
    database = createMigratedDb();
    const { db, sqlite } = database;
    await db.insert(user).values([
      { id: "owner", name: "Owner", discriminator: "0001", email: "owner@example.test" },
      { id: "stranger", name: "Stranger", discriminator: "0002", email: "stranger@example.test" },
    ]).run();
    sqlite
      .prepare("UPDATE product_plan_entitlement SET value_json = ? WHERE plan_id = ? AND entitlement_key = ?")
      .run("5", "free", "bots.max");
    await db.insert(communityMachine).values([
      {
        id: "mach-1",
        userId: "owner",
        displayName: "MacBook",
        status: "online",
        availableRuntimes: [{ id: "claude", name: "Claude Code", models: ["claude-sonnet-4-6"] }],
      },
    ]).run();
  });

  afterEach(() => database.sqlite.close());

  it("isolates work_thread channels from DMs, notifications, and strangers, and deletes cleanly", async () => {
    const { db } = database;
    const project = await workThread.upsertWorkProject(db, "owner", {
      machineId: "mach-1",
      name: "alook",
      cwd: "/repo/alook",
      gitBranch: "main",
    });
    const thread = await workThread.createWorkThread(db, "owner", {
      projectId: project.id,
      machineId: "mach-1",
      cwd: project.cwd,
      gitBranch: "main",
      title: "Refactor work threads",
      runtime: "claude",
      model: "claude-sonnet-4-6",
    });

    expect(await dmQueries.listDMs(db, "owner")).toHaveLength(0);
    expect(await channelQueries.resolveChannelAccessContext(db, thread.channelId, "stranger")).toBeNull();
    expect(await channelQueries.resolveChannelAccessContext(db, thread.channelId, "owner")).toMatchObject({
      role: "owner",
      isCreator: true,
      permission: "write",
    });
    expect(await membersResolver.resolveChannelNotificationRecipientUserIds(db, thread.channelId)).toEqual([]);
    expect(await membersResolver.resolveChannelContentRecipientUserIds(db, thread.channelId)).toEqual(["owner"]);

    const deleted = await deleteMedia.deleteChannelWithMedia(db, {
      channelId: thread.channelId,
      serverId: null,
    });
    expect(deleted.deleted).toBe(true);
    expect(await workThread.getWorkThreadForOwner(db, "owner", thread.channelId)).toBeNull();
  });

  it("commits finalized work turns idempotently and enforces storage caps", async () => {
    const { db } = database;
    const thread = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      runtime: "claude",
    });
    await workThread.startWorkTurn(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      turnId: "turn-1",
    });
    await workThread.updateWorkThreadMeta(db, "owner", thread.channelId, {
      title: "Check failing tests",
    });

    const hugeDiff = "x".repeat(WORK_TOOL_DIFF_PREVIEW_MAX_BYTES * 3);
    const hugeOut = "y".repeat(WORK_TOOL_OUTPUT_PREVIEW_MAX_BYTES * 3);
    const first = await workThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "turn-1",
      status: "completed",
      finalText: "All tests pass.",
      resolvedModel: "claude-sonnet-4-6",
      resolvedEffort: "high",
      gitBranch: "feat/work-threads",
      externalSessionId: "sess-1",
      blocks: [
        {
          kind: "tool_call",
          callId: "c1",
          name: "Edit",
          category: "edit",
          target: "src/app.ts",
          diff: { added: 4, removed: 2, preview: hugeDiff },
          outputPreview: hugeOut,
          status: "completed",
          durationMs: 120,
        },
        { kind: "text", text: "All tests pass." },
      ],
    });
    expect(first?.isDuplicate).toBe(false);
    expect(first?.thread.title).toBe("Check failing tests");
    expect(first?.thread.status).toBe("idle");
    expect(first?.thread.externalSessionId).toBe("sess-1");
    const summary = workThread.toWorkThreadSummary(first!.thread);
    expect(summary.externalSessionId).toBe("sess-1");
    expect("ownerUserId" in summary).toBe(false);
    const listed = await workThread.listWorkThreadsForOwner(db, "owner");
    expect(listed[0]?.externalSessionId).toBe("sess-1");

    const retry = await workThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "turn-1",
      status: "completed",
      finalText: "All tests pass.",
      blocks: [{ kind: "text", text: "All tests pass." }],
    });
    expect(retry?.isDuplicate).toBe(true);

    const msgs = await db.select().from(communityMessage).where(eq(communityMessage.channelId, thread.channelId));
    expect(msgs).toHaveLength(1);
    const parsedEmbed = JSON.parse(msgs[0]!.embeds!)[0] as WorkTurnEmbed;
    const tool = parsedEmbed.blocks[0]!;
    expect(tool.kind).toBe("tool_call");
    if (tool.kind === "tool_call") {
      expect(Buffer.byteLength(tool.diff!.preview!, "utf8")).toBeLessThanOrEqual(WORK_TOOL_DIFF_PREVIEW_MAX_BYTES);
      expect(Buffer.byteLength(tool.outputPreview!, "utf8")).toBeLessThanOrEqual(WORK_TOOL_OUTPUT_PREVIEW_MAX_BYTES);
    }

    const oversized = clampWorkTurnEmbed({
      kind: "work_turn",
      turnId: "t-big",
      runtime: "claude",
      status: "completed",
      blocks: Array.from({ length: 40 }, (_, i) => ({
        kind: "tool_call" as const,
        callId: `c-${i}`,
        name: "Bash",
        category: "command" as const,
        outputPreview: "z".repeat(3_500),
        status: "completed" as const,
      })),
    });
    expect(Buffer.byteLength(JSON.stringify(oversized), "utf8")).toBeLessThanOrEqual(WORK_TURN_EMBED_MAX_BYTES);
  });

  it("applies stream patches in-place without sparse holes", () => {
    let blocks = applyWorkStreamPatch([], { op: "reasoning_delta", blockIndex: 0, text: "Plan" });
    blocks = applyWorkStreamPatch(blocks, { op: "reasoning_delta", blockIndex: 0, text: "!" });
    blocks = applyWorkStreamPatch(blocks, {
      op: "tool_upsert",
      blockIndex: 5,
      block: { kind: "tool_call", callId: "call-1", name: "Bash", category: "command", status: "running" },
    });
    blocks = applyWorkStreamPatch(blocks, {
      op: "tool_upsert",
      blockIndex: 1,
      block: { kind: "tool_call", callId: "call-1", name: "Bash", category: "command", status: "completed", durationMs: 42 },
    });
    expect(blocks).toEqual([
      { kind: "reasoning", text: "Plan!" },
      { kind: "tool_call", callId: "call-1", name: "Bash", category: "command", status: "completed", durationMs: 42 },
    ]);
  });

  it("interrupts running work threads on machine deletion and removes work threads on account deletion", async () => {
    const { db } = database;
    const thread = await workThread.createWorkThread(db, "owner", { machineId: "mach-1", runtime: "claude" });
    await workThread.startWorkTurn(db, { channelId: thread.channelId, ownerUserId: "owner", turnId: "turn-del" });

    await machineQueries.deleteMachineForUser(db, "owner", "mach-1");
    const afterMachineDelete = await workThread.getWorkThreadForOwner(db, "owner", thread.channelId);
    expect(afterMachineDelete?.machineId).toBeNull();
    expect(afterMachineDelete?.status).toBe("failed");
    expect(afterMachineDelete?.activeTurnId).toBeNull();

    const snapshot = await accountDeletion.getAccountDeletionSnapshot(db, "owner");
    expect(snapshot).not.toBeNull();
    await accountDeletion.deleteAccountRows(db, snapshot!);
    const remainingChannels = await db.select().from(communityChannel).where(eq(communityChannel.id, thread.channelId));
    const remainingMeta = await db.select().from(workThreadMeta).where(eq(workThreadMeta.channelId, thread.channelId));
    expect(remainingChannels).toHaveLength(0);
    expect(remainingMeta).toHaveLength(0);
  });

  it("supports owner-initiated bot creation and server setup approval cards inside a work_thread", async () => {
    const { db } = database;
    const thread = await workThread.createWorkThread(db, "owner", { machineId: "mach-1", runtime: "claude" });

    const botReq = await botCreation.submitCreationRequest(
      db,
      "owner",
      "owner",
      {
        requestId: "req-bot-1",
        bots: [{ name: "Helper", description: "Work helper", machineId: "mach-1", backendId: "claude", model: "claude-sonnet-4-6" }],
      },
      { targetChannelId: thread.channelId },
    );
    expect(botReq.isNew).toBe(true);
    expect(botReq.row.channelId).toBe(thread.channelId);
    const botApproved = await botCreation.decideCreationRequest(db, "owner", "req-bot-1", "approve");
    expect(botApproved.changed).toBe(true);
    expect(botApproved.row.status).toBe("approved");

    const srvReq = await serverSetup.submitServerSetupRequest(
      db,
      "owner",
      "owner",
      {
        requestId: "req-srv-1",
        name: "Work Space",
        reason: "Organize work threads",
        categories: [{ name: "General", private: false, channels: [{ name: "chat", type: "text" }] }],
      },
      { targetChannelId: thread.channelId },
    );
    expect(srvReq.isNew).toBe(true);
    expect(srvReq.row.channelId).toBe(thread.channelId);
    expect(srvReq.row.spec.members).toEqual([
      expect.objectContaining({ userId: "owner", isBot: false, isOwner: true }),
    ]);
    const srvApproved = await serverSetup.decideServerSetupRequest(db, "owner", "req-srv-1", "approve");
    expect(srvApproved.changed).toBe(true);
    expect(srvApproved.row.status).toBe("approved");
  });

  it("covers project updates, thread updates, session updates, fail/interrupt, and attachment ownership checks", async () => {
    const { db } = database;
    const p1 = await workThread.upsertWorkProject(db, "owner", {
      machineId: "mach-1",
      name: "demo",
      cwd: "/repo/demo",
      gitBranch: "main",
    });
    const p1Updated = await workThread.upsertWorkProject(db, "owner", {
      machineId: "mach-1",
      name: "demo-renamed",
      cwd: "/repo/demo",
      gitBranch: "dev",
    });
    expect(p1Updated.id).toBe(p1.id);
    expect(p1Updated.name).toBe("demo-renamed");

    const p1Patched = await workThread.updateWorkProject(db, "owner", p1.id, {
      defaultRuntime: "claude",
      defaultModel: "claude-sonnet-4-6",
      defaultEffort: "medium",
    });
    expect(p1Patched?.defaultEffort).toBe("medium");

    const thread = await workThread.createWorkThread(db, "owner", {
      projectId: p1.id,
      machineId: "mach-1",
      cwd: "/repo/demo",
      runtime: "claude",
      title: "Initial",
    });
    expect(await workThread.listWorkThreadsForOwner(db, "owner")).toHaveLength(1);
    await db.insert(communityAttachment).values({
      id: "att-wt-1",
      uploaderId: "owner",
      r2Key: "community/att-wt-1.png",
      filename: "shot.png",
      contentType: "image/png",
      size: 128,
    }).run();
    const otherThread = await workThread.createWorkThread(db, "owner", { machineId: "mach-1", runtime: "claude" });
    await db.insert(communityMessage).values({
      id: "msg-att-1",
      authorId: "owner",
      channelId: thread.channelId,
      content: "",
      seq: 99,
    }).run();
    await db.insert(communityMessageAttachment).values({ messageId: "msg-att-1", attachmentId: "att-wt-1", position: 0 }).run();
    expect((await workThread.getWorkThreadAttachmentById(db, thread.channelId, "att-wt-1"))?.id).toBe("att-wt-1");
    expect(await workThread.getWorkThreadAttachmentById(db, otherThread.channelId, "att-wt-1")).toBeNull();

    const renamed = await workThread.updateWorkThreadMeta(db, "owner", thread.channelId, {
      title: "Updated title",
      runtime: "codex-app",
      model: "gpt-5.4",
      effort: "high",
    });
    expect(renamed.ok).toBe(true);
    if (renamed.ok) {
      expect(renamed.thread.title).toBe("Updated title");
      expect(renamed.thread.runtime).toBe("codex-app");
      expect(renamed.runtimeChanged).toBe(true);
    }

    await workThread.startWorkTurn(db, { channelId: thread.channelId, ownerUserId: "owner", turnId: "t-sess" });
    const recorded = await workThread.recordWorkSession(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "t-sess",
      externalSessionId: "ext-1",
      resolvedModel: "gpt-5.4",
      resolvedEffort: "high",
      gitBranch: "feat/branch",
    });
    expect(recorded?.gitBranch).toBe("feat/branch");

    await workThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "t-sess",
      status: "completed",
      finalText: "Done",
      gitBranch: "feat/branch-2",
      blocks: [{ kind: "text", text: "Done" }],
    });

    await workThread.startWorkTurn(db, { channelId: thread.channelId, ownerUserId: "owner", turnId: "t-fail" });
    const failed = await workThread.failWorkTurn(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      turnId: "t-fail",
      error: "Machine offline",
    });
    expect(failed?.status).toBe("failed");

    expect(await workThread.deleteWorkProject(db, "owner", p1.id)).toBe(true);
  });

  it("enforces maxBytes even with JSON-escaped control characters in error and rejects srv: forward nonces", async () => {
    const { clampWorkTurnEmbed, ForwardMessagesRequestSchema } = await import("../../src");
    const ansiError = "\u0000".repeat(2000);
    const clamped = clampWorkTurnEmbed(
      {
        kind: "work_turn",
        turnId: "t-err",
        runtime: "claude",
        model: null,
        effort: null,
        status: "failed",
        error: ansiError,
        blocks: [{ kind: "text", text: "x".repeat(500) }],
      },
      512,
    );
    expect(new TextEncoder().encode(JSON.stringify(clamped)).byteLength).toBeLessThanOrEqual(512);
    expect(
      ForwardMessagesRequestSchema.safeParse({
        sourceChannelId: "c1",
        messageIds: ["m1"],
        targetChannelId: "c2",
        nonce: "srv:work-turn:spoof",
      }).success,
    ).toBe(false);
  });

  it("supports pin/archive filtering, waiting_input transitions, follow-up queue drain, usage persistence, and reconnect reconciliation", async () => {
    const { db } = database;
    const tActive = await workThread.createWorkThread(db, "owner", { machineId: "mach-1", runtime: "claude", title: "Active" });
    const tOrphan = await workThread.createWorkThread(db, "owner", { machineId: "mach-1", runtime: "codex", title: "Orphan" });

    // Pin & archive filtering
    const pinned = await workThread.updateWorkThreadMeta(db, "owner", tActive.channelId, { pinned: true });
    expect(pinned.ok && pinned.thread.pinnedAt).toBeTruthy();
    const archived = await workThread.updateWorkThreadMeta(db, "owner", tOrphan.channelId, { archived: true });
    expect(archived.ok && archived.thread.archivedAt).toBeTruthy();
    const activeOnly = await workThread.listWorkThreadsForOwner(db, "owner");
    expect(activeOnly.map((t) => t.channelId)).toEqual([tActive.channelId]);
    const withArchived = await workThread.listWorkThreadsForOwner(db, "owner", { includeArchived: true });
    expect(withArchived).toHaveLength(2);

    // Waiting input + usage persistence
    await workThread.startWorkTurn(db, { channelId: tActive.channelId, ownerUserId: "owner", turnId: "t-wait" });
    await workThread.startWorkTurn(db, { channelId: tOrphan.channelId, ownerUserId: "owner", turnId: "t-dead" });
    const waiting = await workThread.setWorkThreadWaitingInput(db, {
      channelId: tActive.channelId,
      machineId: "mach-1",
      turnId: "t-wait",
      waiting: true,
    });
    expect(waiting?.status).toBe("waiting_input");
    const withUsage = await workThread.recordWorkSession(db, {
      channelId: tActive.channelId,
      machineId: "mach-1",
      turnId: "t-wait",
      usage: { inputTokens: 1200, outputTokens: 300, contextTokens: 4500, contextWindow: 200_000, contextPercent: 2.3 },
    });
    expect(withUsage?.lastUsage?.inputTokens).toBe(1200);

    // Reconcile preserves daemon-reported active turn and fails genuinely orphaned turn
    const rec = await workThread.reconcileMachineWorkThreads(db, {
      machineId: "mach-1",
      activeTurns: [{ channelId: tActive.channelId, turnId: "t-wait", waiting: false }],
      reason: "Daemon restarted",
    });
    expect(rec.reconciledActive.map((t) => t.channelId)).toEqual([tActive.channelId]);
    expect(rec.reconciledActive[0]?.status).toBe("running");
    expect(rec.reconciledFailed.map((t) => t.channelId)).toEqual([tOrphan.channelId]);
    expect(rec.reconciledFailed[0]?.status).toBe("failed");

    // Queue enqueue, dequeue, and atomic pop-and-start after turn completion
    const q1 = await workThread.enqueueWorkPrompt(db, {
      channelId: tActive.channelId,
      ownerUserId: "owner",
      item: { id: "q1", content: "first follow-up", createdAt: new Date().toISOString() },
    });
    expect(q1.ok).toBe(true);
    const q2 = await workThread.enqueueWorkPrompt(db, {
      channelId: tActive.channelId,
      ownerUserId: "owner",
      item: { id: "q2", content: "second follow-up", createdAt: new Date().toISOString() },
    });
    expect(q2.ok).toBe(true);
    const afterDequeue = await workThread.dequeueWorkPrompt(db, {
      channelId: tActive.channelId,
      ownerUserId: "owner",
      queueId: "q2",
    });
    expect(afterDequeue?.queuedPrompts).toHaveLength(1);

    await workThread.completeWorkTurn(db, {
      channelId: tActive.channelId,
      machineId: "mach-1",
      turnId: "t-wait",
      status: "completed",
      finalText: "Turn 1 complete",
      usage: { inputTokens: 1500, outputTokens: 420 },
      blocks: [{ kind: "text", text: "Turn 1 complete" }],
    });
    const popped = await workThread.popAndStartQueuedWorkTurn(db, {
      channelId: tActive.channelId,
      machineId: "mach-1",
      turnId: "t-next",
    });
    expect(popped?.prompt.content).toBe("first follow-up");
    expect(popped?.thread.status).toBe("running");
    expect(popped?.thread.activeTurnId).toBe("t-next");
    expect(popped?.thread.queuedPrompts).toHaveLength(0);
    expect(popped?.message.content).toBe("first follow-up");
  });

  it("reconciles unsynced local work turns idempotently with auto-title and enforces machine ownership", async () => {
    const { db } = database;
    const project = await workThread.upsertWorkProject(db, "owner", {
      machineId: "mach-1",
      name: "local-sync-repo",
      cwd: "/repo/local-sync",
      gitBranch: "main",
    });
    const thread = await workThread.createWorkThread(db, "owner", {
      projectId: project.id,
      machineId: "mach-1",
      cwd: project.cwd,
      gitBranch: "main",
      runtime: "claude",
    });

    // Cloud /send never reached D1 (activeTurnId is null), so requireActiveTurn returns null.
    const skipped = await workThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "local_turn_01",
      status: "completed",
      finalText: "Fixed it.",
      blocks: [{ kind: "text", text: "Fixed it." }],
      requireActiveTurn: true,
    });
    expect(skipped).toBeNull();

    // Wrong machine is rejected before reading/writing messages.
    const wrongMachine = await workThread.reconcileUnsyncedLocalWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-other",
      turnId: "local_turn_01",
      status: "completed",
      finalText: "Spoofed",
      blocks: [{ kind: "text", text: "Spoofed" }],
      localOrigin: { prompt: "Spoofed prompt", clientNonce: "cn-spoof" },
    });
    expect(wrongMachine).toBeNull();
    expect(await db.select().from(communityMessage).where(eq(communityMessage.channelId, thread.channelId))).toHaveLength(0);

    // Happy path: persists user message + auto-title + assistant reply + metadata.
    const reconciled = await workThread.reconcileUnsyncedLocalWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "local_turn_01",
      status: "completed",
      finalText: "Fixed it.",
      resolvedModel: "claude-opus-4-6",
      resolvedEffort: "high",
      gitBranch: "feat/local-sync",
      externalSessionId: "ext-local-1",
      usage: { inputTokens: 800, outputTokens: 200 },
      blocks: [{ kind: "text", text: "Fixed it." }],
      localOrigin: {
        prompt: "Fix flaky test\nMore details below",
        clientNonce: "cn-local-1",
      },
    });
    expect(reconciled).not.toBeNull();
    expect(reconciled?.alreadyPersisted).toBe(false);
    if (reconciled && !reconciled.alreadyPersisted) {
      expect(reconciled.userMessage?.content).toBe("Fix flaky test\nMore details below");
      expect(reconciled.userMessage?.clientNonce).toBe("cn-local-1");
      expect(reconciled.assistantMessage?.content).toBe("Fixed it.");
      expect(reconciled.userMessage!.seq).toBeLessThan(reconciled.assistantMessage!.seq);
      expect(reconciled.thread.title).toBe("Fix flaky test");
      expect(reconciled.thread.externalSessionId).toBe("ext-local-1");
      expect(reconciled.thread.model).toBe("claude-opus-4-6");
      expect(reconciled.thread.lastUsage?.inputTokens).toBe(800);
      expect(reconciled.thread.status).toBe("idle");
      expect(reconciled.thread.activeTurnId).toBeNull();
      expect(reconciled.thread.lastMessageAt).toBeTruthy();
    }
    expect((await workThread.getWorkProjectForOwner(db, "owner", project.id))?.gitBranch).toBe("feat/local-sync");

    // Duplicate turnId replay is idempotent (no duplicate messages).
    const dupTurn = await workThread.reconcileUnsyncedLocalWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "local_turn_01",
      status: "completed",
      finalText: "Fixed it.",
      blocks: [{ kind: "text", text: "Fixed it." }],
      localOrigin: { prompt: "Fix flaky test\nMore details below", clientNonce: "cn-local-1" },
    });
    expect(dupTurn?.alreadyPersisted).toBe(true);
    expect(await db.select().from(communityMessage).where(eq(communityMessage.channelId, thread.channelId))).toHaveLength(2);

    // Duplicate user clientNonce with a new turnId does not duplicate the user message.
    const dupUserNonce = await workThread.reconcileUnsyncedLocalWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "local_turn_02",
      status: "failed",
      finalText: "",
      error: "CLI exited 1",
      blocks: [],
      localOrigin: { prompt: "Fix flaky test\nMore details below", clientNonce: "cn-local-1" },
    });
    expect(dupUserNonce?.alreadyPersisted).toBe(false);
    if (dupUserNonce && !dupUserNonce.alreadyPersisted) {
      expect(dupUserNonce.userMessage).toBeNull();
      expect(dupUserNonce.assistantMessage).not.toBeNull();
      expect(dupUserNonce.thread.status).toBe("failed");
      expect(dupUserNonce.thread.lastError).toBe("CLI exited 1");
    }
    expect(await db.select().from(communityMessage).where(eq(communityMessage.channelId, thread.channelId))).toHaveLength(3);
  });

  it("validates shared local-bridge IPC schemas and local-dispatch HTTP extensions", async () => {
    const shared = await import("../../src");
    expect(shared.WORK_LOCAL_MACHINE_HEADER).toBe("x-alook-local-machine-id");
    expect(shared.SendWorkTurnSchema.safeParse({
      content: "hello",
      turnId: "turn_abc12345",
      steerId: "steer_abc12345",
      localDispatched: true,
    }).success).toBe(true);
    expect(shared.SendWorkTurnSchema.safeParse({
      content: "hello",
      turnId: "bad",
    }).success).toBe(false);
    expect(shared.RespondWorkInputSchema.safeParse({
      requestId: "req-1",
      turnId: "turn_abc12345",
      approved: true,
      localDispatched: true,
    }).success).toBe(true);
    expect(shared.LocalBridgeWorkSendRequestSchema.safeParse({
      machineId: "mach-1",
      channelId: "wt-1",
      turnId: "turn_abc12345",
      prompt: "run build",
      clientNonce: "cn-1",
      runtime: "claude",
      cwd: "/repo",
      model: null,
      effort: "medium",
      externalSessionId: null,
      sessionKey: "sk-1",
    }).success).toBe(true);
    expect(shared.LocalBridgeWorkFrameSchema.safeParse({
      type: "work:turn_done",
      channelId: "wt-1",
      turnId: "turn_abc12345",
      status: "completed",
      blocks: [{ kind: "text", text: "ok" }],
      finalText: "ok",
      localOrigin: { prompt: "run build", clientNonce: "cn-1" },
    }).success).toBe(true);
    expect(shared.LocalBridgeWorkSnapshotResponseSchema.safeParse({
      ok: true,
      channelId: "wt-1",
      live: null,
      terminal: null,
    }).success).toBe(true);

    // P1-3: localDispatched requires turnId for send mode, but NOT for steer mode
    expect(shared.SendWorkTurnSchema.safeParse({
      content: "hello",
      localDispatched: true,
    }).success).toBe(false);
    expect(shared.SendWorkTurnSchema.safeParse({
      content: "hello",
      mode: "send",
      localDispatched: true,
    }).success).toBe(false);
    expect(shared.SendWorkTurnSchema.safeParse({
      content: "steer without turnId",
      mode: "steer",
      steerId: "steer_abc12345",
      localDispatched: true,
    }).success).toBe(true);

    // P2-4: prompt cap consistency aligned to WORK_TURN_PROMPT_MAX_LENGTH (16,000)
    const maxPrompt = "a".repeat(shared.WORK_TURN_PROMPT_MAX_LENGTH);
    const overPrompt = "a".repeat(shared.WORK_TURN_PROMPT_MAX_LENGTH + 1);
    expect(shared.WorkLocalOriginSchema.safeParse({ prompt: maxPrompt }).success).toBe(true);
    expect(shared.WorkLocalOriginSchema.safeParse({ prompt: overPrompt }).success).toBe(false);
    expect(shared.LocalBridgeWorkSendRequestSchema.safeParse({
      machineId: "mach-1",
      channelId: "wt-1",
      turnId: "turn_abc12345",
      prompt: maxPrompt,
      runtime: "claude",
    }).success).toBe(true);
    expect(shared.LocalBridgeWorkSendRequestSchema.safeParse({
      machineId: "mach-1",
      channelId: "wt-1",
      turnId: "turn_abc12345",
      prompt: overPrompt,
      runtime: "claude",
    }).success).toBe(false);
  });

  it("enforces P1-2/P1-3/P1-4/P1-5/P2-1 DB invariants: queue CAS/gates, completed turnId NOT EXISTS, runtime/archive guards, waiting_input deleteMachine, and localOrigin attachment hydration", async () => {
    const { db } = database;
    const thread = await workThread.createWorkThread(db, "owner", {
      machineId: "mach-1",
      runtime: "claude",
      title: "Original",
    });

    // P1-2: enqueueWorkPrompt rejects non-busy thread with not_busy
    const notBusyRes = await workThread.enqueueWorkPrompt(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      item: { id: "q-idle", content: "too late", createdAt: new Date().toISOString() },
    });
    expect(notBusyRes).toEqual({ ok: false, reason: "not_busy" });

    // Start a turn -> runtime change rejected atomically while running or waiting_input (P1-4)
    await workThread.startWorkTurn(db, { channelId: thread.channelId, ownerUserId: "owner", turnId: "turn_guard_01" });
    await workThread.recordWorkSession(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "turn_guard_01",
      externalSessionId: "ext-orig",
    });
    const busyRuntimePatch = await workThread.updateWorkThreadMeta(db, "owner", thread.channelId, {
      runtime: "codex-app",
      title: "Should not apply",
    });
    expect(busyRuntimePatch).toEqual({ ok: false, reason: "turn_active" });
    const afterRejectedPatch = await workThread.getWorkThreadForOwner(db, "owner", thread.channelId);
    expect(afterRejectedPatch?.runtime).toBe("claude");
    expect(afterRejectedPatch?.title).toBe("Original");
    expect(afterRejectedPatch?.externalSessionId).toBe("ext-orig");

    // Transition to waiting_input -> runtime change still rejected
    await workThread.setWorkThreadWaitingInput(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "turn_guard_01",
      waiting: true,
    });
    expect(
      await workThread.updateWorkThreadMeta(db, "owner", thread.channelId, { runtime: "codex-app" }),
    ).toEqual({ ok: false, reason: "turn_active" });

    // P1-2: enqueue succeeds while waiting_input; concurrent enqueues via CAS preserve both items
    const [enqA, enqB] = await Promise.all([
      workThread.enqueueWorkPrompt(db, {
        channelId: thread.channelId,
        ownerUserId: "owner",
        item: { id: "q-a", content: "first", createdAt: new Date().toISOString() },
      }),
      workThread.enqueueWorkPrompt(db, {
        channelId: thread.channelId,
        ownerUserId: "owner",
        item: { id: "q-b", content: "second", createdAt: new Date().toISOString() },
      }),
    ]);
    expect(enqA.ok).toBe(true);
    expect(enqB.ok).toBe(true);
    const queuedAfter = await workThread.getWorkThreadForOwner(db, "owner", thread.channelId);
    expect(queuedAfter?.queuedPrompts?.map((q) => q.id).sort()).toEqual(["q-a", "q-b"]);

    // Complete turn -> P1-3: startWorkTurn cannot re-claim already-completed turnId
    await workThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach-1",
      turnId: "turn_guard_01",
      status: "completed",
      finalText: "Done 1",
      blocks: [{ kind: "text", text: "Done 1" }],
    });
    const reClaim = await workThread.startWorkTurn(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      turnId: "turn_guard_01",
    });
    expect(reClaim).toBeNull();

    // P1-2: archived thread cannot pop queued prompt, and archive clears queued_json (P1-4)
    const archivedThread = await workThread.createWorkThread(db, "owner", { machineId: "mach-1", runtime: "claude" });
    await workThread.startWorkTurn(db, { channelId: archivedThread.channelId, ownerUserId: "owner", turnId: "turn_arch_01" });
    await workThread.enqueueWorkPrompt(db, {
      channelId: archivedThread.channelId,
      ownerUserId: "owner",
      item: { id: "q-arch", content: "queued before archive", createdAt: new Date().toISOString() },
    });
    const archPatch = await workThread.updateWorkThreadMeta(db, "owner", archivedThread.channelId, { archived: true });
    expect(archPatch.ok).toBe(true);
    if (archPatch.ok) {
      expect(archPatch.thread.queuedPrompts).toEqual([]);
      expect(archPatch.previousActiveTurnId).toBe("turn_arch_01");
    }
    await workThread.completeWorkTurn(db, {
      channelId: archivedThread.channelId,
      machineId: "mach-1",
      turnId: "turn_arch_01",
      status: "completed",
      finalText: "done",
      blocks: [],
    });
    // Even if queuedJson were manually present on an archived idle thread, popAndStartQueuedWorkTurn skips it.
    await db
      .update(workThreadMeta)
      .set({ queuedJson: JSON.stringify([{ id: "q-stale", content: "stale", createdAt: new Date().toISOString() }]) })
      .where(eq(workThreadMeta.channelId, archivedThread.channelId))
      .run();
    expect(
      await workThread.popAndStartQueuedWorkTurn(db, {
        channelId: archivedThread.channelId,
        machineId: "mach-1",
        turnId: "turn_arch_pop",
      }),
    ).toBeNull();

    // P1-2: popAndStartQueuedWorkTurn rolls back via failWorkTurn if createMessage fails (e.g. unowned attachment conflict)
    const rollbackThread = await workThread.createWorkThread(db, "owner", { machineId: "mach-1", runtime: "claude" });
    await workThread.startWorkTurn(db, { channelId: rollbackThread.channelId, ownerUserId: "owner", turnId: "turn_rb_01" });
    await workThread.enqueueWorkPrompt(db, {
      channelId: rollbackThread.channelId,
      ownerUserId: "owner",
      item: {
        id: "q-bad-att",
        content: "with deleted attachment",
        attachments: [{ id: "att-nonexistent", filename: "gone.png", contentType: "image/png", size: 10 }],
        createdAt: new Date().toISOString(),
      },
    });
    await workThread.completeWorkTurn(db, {
      channelId: rollbackThread.channelId,
      machineId: "mach-1",
      turnId: "turn_rb_01",
      status: "completed",
      finalText: "ok",
      blocks: [],
    });
    await expect(
      workThread.popAndStartQueuedWorkTurn(db, {
        channelId: rollbackThread.channelId,
        machineId: "mach-1",
        turnId: "turn_rb_02",
      }),
    ).rejects.toThrow();
    const afterRollback = await workThread.getWorkThreadForOwner(db, "owner", rollbackThread.channelId);
    expect(afterRollback?.status).toBe("failed");
    expect(afterRollback?.activeTurnId).toBeNull();

    // P2-1: reconcileUnsyncedLocalWorkTurn validates & hydrates attachments via getOwnedAttachmentById & deduplicates IDs
    await db.insert(communityAttachment).values([
      {
        id: "att-owned-1",
        uploaderId: "owner",
        r2Key: "community/att-owned-1.png",
        filename: "real-name.png",
        contentType: "image/png",
        size: 4096,
      },
      {
        id: "att-stranger-1",
        uploaderId: "stranger",
        r2Key: "community/att-stranger-1.png",
        filename: "secret.png",
        contentType: "image/png",
        size: 999,
      },
    ]).run();
    const localSyncThread = await workThread.createWorkThread(db, "owner", { machineId: "mach-1", runtime: "claude" });
    const synced = await workThread.reconcileUnsyncedLocalWorkTurn(db, {
      channelId: localSyncThread.channelId,
      machineId: "mach-1",
      turnId: "turn_local_att",
      status: "completed",
      finalText: "Reviewed image",
      blocks: [{ kind: "text", text: "Reviewed image" }],
      localOrigin: {
        prompt: "Check this image",
        attachments: [
          { id: "att-owned-1", filename: "spoofed.txt", contentType: "text/plain", size: 1 },
          { id: "att-owned-1", filename: "dup.txt", contentType: "text/plain", size: 2 },
          { id: "att-stranger-1", filename: "stolen.png", contentType: "image/png", size: 999 },
        ],
      },
    });
    expect(synced && !synced.alreadyPersisted).toBe(true);
    if (synced && !synced.alreadyPersisted) {
      expect(synced.userAttachments).toEqual([
        { id: "att-owned-1", filename: "real-name.png", contentType: "image/png", size: 4096 },
      ]);
      const linked = await db
        .select()
        .from(communityMessageAttachment)
        .where(eq(communityMessageAttachment.messageId, synced.userMessage!.id));
      expect(linked.map((r) => r.attachmentId)).toEqual(["att-owned-1"]);
    }

    // P1-5: deleteMachineForUser also fails waiting_input work threads
    const waitingThread = await workThread.createWorkThread(db, "owner", { machineId: "mach-1", runtime: "claude" });
    await workThread.startWorkTurn(db, { channelId: waitingThread.channelId, ownerUserId: "owner", turnId: "turn_wait_del" });
    await workThread.setWorkThreadWaitingInput(db, {
      channelId: waitingThread.channelId,
      machineId: "mach-1",
      turnId: "turn_wait_del",
      waiting: true,
    });
    await machineQueries.deleteMachineForUser(db, "owner", "mach-1");
    const afterWaitDel = await workThread.getWorkThreadForOwner(db, "owner", waitingThread.channelId);
    expect(afterWaitDel?.machineId).toBeNull();
    expect(afterWaitDel?.status).toBe("failed");
    expect(afterWaitDel?.activeTurnId).toBeNull();
  });
});

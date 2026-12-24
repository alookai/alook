import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createMigratedDb } from "../helpers/migrated-db";
import { user } from "../../src/db/schema";
import {
  communityAttachment,
  communityChannel,
  communityMention,
  communityMessage,
  communityMessageAttachment,
} from "../../src/db/community-schema";
import { communityPage } from "../../src/db/page-schema";
import { communityBotBinding, communityMachine } from "../../src/db/community-machine-schema";
import { workThreadDailyTokenUsage, workThreadMeta } from "../../src/db/work-threads-schema";
import {
  WORK_THREAD_MAX_RETAINED_TURN_META,
  WORK_TOOL_DIFF_PREVIEW_MAX_BYTES,
  WORK_TOOL_OUTPUT_PREVIEW_MAX_BYTES,
  WORK_TURN_EMBED_MAX_BYTES,
  WorkTurnEmbedSchema,
  applyWorkStreamPatch,
  clampWorkTurnEmbed,
  type WorkTurnBlock,
  type WorkTurnEmbed,
} from "../../src/community/work-threads";
import * as workThread from "../../src/db/queries/community/work-thread";
import { resolveAndAuthorize } from "../../src/community/kernel";
import { createAssistantWorkMessageWithAttachmentFallback } from "../../src/db/queries/community/work-thread-local-sync";
import { computeRetainedMetaWindow } from "../../src/db/queries/community/work-thread-meta-retention";
import * as messageQueries from "../../src/db/queries/community/message";
import * as inboxQueries from "../../src/db/queries/community/inbox";
import * as channelQueries from "../../src/db/queries/community/channel";
import * as membersResolver from "../../src/db/queries/community/members-resolver";
import * as dmQueries from "../../src/db/queries/community/dm";
import * as deleteMedia from "../../src/db/queries/community/delete-media";
import * as machineQueries from "../../src/db/queries/community/machine";
import * as botCreation from "../../src/db/queries/community/bot-creation";
import * as serverSetup from "../../src/db/queries/community/server-setup";
import * as accountDeletion from "../../src/db/queries/account-deletion";
import * as attachmentQueries from "../../src/db/queries/community/attachment";
import * as groupDmQueries from "../../src/db/queries/community/group-dm";
import * as notificationSettingQueries from "../../src/db/queries/community/notification-setting";
import * as agentInbox from "../../src/db/queries/community/agent-inbox";
import * as notificationEligibility from "../../src/db/queries/community/notification-eligibility";
import { requireMessageSurfaceAccess } from "../../src/community/permissions";

type TestDb = ReturnType<typeof createMigratedDb>["db"];
type DailyUsageInsert = typeof workThreadDailyTokenUsage.$inferInsert;

function makeUsageRow(
  day: string,
  overrides: Partial<DailyUsageInsert> & {
    inputTokens: number;
    outputTokens: number;
    activeMs: number;
    breakdownEntries?: unknown[];
  },
): DailyUsageInsert {
  const { breakdownEntries, ...rest } = overrides;
  return {
    machineId: "mach-1",
    ownerUserId: "owner",
    day,
    cacheTokens: 0,
    breakdowns: breakdownEntries ? JSON.stringify(breakdownEntries) : null,
    updatedAt: `${day}T12:00:00.000Z`,
    ...rest,
  };
}

function makeTestAttachment(
  db: TestDb,
  filename: string,
  overrides: Partial<Parameters<typeof attachmentQueries.createAttachment>[1]> = {},
) {
  return attachmentQueries.createAttachment(db, {
    uploaderId: "owner",
    r2Key: `wt/${filename}`,
    filename,
    contentType: filename.endsWith(".png") ? "image/png" : filename.endsWith(".html") ? "text/html" : "text/plain",
    size: 16,
    ...overrides,
  });
}

function createOwnerThread(
  db: TestDb,
  overrides: Partial<Parameters<typeof workThread.createWorkThread>[2]> = {},
) {
  return workThread.createWorkThread(db, "owner", {
    machineId: "mach-1",
    runtime: "claude",
    ...overrides,
  });
}

function startOwnerTurn(
  db: TestDb,
  channelId: string,
  turnId: string,
  overrides: Partial<Parameters<typeof workThread.startWorkTurn>[1]> = {},
) {
  return workThread.startWorkTurn(db, {
    channelId,
    ownerUserId: "owner",
    turnId,
    ...overrides,
  });
}

function completeOwnerTurn(
  db: TestDb,
  channelId: string,
  turnId: string,
  overrides: Partial<Parameters<typeof workThread.completeWorkTurn>[1]> = {},
) {
  const { finalText = "", blocks, ...rest } = overrides;
  return workThread.completeWorkTurn(db, {
    channelId,
    machineId: "mach-1",
    turnId,
    status: "completed" as const,
    finalText,
    blocks: blocks ?? (finalText ? [{ kind: "text" as const, text: finalText }] : []),
    ...rest,
  });
}

async function seedWorkTurn(
  db: TestDb,
  channelId: string,
  turnId: string,
  overrides: Partial<Parameters<typeof workThread.completeWorkTurn>[1]> & {
    start?: Partial<Parameters<typeof workThread.startWorkTurn>[1]>;
  } = {},
) {
  const { start, ...completeOverrides } = overrides;
  await startOwnerTurn(db, channelId, turnId, start);
  return completeOwnerTurn(db, channelId, turnId, completeOverrides);
}

function reconcileLocalTurn(
  db: TestDb,
  channelId: string,
  turnId: string,
  localOrigin: Parameters<typeof workThread.reconcileUnsyncedLocalWorkTurn>[1]["localOrigin"],
  overrides: Partial<Parameters<typeof workThread.reconcileUnsyncedLocalWorkTurn>[1]> = {},
) {
  const { finalText = "", blocks, ...rest } = overrides;
  return workThread.reconcileUnsyncedLocalWorkTurn(db, {
    channelId,
    machineId: "mach-1",
    turnId,
    status: "completed" as const,
    finalText,
    blocks: blocks ?? (finalText ? [{ kind: "text" as const, text: finalText }] : []),
    localOrigin,
    ...rest,
  });
}

function sendOwnerMessage(
  db: TestDb,
  channelId: string,
  content: string,
  overrides: Partial<Parameters<typeof messageQueries.createMessage>[1]> = {},
) {
  return messageQueries.createMessage(db, {
    channelId,
    authorId: "owner",
    authorKind: "human" as const,
    content,
    ...overrides,
  });
}

function enqueueOwnerPrompt(
  db: TestDb,
  channelId: string,
  item: Omit<Parameters<typeof workThread.enqueueWorkPrompt>[1]["item"], "createdAt"> & { createdAt?: string },
) {
  return workThread.enqueueWorkPrompt(db, {
    channelId,
    ownerUserId: "owner",
    item: { createdAt: new Date().toISOString(), ...item },
  });
}

async function readRawMessage(db: TestDb, messageId: string) {
  const rows = await db
    .select({
      id: communityMessage.id,
      seq: communityMessage.seq,
      content: communityMessage.content,
      embeds: communityMessage.embeds,
      deletedAt: communityMessage.deletedAt,
    })
    .from(communityMessage)
    .where(eq(communityMessage.id, messageId));
  const row = rows[0];
  expect(row).toBeDefined();
  return row!;
}

async function readParsedWorkTurn(db: TestDb, messageId: string) {
  const row = await readRawMessage(db, messageId);
  const rawEmbeds = JSON.parse(row.embeds!) as unknown[];
  expect(rawEmbeds).toHaveLength(1);
  return { content: row.content, deletedAt: row.deletedAt, embed: WorkTurnEmbedSchema.parse(rawEmbeds[0]) };
}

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
    expect((await resolveAndAuthorize(db, { kind: "channel_id", channelId: thread.channelId, accountId: "stranger" })).ok).toBe(false);
    expect(await resolveAndAuthorize(db, { kind: "channel_id", channelId: thread.channelId, accountId: "owner" })).toMatchObject({
      ok: true,
      resolved: { channel: { id: thread.channelId, type: "work_thread" }, canManage: true, canWrite: true },
    });
    expect(await membersResolver.resolveChannelNotificationRecipientUserIds(db, thread.channelId)).toEqual(["owner"]);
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
    const thread = await createOwnerThread(db);
    await startOwnerTurn(db, thread.channelId, "turn-1");
    await workThread.updateWorkThreadMeta(db, "owner", thread.channelId, {
      title: "Check failing tests",
    });

    const hugeDiff = "x".repeat(WORK_TOOL_DIFF_PREVIEW_MAX_BYTES * 3);
    const hugeOut = "y".repeat(WORK_TOOL_OUTPUT_PREVIEW_MAX_BYTES * 3);
    const first = await completeOwnerTurn(db, thread.channelId, "turn-1", {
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

    const retry = await completeOwnerTurn(db, thread.channelId, "turn-1", { finalText: "All tests pass." });
    expect(retry?.isDuplicate).toBe(true);

    const msgs = await db.select().from(communityMessage).where(eq(communityMessage.channelId, thread.channelId));
    expect(msgs).toHaveLength(1);
    const parsedEmbed = JSON.parse(msgs[0]!.embeds!)[0] as WorkTurnEmbed;
    const tool = parsedEmbed.blocks[0]!;
    expect(tool.kind).toBe("tool_call");
    if (tool.kind === "tool_call") {
      expect(tool.target).toBe("src/app.ts");
      expect(tool.diff).toBeUndefined();
      expect(tool.outputPreview).toBeUndefined();
    }

    const clampedPreview = clampWorkTurnEmbed({
      kind: "work_turn",
      turnId: "t-clamp",
      runtime: "claude",
      status: "completed",
      blocks: [
        {
          kind: "tool_call",
          callId: "c-clamp",
          name: "Edit",
          category: "edit",
          target: "src/app.ts",
          diff: { added: 4, removed: 2, preview: hugeDiff },
          outputPreview: hugeOut,
          status: "completed",
        },
      ],
    });
    const clampedTool = clampedPreview.blocks[0]!;
    expect(clampedTool.kind).toBe("tool_call");
    if (clampedTool.kind === "tool_call") {
      expect(Buffer.byteLength(clampedTool.diff!.preview!, "utf8")).toBeLessThanOrEqual(WORK_TOOL_DIFF_PREVIEW_MAX_BYTES);
      expect(Buffer.byteLength(clampedTool.outputPreview!, "utf8")).toBeLessThanOrEqual(WORK_TOOL_OUTPUT_PREVIEW_MAX_BYTES);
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
    const thread = await createOwnerThread(db);
    await startOwnerTurn(db, thread.channelId, "turn-del");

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

    await startOwnerTurn(db, thread.channelId, "t-sess");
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

    await completeOwnerTurn(db, thread.channelId, "t-sess", { finalText: "Done", gitBranch: "feat/branch-2" });

    await startOwnerTurn(db, thread.channelId, "t-fail");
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
    const tActive = await createOwnerThread(db, { title: "Active" });
    const tOrphan = await createOwnerThread(db, { runtime: "codex", title: "Orphan" });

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
    await startOwnerTurn(db, tActive.channelId, "t-wait");
    await startOwnerTurn(db, tOrphan.channelId, "t-dead");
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
    const q1 = await enqueueOwnerPrompt(db, tActive.channelId, { id: "q1", content: "first follow-up" });
    expect(q1.ok).toBe(true);
    const q2 = await enqueueOwnerPrompt(db, tActive.channelId, { id: "q2", content: "second follow-up" });
    expect(q2.ok).toBe(true);
    const afterDequeue = await workThread.dequeueWorkPrompt(db, {
      channelId: tActive.channelId,
      ownerUserId: "owner",
      queueId: "q2",
    });
    expect(afterDequeue?.queuedPrompts).toHaveLength(1);

    await completeOwnerTurn(db, tActive.channelId, "t-wait", {
      finalText: "Turn 1 complete",
      usage: { inputTokens: 1500, outputTokens: 420 },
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
    const thread = await createOwnerThread(db, { projectId: project.id, cwd: project.cwd, gitBranch: "main" });

    // Cloud /send never reached D1 (activeTurnId is null), so requireActiveTurn returns null.
    const skipped = await completeOwnerTurn(db, thread.channelId, "local_turn_01", {
      finalText: "Fixed it.",
      requireActiveTurn: true,
    });
    expect(skipped).toBeNull();

    // Wrong machine is rejected before reading/writing messages.
    const wrongMachine = await reconcileLocalTurn(
      db,
      thread.channelId,
      "local_turn_01",
      { prompt: "Spoofed prompt", clientNonce: "cn-spoof" },
      { machineId: "mach-other", finalText: "Spoofed" },
    );
    expect(wrongMachine).toBeNull();
    expect(await db.select().from(communityMessage).where(eq(communityMessage.channelId, thread.channelId))).toHaveLength(0);

    // Happy path: persists user message + auto-title + assistant reply + metadata.
    const origin = { prompt: "Fix flaky test\nMore details below", clientNonce: "cn-local-1" };
    const reconciled = await reconcileLocalTurn(db, thread.channelId, "local_turn_01", origin, {
      finalText: "Fixed it.",
      resolvedModel: "claude-opus-4-6",
      resolvedEffort: "high",
      gitBranch: "feat/local-sync",
      externalSessionId: "ext-local-1",
      usage: { inputTokens: 800, outputTokens: 200 },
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
    const dupTurn = await reconcileLocalTurn(db, thread.channelId, "local_turn_01", origin, { finalText: "Fixed it." });
    expect(dupTurn?.alreadyPersisted).toBe(true);
    expect(await db.select().from(communityMessage).where(eq(communityMessage.channelId, thread.channelId))).toHaveLength(2);

    // Duplicate user clientNonce with a new turnId does not duplicate the user message.
    const dupUserNonce = await reconcileLocalTurn(db, thread.channelId, "local_turn_02", origin, {
      status: "failed",
      finalText: "Partial output before failure",
      error: "CLI exited 1",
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
    const thread = await createOwnerThread(db, { title: "Original" });

    // P1-2: enqueueWorkPrompt rejects non-busy thread with not_busy
    const notBusyRes = await enqueueOwnerPrompt(db, thread.channelId, { id: "q-idle", content: "too late" });
    expect(notBusyRes).toEqual({ ok: false, reason: "not_busy" });

    // Start a turn -> runtime change rejected atomically while running or waiting_input (P1-4)
    await startOwnerTurn(db, thread.channelId, "turn_guard_01");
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
    expect(busyRuntimePatch).toEqual({ ok: false, reason: "thread_started" });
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
    ).toEqual({ ok: false, reason: "thread_started" });

    // P1-2: enqueue succeeds while waiting_input; concurrent enqueues via CAS preserve both items
    const [enqA, enqB] = await Promise.all([
      enqueueOwnerPrompt(db, thread.channelId, { id: "q-a", content: "first" }),
      enqueueOwnerPrompt(db, thread.channelId, { id: "q-b", content: "second" }),
    ]);
    expect(enqA.ok).toBe(true);
    expect(enqB.ok).toBe(true);
    const queuedAfter = await workThread.getWorkThreadForOwner(db, "owner", thread.channelId);
    expect(queuedAfter?.queuedPrompts?.map((q) => q.id).sort()).toEqual(["q-a", "q-b"]);

    // Complete turn -> P1-3: startWorkTurn cannot re-claim already-completed turnId
    await completeOwnerTurn(db, thread.channelId, "turn_guard_01", { finalText: "Done 1" });
    expect(await startOwnerTurn(db, thread.channelId, "turn_guard_01")).toBeNull();

    // P1-2: archived thread cannot pop queued prompt, and archive clears queued_json (P1-4)
    const archivedThread = await createOwnerThread(db);
    await startOwnerTurn(db, archivedThread.channelId, "turn_arch_01");
    await enqueueOwnerPrompt(db, archivedThread.channelId, { id: "q-arch", content: "queued before archive" });
    const archPatch = await workThread.updateWorkThreadMeta(db, "owner", archivedThread.channelId, { archived: true });
    expect(archPatch.ok).toBe(true);
    if (archPatch.ok) {
      expect(archPatch.thread.queuedPrompts).toEqual([]);
      expect(archPatch.previousActiveTurnId).toBe("turn_arch_01");
    }
    await completeOwnerTurn(db, archivedThread.channelId, "turn_arch_01", { finalText: "done", blocks: [] });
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
    const rollbackThread = await createOwnerThread(db);
    await startOwnerTurn(db, rollbackThread.channelId, "turn_rb_01");
    await enqueueOwnerPrompt(db, rollbackThread.channelId, {
      id: "q-bad-att",
      content: "with deleted attachment",
      attachments: [{ id: "att-nonexistent", filename: "gone.png", contentType: "image/png", size: 10 }],
    });
    await completeOwnerTurn(db, rollbackThread.channelId, "turn_rb_01", { finalText: "ok", blocks: [] });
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

    // P2-1 & P1-3: reconcileUnsyncedLocalWorkTurn validates & hydrates owner attachments, deduplicates IDs,
    // excludes remote_clone uploads, and rejects attachments already attached to another channel (e.g. private DM).
    const localSyncThread = await createOwnerThread(db);
    await db.insert(communityChannel).values({
      id: "dm_private_owner",
      type: "dm",
      name: "",
      createdAt: "2026-12-22T00:00:00.000Z",
    }).run();
    await db.insert(communityAttachment).values([
      {
        id: "att-owned-1",
        uploaderId: "owner",
        r2Key: "community/att-owned-1.png",
        filename: "real-name.png",
        contentType: "image/png",
        size: 4096,
        uploadScope: "human",
      },
      {
        id: "att-same-thread",
        uploaderId: "owner",
        r2Key: "community/att-same-thread.png",
        filename: "same-thread.png",
        contentType: "image/png",
        size: 512,
        uploadScope: "human",
      },
      {
        id: "att-dm-private",
        uploaderId: "owner",
        r2Key: "community/att-dm-private.pdf",
        filename: "private-dm.pdf",
        contentType: "application/pdf",
        size: 2048,
        uploadScope: "human",
      },
      {
        id: "att-remote-clone",
        uploaderId: "owner",
        r2Key: "community/att-remote-clone.log",
        filename: "remote.log",
        contentType: "text/plain",
        size: 128,
        uploadScope: "remote_clone",
        remoteMachineId: "mach-remote",
      },
      {
        id: "att-stranger-1",
        uploaderId: "stranger",
        r2Key: "community/att-stranger-1.png",
        filename: "secret.png",
        contentType: "image/png",
        size: 999,
        uploadScope: "human",
      },
    ]).run();
    await db.insert(communityMessage).values([
      {
        id: "msg_dm_private_1",
        channelId: "dm_private_owner",
        seq: 1,
        authorId: "owner",
        content: "private dm doc",
        createdAt: "2026-12-22T00:00:00.000Z",
      },
      {
        id: "msg_wt_same_1",
        channelId: localSyncThread.channelId,
        seq: 1,
        authorId: "owner",
        content: "prior thread file",
        createdAt: "2026-12-22T00:00:00.000Z",
      },
    ]).run();
    await db.update(communityChannel).set({ lastSeq: 1, lastVisibleSeq: 1 }).where(eq(communityChannel.id, "dm_private_owner")).run();
    await db.update(communityChannel).set({ lastSeq: 1, lastVisibleSeq: 1 }).where(eq(communityChannel.id, localSyncThread.channelId)).run();
    await db.insert(communityMessageAttachment).values([
      { messageId: "msg_dm_private_1", attachmentId: "att-dm-private", position: 0 },
      { messageId: "msg_wt_same_1", attachmentId: "att-same-thread", position: 0 },
    ]).run();
    const synced = await reconcileLocalTurn(
      db,
      localSyncThread.channelId,
      "turn_local_att",
      {
        prompt: "Check this image",
        attachments: [
          { id: "att-owned-1", filename: "spoofed.txt", contentType: "text/plain", size: 1 },
          { id: "att-owned-1", filename: "dup.txt", contentType: "text/plain", size: 2 },
          { id: "att-same-thread", filename: "same.png", contentType: "image/png", size: 512 },
          { id: "att-dm-private", filename: "private-dm.pdf", contentType: "application/pdf", size: 2048 },
          { id: "att-remote-clone", filename: "remote.log", contentType: "text/plain", size: 128 },
          { id: "att-stranger-1", filename: "stolen.png", contentType: "image/png", size: 999 },
        ],
      },
      { finalText: "Reviewed image" },
    );
    expect(synced && !synced.alreadyPersisted).toBe(true);
    if (synced && !synced.alreadyPersisted) {
      expect(synced.userAttachments).toEqual([
        { id: "att-owned-1", filename: "real-name.png", contentType: "image/png", size: 4096 },
        { id: "att-same-thread", filename: "same-thread.png", contentType: "image/png", size: 512 },
      ]);
      const linked = await db
        .select()
        .from(communityMessageAttachment)
        .where(eq(communityMessageAttachment.messageId, synced.userMessage!.id));
      expect(linked.map((r) => r.attachmentId)).toEqual(["att-owned-1", "att-same-thread"]);
    }

    // P1-5: deleteMachineForUser also fails waiting_input work threads
    const waitingThread = await createOwnerThread(db);
    await startOwnerTurn(db, waitingThread.channelId, "turn_wait_del");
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

  it("accumulates thread totalUsage across turns idempotently by turnId while preserving lastUsage context", async () => {
    const { db } = database;
    const thread = await createOwnerThread(db, { model: "claude-sonnet-4-6" });
    expect(thread.totalUsage).toBeNull();

    // Turn 1 via standard completeWorkTurn
    const t1Usage = {
      inputTokens: 1_000,
      outputTokens: 250,
      cacheReadTokens: 400,
      contextTokens: 1_400,
      contextWindow: 200_000,
      contextPercent: 0.7,
    };
    const t1 = await seedWorkTurn(db, thread.channelId, "turn_cum_1", { finalText: "First reply", usage: t1Usage });
    expect(t1 && !t1.isDuplicate).toBe(true);
    expect(t1?.thread.lastUsage).toEqual(t1Usage);
    expect(t1?.thread.totalUsage).toEqual({ inputTokens: 1_000, outputTokens: 250, cacheReadTokens: 400 });

    // Duplicate completeWorkTurn for turn_cum_1 MUST NOT double-count
    const t1Dup = await completeOwnerTurn(db, thread.channelId, "turn_cum_1", {
      finalText: "First reply",
      usage: { inputTokens: 1_000, outputTokens: 250, cacheReadTokens: 400 },
    });
    expect(t1Dup?.isDuplicate).toBe(true);
    expect(t1Dup?.thread.totalUsage).toEqual({ inputTokens: 1_000, outputTokens: 250, cacheReadTokens: 400 });

    // Turn 2 via completeWorkTurn with cacheWriteTokens + new contextPercent
    const t2Usage = {
      inputTokens: 2_500,
      outputTokens: 600,
      cacheReadTokens: 1_100,
      cacheWriteTokens: 300,
      contextTokens: 3_900,
      contextWindow: 200_000,
      contextPercent: 2.0,
    };
    const t2 = await seedWorkTurn(db, thread.channelId, "turn_cum_2", { finalText: "Second reply", usage: t2Usage });
    expect(t2?.thread.lastUsage).toEqual(t2Usage);
    expect(t2?.thread.totalUsage).toEqual({
      inputTokens: 3_500,
      outputTokens: 850,
      cacheReadTokens: 1_500,
      cacheWriteTokens: 300,
    });

    // Turn 3 via Local-Win reconcileUnsyncedLocalWorkTurn + duplicate retry
    const t3Origin = { prompt: "Local prompt", clientNonce: "local-nonce-cum-3" };
    const t3 = await reconcileLocalTurn(db, thread.channelId, "turn_cum_3", t3Origin, {
      finalText: "Local-win reply",
      usage: {
        inputTokens: 500,
        outputTokens: 150,
        cacheWriteTokens: 50,
        contextTokens: 4_500,
        contextWindow: 200_000,
        contextPercent: 2.3,
      },
    });
    expect(t3 && !t3.alreadyPersisted).toBe(true);
    expect(t3?.thread.lastUsage?.contextPercent).toBe(2.3);
    const totalAfter3 = { inputTokens: 4_000, outputTokens: 1_000, cacheReadTokens: 1_500, cacheWriteTokens: 350 };
    expect(t3?.thread.totalUsage).toEqual(totalAfter3);

    const t3Dup = await reconcileLocalTurn(db, thread.channelId, "turn_cum_3", t3Origin, {
      finalText: "Local-win reply",
      usage: { inputTokens: 500, outputTokens: 150, cacheWriteTokens: 50 },
    });
    expect(t3Dup?.alreadyPersisted).toBe(true);
    expect(t3Dup?.thread.totalUsage).toEqual(totalAfter3);

    // Turn 4 via Local-Win with empty assistant payload (no assistant message nonce): retried twice, MUST NOT double-count
    const t4Origin = { prompt: "Interrupted local prompt", clientNonce: "local-nonce-cum-4" };
    const totalAfter4 = { inputTokens: 4_200, outputTokens: 1_050, cacheReadTokens: 1_500, cacheWriteTokens: 350 };
    const t4First = await reconcileLocalTurn(db, thread.channelId, "turn_cum_4_empty", t4Origin, {
      status: "interrupted",
      usage: { inputTokens: 200, outputTokens: 50 },
    });
    expect(t4First?.thread.totalUsage).toEqual(totalAfter4);

    const t4Retry = await reconcileLocalTurn(db, thread.channelId, "turn_cum_4_empty", t4Origin, {
      status: "interrupted",
      usage: { inputTokens: 200, outputTokens: 50 },
    });
    expect(t4Retry?.alreadyPersisted).toBe(true);
    expect(t4Retry?.thread.totalUsage).toEqual(totalAfter4);

    const listed = await workThread.listWorkThreadsForOwner(db, "owner");
    const summary = listed.find((item) => item.channelId === thread.channelId);
    expect(summary?.totalUsage).toEqual(totalAfter4);
  });

  it("aggregates pre-aggregated daily Work Threads usage across multiple machines with strict owner isolation", async () => {
    const { db, sqlite } = database;
    sqlite
      .prepare("UPDATE product_plan_entitlement SET value_json = ? WHERE plan_id = ? AND entitlement_key = ?")
      .run("5", "free", "machines.max");
    await db.insert(communityMachine).values([
      {
        id: "mach-2",
        userId: "owner",
        displayName: "Linux Box",
        status: "online",
        availableRuntimes: [{ id: "codex-app", name: "Codex", models: ["gpt-5.4"] }],
      },
      {
        id: "mach-stranger",
        userId: "stranger",
        displayName: "Stranger Mac",
        status: "online",
        availableRuntimes: [{ id: "claude", name: "Claude Code", models: ["claude-opus-4-6"] }],
      },
    ]).run();

    const now = new Date("2026-12-13T12:00:00.000Z");
    await db.insert(workThreadDailyTokenUsage).values([
      makeUsageRow("2026-12-12", {
        inputTokens: 1_000,
        outputTokens: 300,
        cacheTokens: 200,
        activeMs: 12_000,
        breakdownEntries: [
          {
            backendId: "claude",
            model: "claude-sonnet-4-6",
            metrics: { input: 1_000, output: 300, cache: 200, cacheRead: 150, cacheWrite: 50, activeMs: 12_000 },
          },
        ],
        updatedAt: "2026-12-12T20:00:00.000Z",
      }),
      makeUsageRow("2026-12-12", {
        machineId: "mach-2",
        inputTokens: 2_500,
        outputTokens: 700,
        cacheTokens: 500,
        activeMs: 8_000,
        breakdownEntries: [
          {
            backendId: "claude",
            model: "claude-sonnet-4-6",
            metrics: { input: 1_500, output: 400, cache: 500, cacheRead: 500, cacheWrite: 0, activeMs: 5_000 },
          },
          {
            backendId: "codex-app",
            model: "gpt-5.4",
            metrics: { input: 1_000, output: 300, cache: 0, activeMs: 3_000 },
          },
        ],
        updatedAt: "2026-12-12T21:00:00.000Z",
      }),
      makeUsageRow("2026-12-13", {
        inputTokens: 400,
        outputTokens: 100,
        cacheTokens: 50,
        activeMs: 4_000,
        breakdownEntries: [
          {
            backendId: "claude",
            model: "claude-sonnet-4-6",
            metrics: { input: 400, output: 100, cache: 50, activeMs: 4_000 },
          },
        ],
        updatedAt: "2026-12-13T10:00:00.000Z",
      }),
      // Old row outside 7-day window
      makeUsageRow("2026-11-20", {
        inputTokens: 9_999,
        outputTokens: 9_999,
        activeMs: 9_999,
        updatedAt: "2026-11-20T10:00:00.000Z",
      }),
      // Stranger row MUST never leak to owner
      makeUsageRow("2026-12-13", {
        machineId: "mach-stranger",
        ownerUserId: "stranger",
        inputTokens: 88_888,
        outputTokens: 77_777,
        cacheTokens: 66_666,
        activeMs: 55_555,
        updatedAt: "2026-12-13T11:00:00.000Z",
      }),
    ]).run();

    const week = await workThread.getWorkThreadDailyUsage(db, "owner", { days: 7, now });
    expect(week.windowDays).toBe(7);
    expect(week.days).toEqual([
      {
        day: "2026-12-12",
        metrics: { input: 3_500, output: 1_000, cache: 700, activeMs: 20_000 },
        breakdowns: [
          {
            backendId: "claude",
            model: "claude-sonnet-4-6",
            metrics: { input: 2_500, output: 700, cache: 700, cacheRead: 650, cacheWrite: 50, activeMs: 17_000 },
          },
          {
            backendId: "codex-app",
            model: "gpt-5.4",
            metrics: { input: 1_000, output: 300, cache: 0, activeMs: 3_000 },
          },
        ],
      },
      {
        day: "2026-12-13",
        metrics: { input: 400, output: 100, cache: 50, activeMs: 4_000 },
        breakdowns: [
          {
            backendId: "claude",
            model: "claude-sonnet-4-6",
            metrics: { input: 400, output: 100, cache: 50, activeMs: 4_000 },
          },
        ],
      },
    ]);
    expect(week.totals).toEqual({
      input: 3_900,
      output: 1_100,
      cache: 750,
      activeMs: 24_000,
    });
    expect(week.breakdowns).toEqual([
      {
        backendId: "claude",
        model: "claude-sonnet-4-6",
        metrics: { input: 2_900, output: 800, cache: 750, cacheRead: 650, cacheWrite: 50, activeMs: 21_000 },
      },
      {
        backendId: "codex-app",
        model: "gpt-5.4",
        metrics: { input: 1_000, output: 300, cache: 0, activeMs: 3_000 },
      },
    ]);

    // Clamping days: 0 -> 1, 999 -> 30
    const oneDay = await workThread.getWorkThreadDailyUsage(db, "owner", { days: 0, now });
    expect(oneDay.windowDays).toBe(1);
    expect(oneDay.days.map((d) => d.day)).toEqual(["2026-12-13"]);

    const thirtyDays = await workThread.getWorkThreadDailyUsage(db, "owner", { days: 999, now });
    expect(thirtyDays.windowDays).toBe(30);
    expect(thirtyDays.days.map((d) => d.day)).toEqual(["2026-11-20", "2026-12-12", "2026-12-13"]);

    // P1-2: deleting a community_machine MUST preserve historical work_thread_daily_token_usage rows
    await machineQueries.deleteMachineForUser(db, "owner", "mach-1");
    const afterMachineDelete = await workThread.getWorkThreadDailyUsage(db, "owner", { days: 7, now });
    expect(afterMachineDelete.totals).toEqual({
      input: 3_900,
      output: 1_100,
      cache: 750,
      activeMs: 24_000,
    });
  });

  it("P1-1: never double-counts totalUsage or clobbers lastUsage/status when replaying an earlier empty-assistant Local-Win turn after a later turn", async () => {
    const { db } = database;
    const thread = await createOwnerThread(db, { model: "claude-sonnet-4-6" });

    // t1: empty assistant payload with usage (status: failed)
    const t1Origin = { prompt: "Silent turn 1", clientNonce: "local-p1-1" };
    const t1 = await reconcileLocalTurn(db, thread.channelId, "turn_p1_empty_1", t1Origin, {
      status: "failed",
      usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 30 },
    });
    expect(t1?.alreadyPersisted).toBe(false);
    expect(t1?.thread.status).toBe("failed");
    expect(t1?.thread.totalUsage).toEqual({ inputTokens: 200, outputTokens: 50, cacheReadTokens: 30 });

    // t2: normal completed turn with usage (moves status to idle, updates lastUsage & totalUsage)
    const t2 = await seedWorkTurn(db, thread.channelId, "turn_p1_normal_2", {
      finalText: "Turn 2 done",
      usage: { inputTokens: 600, outputTokens: 150, contextTokens: 750, contextPercent: 0.4 },
    });
    expect(t2 && !t2.isDuplicate).toBe(true);
    expect(t2?.thread.status).toBe("idle");
    expect(t2?.thread.totalUsage).toEqual({ inputTokens: 800, outputTokens: 200, cacheReadTokens: 30 });

    // Replay t1 after t2: MUST return alreadyPersisted=true without double-counting totalUsage or clobbering lastUsage/status
    const replayT1 = await reconcileLocalTurn(db, thread.channelId, "turn_p1_empty_1", t1Origin, {
      status: "failed",
      usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 30 },
    });
    expect(replayT1?.alreadyPersisted).toBe(true);
    const persisted = await workThread.getWorkThreadForOwner(db, "owner", thread.channelId);
    expect(persisted?.status).toBe("idle");
    expect(persisted?.lastUsage).toEqual({ inputTokens: 600, outputTokens: 150, contextTokens: 750, contextPercent: 0.4 });
    expect(persisted?.totalUsage).toEqual({ inputTokens: 800, outputTokens: 200, cacheReadTokens: 30 });
  });

  it("P2-4: enforces exact N-day cutoff on sparse work_thread_daily_token_usage rows without leaking day N+1", async () => {
    const { db } = database;
    const now = new Date("2026-12-13T12:00:00.000Z");
    await db.insert(workThreadDailyTokenUsage).values([
      // Day N+1 for days=7 (2026-12-06 is 8 days inclusive before 2026-12-13)
      makeUsageRow("2026-12-06", { inputTokens: 999, outputTokens: 111, activeMs: 1_000 }),
      // Exact boundary day N for days=7 (2026-12-07)
      makeUsageRow("2026-12-07", { inputTokens: 100, outputTokens: 25, cacheTokens: 10, activeMs: 2_000 }),
      // Today (2026-12-13)
      makeUsageRow("2026-12-13", { inputTokens: 300, outputTokens: 75, cacheTokens: 20, activeMs: 3_000 }),
    ]).run();

    const sevenDays = await workThread.getWorkThreadDailyUsage(db, "owner", { days: 7, now });
    expect(sevenDays.days.map((d) => d.day)).toEqual(["2026-12-07", "2026-12-13"]);
    expect(sevenDays.totals).toEqual({ input: 400, output: 100, cache: 30, activeMs: 5_000 });

    // Sparse days=1 check: yesterday (2026-12-12) must not leak into days=1 on 2026-12-13
    const nextDayNow = new Date("2026-12-14T12:00:00.000Z");
    const emptyToday = await workThread.getWorkThreadDailyUsage(db, "owner", { days: 1, now: nextDayNow });
    expect(emptyToday.days).toEqual([]);
    expect(emptyToday.totals).toEqual({ input: 0, output: 0, cache: 0, activeMs: 0 });
  });

  it("computes retained work-turn meta windows safely across malformed inputs, duplicates, and boundary overflow", () => {
    expect(computeRetainedMetaWindow(null, "m1", 3)).toEqual({ nextIds: ["m1"], evictedIds: [] });
    expect(computeRetainedMetaWindow("{bad-json", "m1", 3)).toEqual({ nextIds: ["m1"], evictedIds: [] });
    expect(computeRetainedMetaWindow('{"not":"array"}', "m1", 3)).toEqual({ nextIds: ["m1"], evictedIds: [] });
    expect(computeRetainedMetaWindow(JSON.stringify(["m1", "", 42, null, "m1", "m2"]), "m3", 3)).toEqual({
      nextIds: ["m1", "m2", "m3"],
      evictedIds: [],
    });

    // Re-inserting an existing ID moves it to the newest tail without evicting.
    expect(computeRetainedMetaWindow(JSON.stringify(["m1", "m2", "m3"]), "m1", 3)).toEqual({
      nextIds: ["m2", "m3", "m1"],
      evictedIds: [],
    });

    // Exact overflow evicts oldest ID(s) in FIFO order.
    expect(computeRetainedMetaWindow(JSON.stringify(["m1", "m2", "m3"]), "m4", 3)).toEqual({
      nextIds: ["m2", "m3", "m4"],
      evictedIds: ["m1"],
    });
    expect(computeRetainedMetaWindow(JSON.stringify(["m1", "m2", "m3", "m4"]), "m5", 3)).toEqual({
      nextIds: ["m3", "m4", "m5"],
      evictedIds: ["m1", "m2"],
    });
  });

  it("retains heavy workTurn blocks for the newest 64 AI turns on completeWorkTurn and prunes only blocks on turn 65+", async () => {
    const { db } = database;
    const thread = await createOwnerThread(db, { model: "claude-sonnet-4-6", effort: "high" });

    const makeRichBlocks = (index: number): WorkTurnBlock[] => [
      { kind: "reasoning", text: `Reasoning for turn ${index}` },
      {
        kind: "tool_call",
        callId: `call_${index}`,
        name: "Edit",
        category: "edit",
        target: `src/file-${index}.ts`,
        diff: { added: 3, removed: 1, preview: `+line ${index}` },
        outputPreview: `edited ${index}`,
        status: "completed",
        durationMs: 25,
      },
      { kind: "text", text: `Final answer ${index}` },
    ];

    const assistantIds: string[] = [];

    // Interleave human user messages and 64 AI turns with non-empty blocks.
    for (let i = 1; i <= WORK_THREAD_MAX_RETAINED_TURN_META; i += 1) {
      await sendOwnerMessage(db, thread.channelId, `User prompt ${i}`, { type: "default" });
      const status = i === 5 ? "failed" : i === 6 ? "interrupted" : "completed";
      const finalText = i === 3 || i === 5 || i === 6 ? "" : i === 7 ? "\n\n\t " : `Final answer ${i}`;
      const completed = await seedWorkTurn(db, thread.channelId, `turn_cap_${i}`, {
        status,
        finalText,
        resolvedModel: "claude-sonnet-4-6",
        resolvedEffort: "high",
        ...(i === 5 ? { error: "CLI crashed" } : {}),
        usage: { inputTokens: 100 + i, outputTokens: 20 + i },
        blocks: i === 4 ? [] : makeRichBlocks(i),
      });
      expect(completed && !completed.isDuplicate).toBe(true);
      if (completed && !completed.isDuplicate) {
        assistantIds.push(completed.message.id);
      }
    }

    // All 64 AI turns keep full blocks; human messages consumed 0 slots; summary never leaks internal column.
    const metaAfter64 = await db
      .select({ metaMessageIdsJson: workThreadMeta.metaMessageIdsJson })
      .from(workThreadMeta)
      .where(eq(workThreadMeta.channelId, thread.channelId));
    expect(JSON.parse(metaAfter64[0]!.metaMessageIdsJson)).toEqual(assistantIds);
    const listedSummary = await workThread.listWorkThreadsForOwner(db, "owner");
    expect("metaMessageIdsJson" in listedSummary[0]!).toBe(false);

    expect((await readParsedWorkTurn(db, assistantIds[0]!)).embed.blocks).toHaveLength(3);
    expect((await readParsedWorkTurn(db, assistantIds[63]!)).embed.blocks).toHaveLength(3);

    // An AI turn with blocks: [] and no usage MUST NOT consume a slot or evict turn 1.
    const emptyBlocksTurn = await seedWorkTurn(db, thread.channelId, "turn_cap_empty_blocks", {
      finalText: "Plain answer without blocks",
      blocks: [],
    });
    expect(emptyBlocksTurn && !emptyBlocksTurn.isDuplicate).toBe(true);
    expect((await readParsedWorkTurn(db, assistantIds[0]!)).embed.blocks).toHaveLength(3);

    // Turn 65 evicts turn 1 (completed with non-empty content): keeps content + ~155B shell, strips usage, deletedAt stays null.
    const turn65 = await seedWorkTurn(db, thread.channelId, "turn_cap_65", {
      finalText: "Final answer 65",
      resolvedModel: "claude-sonnet-4-6",
      resolvedEffort: "high",
      usage: { inputTokens: 165, outputTokens: 85 },
      blocks: makeRichBlocks(65),
    });
    expect(turn65 && !turn65.isDuplicate).toBe(true);
    const msg65Id = turn65 && !turn65.isDuplicate ? turn65.message.id : "";

    const evictedTurn1 = await readParsedWorkTurn(db, assistantIds[0]!);
    expect(evictedTurn1.content).toBe("Final answer 1");
    expect(evictedTurn1.deletedAt).toBeNull();
    expect(evictedTurn1.embed).toEqual({
      kind: "work_turn",
      turnId: "turn_cap_1",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "high",
      status: "completed",
      error: null,
      blocks: [],
    });
    expect("usage" in evictedTurn1.embed).toBe(false);
    expect((await readParsedWorkTurn(db, assistantIds[1]!)).embed.blocks).toHaveLength(3);
    expect((await readParsedWorkTurn(db, assistantIds[1]!)).embed.usage).toEqual({ inputTokens: 102, outputTokens: 22 });
    expect((await readParsedWorkTurn(db, msg65Id)).embed.blocks).toHaveLength(3);

    // Replaying turn 65 (duplicate clientNonce) MUST NOT falsely evict turn 2.
    const replay65 = await completeOwnerTurn(db, thread.channelId, "turn_cap_65", {
      finalText: "Final answer 65",
      blocks: makeRichBlocks(65),
    });
    expect(replay65?.isDuplicate).toBe(true);
    expect((await readParsedWorkTurn(db, assistantIds[1]!)).embed.blocks).toHaveLength(3);

    // Deleting turn 2 before turn 66 arrives MUST allow turn 66 to settle cleanly with 0 errors.
    await db.delete(communityMessage).where(eq(communityMessage.id, assistantIds[1]!)).run();
    const turn66 = await seedWorkTurn(db, thread.channelId, "turn_cap_66", {
      finalText: "Final answer 66",
      blocks: makeRichBlocks(66),
    });
    expect(turn66 && !turn66.isDuplicate).toBe(true);
    const msg66Id = turn66 && !turn66.isDuplicate ? turn66.message.id : "";
    expect(await db.select().from(communityMessage).where(eq(communityMessage.id, assistantIds[1]!))).toHaveLength(0);
    expect((await readParsedWorkTurn(db, assistantIds[2]!)).embed.blocks).toHaveLength(3);
    expect((await readParsedWorkTurn(db, msg66Id)).embed.blocks).toHaveLength(3);

    // Turn 67 (blocks: [] + usage) consumes a slot and evicts turn 3 (completed tool-only turn with content = ""):
    // turn 3 gets embeds = NULL + soft-deleted (deletedAt !== null) so it hides cleanly without FK cascade.
    const turn67UsageOnly = await seedWorkTurn(db, thread.channelId, "turn_cap_67_usage_only", {
      finalText: "Usage-only answer 67",
      usage: { inputTokens: 167, outputTokens: 87 },
      blocks: [],
    });
    expect(turn67UsageOnly && !turn67UsageOnly.isDuplicate).toBe(true);
    const evictedTurn3 = await readRawMessage(db, assistantIds[2]!);
    expect(evictedTurn3.embeds).toBeNull();
    expect(evictedTurn3.deletedAt).not.toBeNull();
    expect(await messageQueries.getMessageIdentityByChannelAndSeq(db, { channelId: thread.channelId }, evictedTurn3.seq)).toBeNull();
    const listedAll = await messageQueries.listMessages(db, { channelId: thread.channelId, limit: 200 });
    const listedTurn3 = listedAll.find((m) => m.id === assistantIds[2]!);
    expect(listedTurn3?.deletedAt).not.toBeNull();
    expect(listedTurn3?.embeds).toBeUndefined();

    // Turn 68 evicts turn 4 (blocks: [] + usage, non-empty content) -> strips usage, keeps shell and deletedAt: null.
    expect((await readParsedWorkTurn(db, assistantIds[3]!)).embed.usage).toEqual({ inputTokens: 104, outputTokens: 24 });
    const turn68 = await seedWorkTurn(db, thread.channelId, "turn_cap_68", {
      finalText: "Final answer 68",
      blocks: makeRichBlocks(68),
    });
    expect(turn68 && !turn68.isDuplicate).toBe(true);
    const evictedTurn4 = await readParsedWorkTurn(db, assistantIds[3]!);
    expect(evictedTurn4.content).toBe("Final answer 4");
    expect(evictedTurn4.deletedAt).toBeNull();
    expect(evictedTurn4.embed).toEqual({
      kind: "work_turn",
      turnId: "turn_cap_4",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "high",
      status: "completed",
      error: null,
      blocks: [],
    });
    expect("usage" in evictedTurn4.embed).toBe(false);

    // Turn 69, 70 & 71 evict empty-content failed (turn 5), interrupted (turn 6),
    // and whitespace-only ("\n\n\t ") completed (turn 7):
    // failed/interrupted keep ~155B shell with deletedAt: null; whitespace-only completed gets soft-deleted.
    for (const n of [69, 70, 71]) {
      const done = await seedWorkTurn(db, thread.channelId, `turn_cap_${n}`, {
        finalText: `Final answer ${n}`,
        blocks: makeRichBlocks(n),
      });
      expect(done && !done.isDuplicate).toBe(true);
    }

    const evictedTurn5 = await readParsedWorkTurn(db, assistantIds[4]!);
    expect(evictedTurn5.content).toBe("");
    expect(evictedTurn5.deletedAt).toBeNull();
    expect(evictedTurn5.embed).toEqual({
      kind: "work_turn",
      turnId: "turn_cap_5",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "high",
      status: "failed",
      error: "CLI crashed",
      blocks: [],
    });
    expect("usage" in evictedTurn5.embed).toBe(false);

    const evictedTurn6 = await readParsedWorkTurn(db, assistantIds[5]!);
    expect(evictedTurn6.content).toBe("");
    expect(evictedTurn6.deletedAt).toBeNull();
    expect(evictedTurn6.embed).toEqual({
      kind: "work_turn",
      turnId: "turn_cap_6",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "high",
      status: "interrupted",
      error: null,
      blocks: [],
    });
    expect("usage" in evictedTurn6.embed).toBe(false);

    const evictedTurn7 = await readRawMessage(db, assistantIds[6]!);
    expect(evictedTurn7.content).toBe("\n\n\t ");
    expect(evictedTurn7.embeds).toBeNull();
    expect(evictedTurn7.deletedAt).not.toBeNull();
  });

  it("enforces the 64-AI-turn blocks cap on reconcileUnsyncedLocalWorkTurn with full replay and empty-payload safety", async () => {
    const { db } = database;
    const thread = await createOwnerThread(db, { runtime: "codex-app", model: "gpt-5.4", effort: "medium" });

    const assistantIds: string[] = [];
    for (let i = 1; i <= WORK_THREAD_MAX_RETAINED_TURN_META; i += 1) {
      const res = await reconcileLocalTurn(
        db,
        thread.channelId,
        `local_cap_${i}`,
        { prompt: `Local prompt ${i}`, clientNonce: `local-user-cap-${i}` },
        {
          finalText: i === 2 ? "" : `Local answer ${i}`,
          resolvedModel: "gpt-5.4",
          resolvedEffort: "medium",
          usage: { inputTokens: 200 + i, outputTokens: 40 + i },
          blocks: [
            { kind: "reasoning", text: `Local thought ${i}` },
            {
              kind: "tool_call",
              callId: `local_call_${i}`,
              name: "Bash",
              category: "command",
              target: `echo ${i}`,
              outputPreview: `out ${i}`,
              status: "completed",
            },
            { kind: "text", text: `Local answer ${i}` },
          ],
        },
      );
      expect(res && !res.alreadyPersisted).toBe(true);
      if (res && !res.alreadyPersisted && res.assistantMessage) {
        assistantIds.push(res.assistantMessage.id);
      }
    }
    expect(assistantIds).toHaveLength(WORK_THREAD_MAX_RETAINED_TURN_META);

    // Empty-assistant Local-Win turn (!hasAssistantPayload) and blocks: [] turn MUST NOT evict turn 1.
    const noAssistantPayload = await reconcileLocalTurn(
      db,
      thread.channelId,
      "local_cap_no_assistant",
      { prompt: "Interrupted prompt", clientNonce: "local-user-cap-empty-1" },
      { status: "interrupted" },
    );
    expect(noAssistantPayload && !noAssistantPayload.alreadyPersisted && noAssistantPayload.assistantMessage === null).toBe(true);
    expect((await readParsedWorkTurn(db, assistantIds[0]!)).embed.blocks).toHaveLength(3);

    const emptyBlocksAssistant = await reconcileLocalTurn(
      db,
      thread.channelId,
      "local_cap_empty_blocks",
      { prompt: "Text-only prompt", clientNonce: "local-user-cap-empty-2" },
      { finalText: "Text-only local answer", blocks: [] },
    );
    expect(emptyBlocksAssistant && !emptyBlocksAssistant.alreadyPersisted && emptyBlocksAssistant.assistantMessage !== null).toBe(true);
    expect((await readParsedWorkTurn(db, assistantIds[0]!)).embed.blocks).toHaveLength(3);

    // Local-Win turn 65 evicts turn 1 (completed with non-empty content): keeps envelope + content, strips usage, deletedAt: null.
    const turn65Origin = { prompt: "Local prompt 65", clientNonce: "local-user-cap-65" };
    const turn65Blocks: WorkTurnBlock[] = [{ kind: "reasoning", text: "Thought 65" }, { kind: "text", text: "Local answer 65" }];
    const turn65 = await reconcileLocalTurn(db, thread.channelId, "local_cap_65", turn65Origin, {
      finalText: "Local answer 65",
      resolvedModel: "gpt-5.4",
      resolvedEffort: "medium",
      usage: { inputTokens: 265, outputTokens: 105 },
      blocks: turn65Blocks,
    });
    expect(turn65 && !turn65.alreadyPersisted).toBe(true);
    const msg65Id = turn65 && !turn65.alreadyPersisted && turn65.assistantMessage ? turn65.assistantMessage.id : "";

    const evictedTurn1 = await readParsedWorkTurn(db, assistantIds[0]!);
    expect(evictedTurn1.content).toBe("Local answer 1");
    expect(evictedTurn1.deletedAt).toBeNull();
    expect(evictedTurn1.embed).toEqual({
      kind: "work_turn",
      turnId: "local_cap_1",
      runtime: "codex-app",
      model: "gpt-5.4",
      effort: "medium",
      status: "completed",
      error: null,
      blocks: [],
    });
    expect("usage" in evictedTurn1.embed).toBe(false);
    expect((await readParsedWorkTurn(db, assistantIds[1]!)).embed.blocks).toHaveLength(3);
    expect((await readParsedWorkTurn(db, assistantIds[1]!)).embed.usage).toEqual({ inputTokens: 202, outputTokens: 42 });
    expect((await readParsedWorkTurn(db, msg65Id)).embed.blocks).toHaveLength(2);

    // Replaying Local-Win turn 65 MUST return alreadyPersisted=true and NEVER evict turn 2.
    const replay65 = await reconcileLocalTurn(db, thread.channelId, "local_cap_65", turn65Origin, {
      finalText: "Local answer 65",
      blocks: turn65Blocks,
    });
    expect(replay65?.alreadyPersisted).toBe(true);
    expect((await readParsedWorkTurn(db, assistantIds[1]!)).embed.blocks).toHaveLength(3);

    // Drain multi-item overflow cleanly if a prior concurrent race left > 64 entries in meta_message_ids_json.
    // Turn 2 is an empty-content completed tool-only Local-Win turn -> soft-deleted (embeds = null, deletedAt !== null).
    const currentMetaRows = await db
      .select({ metaMessageIdsJson: workThreadMeta.metaMessageIdsJson })
      .from(workThreadMeta)
      .where(eq(workThreadMeta.channelId, thread.channelId));
    const expandedIds = [assistantIds[0]!, ...(JSON.parse(currentMetaRows[0]!.metaMessageIdsJson) as string[])];
    await db
      .update(workThreadMeta)
      .set({ metaMessageIdsJson: JSON.stringify(expandedIds) })
      .where(eq(workThreadMeta.channelId, thread.channelId))
      .run();

    const turn66 = await reconcileLocalTurn(
      db,
      thread.channelId,
      "local_cap_66",
      { prompt: "Local prompt 66", clientNonce: "local-user-cap-66" },
      { finalText: "Local answer 66" },
    );
    expect(turn66 && !turn66.alreadyPersisted).toBe(true);
    const evictedTurn2 = await readRawMessage(db, assistantIds[1]!);
    expect(evictedTurn2.embeds).toBeNull();
    expect(evictedTurn2.deletedAt).not.toBeNull();
    expect((await readParsedWorkTurn(db, assistantIds[2]!)).embed.blocks).toHaveLength(3);
    const metaAfterDrain = await db
      .select({ metaMessageIdsJson: workThreadMeta.metaMessageIdsJson })
      .from(workThreadMeta)
      .where(eq(workThreadMeta.channelId, thread.channelId));
    expect((JSON.parse(metaAfterDrain[0]!.metaMessageIdsJson) as string[])).toHaveLength(
      WORK_THREAD_MAX_RETAINED_TURN_META,
    );
  });

  it("locks runtime after a thread has started (while allowing same-agent model/effort) and persists durationMs + attachmentIds on completeWorkTurn & reconcileUnsyncedLocalWorkTurn", async () => {
    const { db } = database;

    const thread = await createOwnerThread(db, {
      cwd: "/repo",
      title: "QA Locks & Attachments",
      model: "claude-sonnet-4-6",
      effort: "medium",
    });

    // Fresh thread can switch runtime before starting.
    const switchedBeforeStart = await workThread.updateWorkThreadMeta(db, "owner", thread.channelId, {
      runtime: "codex-app",
    });
    expect(switchedBeforeStart.ok).toBe(true);
    if (switchedBeforeStart.ok) expect(switchedBeforeStart.thread.runtime).toBe("codex-app");

    // Create owner-uploaded attachments (matching handleWorkThreadAttachmentUpload uploaderId === ownerUserId, uploadScope === 'work_thread').
    const att1 = await makeTestAttachment(db, "demo.html", { r2Key: "wt/att-1.html", size: 120, uploadScope: "work_thread" });
    const att2 = await makeTestAttachment(db, "shot.png", { r2Key: "wt/att-2.png", size: 68, uploadScope: "work_thread" });

    // Complete Turn 1 with durationMs + attachmentIds (deduped).
    const done1 = await seedWorkTurn(db, thread.channelId, "turn_att_1", {
      finalText: "[alook-html-preview](" + att1.id + ")",
      durationMs: 6_420,
      attachmentIds: [att1.id, att1.id, att2.id],
    });
    expect(done1 && !done1.isDuplicate).toBe(true);
    if (done1 && !done1.isDuplicate) {
      const parsedEmbeds = JSON.parse(done1.message.embeds ?? "[]") as Array<{ durationMs?: number }>;
      expect(parsedEmbeds[0]?.durationMs).toBe(6_420);
      const linked = await attachmentQueries.listMessageAttachments(db, done1.message.id);
      expect(linked.map((a) => a.id)).toEqual([att1.id, att2.id]);
    }

    // After thread has started, changing runtime fails atomically with thread_started, while same-agent model/effort succeeds.
    expect(
      await workThread.updateWorkThreadMeta(db, "owner", thread.channelId, { runtime: "claude" }),
    ).toEqual({ ok: false, reason: "thread_started" });
    const sameAgentUpdate = await workThread.updateWorkThreadMeta(db, "owner", thread.channelId, {
      runtime: "codex-app",
      model: "gpt-5.4",
      effort: "high",
    });
    expect(sameAgentUpdate.ok).toBe(true);
    if (sameAgentUpdate.ok) {
      expect(sameAgentUpdate.runtimeChanged).toBe(false);
      expect(sameAgentUpdate.thread.model).toBe("gpt-5.4");
      expect(sameAgentUpdate.thread.effort).toBe("high");
    }

    // Local-Win reconcileUnsyncedLocalWorkTurn also persists durationMs + attachmentIds (even when finalText is empty).
    const att3 = await makeTestAttachment(db, "report.txt", { r2Key: "wt/att-3.txt", size: 24, uploadScope: "work_thread" });
    const localDone = await reconcileLocalTurn(
      db,
      thread.channelId,
      "turn_local_att_2",
      { prompt: "Upload report", clientNonce: "local-att-2" },
      { durationMs: 1_900, attachmentIds: [att3.id] },
    );
    expect(localDone && !localDone.alreadyPersisted && localDone.assistantMessage).toBeTruthy();
    if (localDone && !localDone.alreadyPersisted && localDone.assistantMessage) {
      const parsedEmbeds = JSON.parse(localDone.assistantMessage.embeds ?? "[]") as Array<{ durationMs?: number }>;
      expect(parsedEmbeds[0]?.durationMs).toBe(1_900);
      const linked = await attachmentQueries.listMessageAttachments(db, localDone.assistantMessage.id);
      expect(linked.map((a) => a.id)).toEqual([att3.id]);
    }
  });

  it("filters unowned/missing attachments, recovers from attachment conflicts without leaving thread running, and locks runtime atomically in startWorkTurn", async () => {
    const { db } = database;
    const thread = await createOwnerThread(db, { runtime: "codex-app" });

    const ownedAtt = await makeTestAttachment(db, "owned.txt", { r2Key: "wt/att-owned-conflict.txt", uploadScope: "work_thread" });
    const humanBrowserAtt = await makeTestAttachment(db, "private-dm.txt", { r2Key: "wt/att-human-private.txt", uploadScope: "human" });
    const strangerAtt = await makeTestAttachment(db, "stranger.txt", { uploaderId: "stranger", r2Key: "wt/att-stranger.txt", uploadScope: "work_thread" });

    // Turn 1: binds ownedAtt (work_thread) while filtering out humanBrowserAtt, strangerAtt, and missing-id.
    const started1 = await startOwnerTurn(db, thread.channelId, "turn_guard_1", { runtime: "claude" });
    expect(started1 && "thread" in started1).toBe(true);
    if (started1 && "thread" in started1) {
      expect(started1.thread.runtime).toBe("claude");
    }

    const done1 = await completeOwnerTurn(db, thread.channelId, "turn_guard_1", {
      finalText: "Attached owned file",
      attachmentIds: [ownedAtt.id, humanBrowserAtt.id, strangerAtt.id, "missing-att-id"],
    });
    expect(done1 && !done1.isDuplicate).toBe(true);
    if (done1 && !done1.isDuplicate) {
      const linked1 = await attachmentQueries.listMessageAttachments(db, done1.message.id);
      expect(linked1.map((a) => a.id)).toEqual([ownedAtt.id]);
    }

    // Started thread: startWorkTurn atomically rejects changing runtime -> { rejected: "thread_started" }.
    const rejectedStart = await startOwnerTurn(db, thread.channelId, "turn_guard_reject", { runtime: "codex-app" });
    expect(rejectedStart).toEqual({ rejected: "thread_started" });
    const afterReject = await workThread.getWorkThreadForOwner(db, "owner", thread.channelId);
    expect(afterReject?.status).toBe("idle");
    expect(afterReject?.runtime).toBe("claude");

    // Same-runtime startWorkTurn with updated model/effort succeeds.
    const started2 = await startOwnerTurn(db, thread.channelId, "turn_guard_2", {
      runtime: "claude",
      model: "claude-opus-4-6",
      effort: "high",
    });
    expect(started2 && "thread" in started2).toBe(true);

    // Turn 2: conflict fallback drops conflicted attachmentIds when createMessage hits isMessageAttachmentConflict,
    // and completeWorkTurn settles cleanly when only unowned/missing attachmentIds are passed.
    const fallbackMsg = await createAssistantWorkMessageWithAttachmentFallback(db, {
      id: "msg_att_conflict_fallback",
      authorId: "owner",
      authorKind: "bot",
      channelId: thread.channelId,
      content: "Settled after SQL attachment conflict",
      type: "default",
      attachmentIds: [strangerAtt.id],
    });
    expect(fallbackMsg?.id).toBe("msg_att_conflict_fallback");
    expect(await attachmentQueries.listMessageAttachments(db, "msg_att_conflict_fallback")).toEqual([]);

    const done2 = await completeOwnerTurn(db, thread.channelId, "turn_guard_2", {
      finalText: "Settled despite invalid attachments",
      attachmentIds: [strangerAtt.id, "missing-att-2"],
    });
    expect(done2 && !done2.isDuplicate).toBe(true);
    if (done2 && !done2.isDuplicate) {
      expect(done2.thread.status).toBe("idle");
      expect(done2.thread.activeTurnId).toBeNull();
      const linked2 = await attachmentQueries.listMessageAttachments(db, done2.message.id);
      expect(linked2).toEqual([]);
    }

    // Local-win reconcile with unowned/missing attachmentIds also settles cleanly to idle.
    const localDone = await reconcileLocalTurn(
      db,
      thread.channelId,
      "turn_guard_local_3",
      { prompt: "Local prompt", clientNonce: "local-guard-3" },
      {
        finalText: "Local settled despite invalid attachments",
        attachmentIds: [strangerAtt.id, "missing-att-3"],
      },
    );
    expect(localDone && !localDone.alreadyPersisted && localDone.assistantMessage).toBeTruthy();
    if (localDone && !localDone.alreadyPersisted && localDone.assistantMessage) {
      expect(localDone.thread.status).toBe("idle");
      const linked3 = await attachmentQueries.listMessageAttachments(db, localDone.assistantMessage.id);
      expect(linked3).toEqual([]);
    }
  });

  it("scopes getWorkThreadMessageForRetry, filters listFailedWorkTurnMessagesAfterSeq with idx_message_channel_seq, and enforces requireFailedStatus in startWorkTurn", async () => {
    const { db, sqlite } = database;
    const thread = await createOwnerThread(db);
    const otherThread = await createOwnerThread(db);
    const att = await makeTestAttachment(db, "retry-spec.png", { size: 512 });

    // Turn 1: user prompt + completed assistant turn
    const u1 = await sendOwnerMessage(db, thread.channelId, "First prompt", { clientNonce: "cn-u1" });
    await seedWorkTurn(db, thread.channelId, "turn_retry_ok_1", { finalText: "Done 1" });

    // Turn 2: attachment-only user prompt + interrupted turn + failed turn
    const u2 = await sendOwnerMessage(db, thread.channelId, "", { attachmentIds: [att.id], clientNonce: "cn-u2" });
    await seedWorkTurn(db, thread.channelId, "turn_retry_int_2", { status: "interrupted", finalText: "Stopped" });
    // requireFailedStatus rejects idle thread
    expect(await startOwnerTurn(db, thread.channelId, "turn_retry_idle_reject", { requireFailedStatus: true })).toBeNull();

    // Empty failed turn (no assistant text, only intermediate thinking) is dropped cleanly while recording thread error
    const emptyFailedDone = await seedWorkTurn(db, thread.channelId, "turn_retry_empty_fail", {
      status: "failed",
      finalText: "",
      blocks: [{ kind: "reasoning", text: "Checking provider..." }],
      error: "Provider overloaded",
    });
    expect(emptyFailedDone && !emptyFailedDone.isDuplicate).toBe(true);
    if (emptyFailedDone && !emptyFailedDone.isDuplicate) {
      expect(emptyFailedDone.message).toBeNull();
      expect(emptyFailedDone.thread.status).toBe("failed");
      expect(emptyFailedDone.thread.lastError).toBe("Provider overloaded");
    }

    const failedDone = await seedWorkTurn(db, thread.channelId, "turn_retry_fail_3", {
      status: "failed",
      finalText: "Partial failed reply",
      error: "Provider overloaded",
    });
    expect(failedDone && !failedDone.isDuplicate).toBe(true);
    const failedMsgId = failedDone && !failedDone.isDuplicate ? failedDone.message!.id : "";

    // Scoped retry lookup hydrates attachments, tracks hasNewerHumanMessage, and rejects wrong channel / wrong author
    const retryTarget = await workThread.getWorkThreadMessageForRetry(db, {
      channelId: thread.channelId,
      messageId: u2.id,
      authorId: "owner",
    });
    expect(retryTarget).toMatchObject({
      id: u2.id,
      seq: u2.seq,
      content: "",
      hasNewerHumanMessage: false,
      attachments: [
        { id: att.id, filename: "retry-spec.png", contentType: "image/png", size: 512 },
      ],
    });
    // Older human message u1 reports hasNewerHumanMessage: true while u2 is live
    const olderTarget = await workThread.getWorkThreadMessageForRetry(db, {
      channelId: thread.channelId,
      messageId: u1.id,
      authorId: "owner",
    });
    expect(olderTarget?.hasNewerHumanMessage).toBe(true);
    expect(
      await workThread.getWorkThreadMessageForRetry(db, {
        channelId: otherThread.channelId,
        messageId: u2.id,
        authorId: "owner",
      }),
    ).toBeNull();
    expect(
      await workThread.getWorkThreadMessageForRetry(db, {
        channelId: thread.channelId,
        messageId: u2.id,
        authorId: "stranger",
      }),
    ).toBeNull();

    // P1-1a: fast-failing retry turn with matching excludeTurnId is NOT returned while older failed turn IS returned
    const fastFailDone = await seedWorkTurn(db, thread.channelId, "turn_retry_fast_fail_4", {
      start: { requireFailedStatus: true },
      status: "failed",
      finalText: "Partial fast-fail output",
      error: "Fast fail on new retry",
    });
    expect(fastFailDone && !fastFailDone.isDuplicate).toBe(true);
    const fastFailMsgId = fastFailDone && !fastFailDone.isDuplicate ? fastFailDone.message!.id : "";

    const failedExcludingNew = await workThread.listFailedWorkTurnMessagesAfterSeq(db, {
      channelId: thread.channelId,
      afterSeq: u2.seq,
      excludeTurnId: "turn_retry_fast_fail_4",
    });
    expect(failedExcludingNew.map((r) => r.id)).toEqual([failedMsgId]);
    expect(failedExcludingNew.map((r) => r.id)).not.toContain(fastFailMsgId);

    // Scanning from u1 stops at human message u2 so u2's failed turns are never deleted when retrying u1
    const failedAfterU1 = await workThread.listFailedWorkTurnMessagesAfterSeq(db, {
      channelId: thread.channelId,
      afterSeq: u1.seq,
    });
    expect(failedAfterU1).toEqual([]);

    // P1-2: soft-deleting u2 allows u1 to become the latest non-deleted human message again
    await db
      .update(communityMessage)
      .set({ deletedAt: new Date().toISOString(), content: "" })
      .where(eq(communityMessage.id, u2.id));
    const u1AfterU2Deleted = await workThread.getWorkThreadMessageForRetry(db, {
      channelId: thread.channelId,
      messageId: u1.id,
      authorId: "owner",
    });
    expect(u1AfterU2Deleted?.hasNewerHumanMessage).toBe(false);

    // Verify SQLite uses idx_message_channel_seq for both ASC and DESC range scans
    const ascPlan = sqlite
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id, seq, embeds, client_nonce FROM community_message WHERE channel_id = ? AND seq > ? AND deleted_at IS NULL ORDER BY seq ASC LIMIT 20",
      )
      .all(thread.channelId, u2.seq) as Array<{ detail: string }>;
    expect(ascPlan.some((step) => step.detail.includes("idx_message_channel_seq"))).toBe(true);
    const descPlan = sqlite
      .prepare(
        "EXPLAIN QUERY PLAN SELECT type, embeds, client_nonce FROM community_message WHERE channel_id = ? AND seq > ? AND deleted_at IS NULL ORDER BY seq DESC LIMIT 20",
      )
      .all(thread.channelId, u1.seq) as Array<{ detail: string }>;
    expect(descPlan.some((step) => step.detail.includes("idx_message_channel_seq"))).toBe(true);

    // requireFailedStatus succeeds atomically on failed thread
    const claimedRetry = await startOwnerTurn(db, thread.channelId, "turn_retry_ok_5", { requireFailedStatus: true });
    expect(claimedRetry && "thread" in claimedRetry && claimedRetry.thread.status).toBe("running");
  });

  it("supports enrolled bot mention-only access, Work Agent sender labeling, /.work/<id> inbox refs, and R2 cleanupKeys on delete", async () => {
    const { db } = database;
    await db.insert(user).values({
      id: "bot_1",
      name: "Claudette",
      discriminator: "4567",
      email: "bot1@example.test",
      isBot: 1,
      ownerUserId: "owner",
    }).run();

    const thread = await createOwnerThread(db);

    // Before enrollment, bot cannot access the work thread
    expect(await requireMessageSurfaceAccess(db, thread.channelId, "bot_1")).toMatchObject({ ok: false, status: 404 });
    expect((await resolveAndAuthorize(db, { kind: "channel_id", channelId: thread.channelId, accountId: "bot_1" })).ok).toBe(false);

    // Owner sends a plain message (seq 1) and Thread Agent replies with a work_turn embed mentioning bot_1 (seq 2)
    const msg1 = await sendOwnerMessage(db, thread.channelId, "Initial private context without mention");
    const turnResult = await seedWorkTurn(db, thread.channelId, "turn_mention_1", {
      finalText: "@Claudette#4567 please review",
    });
    expect(turnResult && !turnResult.isDuplicate).toBe(true);
    const turnMsg = turnResult && !turnResult.isDuplicate ? turnResult.message : null;
    expect(turnMsg).not.toBeNull();

    // Enroll bot_1 via enrollAndExtractOwnerBotMentions (sets addedAt="" and native level='mentions')
    await db.insert(communityBotBinding).values({
      userId: "bot_1",
      machineId: "mach-1",
      runtime: "claude",
      isActive: true,
    }).onConflictDoNothing().run();
    const enrolled = await workThread.enrollAndExtractOwnerBotMentions(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      messageId: turnMsg!.id,
      content: turnMsg!.content,
    });
    expect(enrolled.mentionedBotUserIds).toEqual(["bot_1"]);

    // Enrolled bot can read/access the work thread while stranger remains 404
    expect(await requireMessageSurfaceAccess(db, thread.channelId, "bot_1")).toMatchObject({ ok: true, value: { surface: "work_thread" } });
    expect(await requireMessageSurfaceAccess(db, thread.channelId, "stranger")).toMatchObject({ ok: false, status: 404 });
    expect(await membersResolver.resolveChannelContentRecipientUserIds(db, thread.channelId)).toEqual(expect.arrayContaining(["owner", "bot_1"]));

    // Native community_notification_setting(level='mentions') enforces mention-only for work_thread
    const botLookup = await notificationEligibility.loadUserNotificationSettingLookup(db, "bot_1");
    expect(notificationEligibility.resolveEffectiveNotificationLevel(
      botLookup,
      { id: thread.channelId, serverId: null, parentChannelId: null },
    )).toBe("mentions");
    const eligPlain = await notificationEligibility.resolveNotificationEligibilityForUsers(db, ["bot_1"], msg1!.id);
    expect(eligPlain.get("bot_1")).toMatchObject({ currentLevel: "mentions", hasAttention: false, isReadable: true });
    const eligMention = await notificationEligibility.resolveNotificationEligibilityForUsers(db, ["bot_1"], turnMsg!.id);
    expect(eligMention.get("bot_1")).toMatchObject({ currentLevel: "mentions", hasAttention: true, isReadable: true });

    // Agent inbox resolves /.work/<channelId>, delivers ONLY the mentioned message (bypassing join baseline), and labels Work Agent
    expect(await agentInbox.resolveUnreadNoticeChannel(db, { channelId: thread.channelId }, "bot_1")).toBe(`/.work/${thread.channelId}`);
    const unread = await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 10 });
    expect(unread.map((m) => m.id)).toEqual([turnMsg!.id]);
    const hydrated = await agentInbox.toAgentMessages(db, unread, "bot_1");
    expect(hydrated[0]).toMatchObject({
      channel: `/.work/${thread.channelId}`,
      sender: "Work Agent (claude)",
      content: { text: "@Claudette#4567 please review" },
    });
    const snapshot = await agentInbox.getInboxSnapshotForAgent(db, "bot_1");
    expect(snapshot).toEqual([
      expect.objectContaining({
        channelId: thread.channelId,
        pendingCount: 1,
        latestSender: "Work Agent (claude)",
        hasMention: true,
      }),
    ]);

    // Human DM list stays clean (no work_thread pollution)
    expect(await dmQueries.listDMs(db, "owner")).toHaveLength(0);
    expect(await inboxQueries.listReadableDmChannelIds(db, "owner")).toEqual([]);

    // Attach 3 files: (a) exclusive to work thread (with thumb), (b) shared with another channel, (c) referenced by community_page
    const otherThread = await createOwnerThread(db);
    const otherMsg = await sendOwnerMessage(db, otherThread.channelId, "Keep shared attachment");
    await db.insert(communityAttachment).values([
      { id: "att_excl", uploaderId: "owner", r2Key: "r2/excl.png", thumbnailR2Key: "r2/excl-thumb.webp", filename: "excl.png", contentType: "image/png", size: 100 },
      { id: "att_shared", uploaderId: "owner", r2Key: "r2/shared.png", thumbnailR2Key: null, filename: "shared.png", contentType: "image/png", size: 100 },
      { id: "att_page", uploaderId: "owner", r2Key: "r2/page.zip", thumbnailR2Key: null, filename: "page.zip", contentType: "application/zip", size: 100 },
    ]).run();
    await db.insert(communityMessageAttachment).values([
      { messageId: msg1!.id, attachmentId: "att_excl", position: 0 },
      { messageId: msg1!.id, attachmentId: "att_shared", position: 1 },
      { messageId: msg1!.id, attachmentId: "att_page", position: 2 },
      { messageId: otherMsg!.id, attachmentId: "att_shared", position: 0 },
    ]).run();
    await db.insert(communityPage).values({
      id: "page_keep",
      artifactId: "art_keep",
      ownerUserId: "owner",
      title: "Keep Page",
      archiveAttachmentId: "att_page",
      type: "page",
      createdAt: "2026-12-15T00:00:00.000Z",
    }).run();

    const deleted = await deleteMedia.deleteChannelWithMedia(db, {
      channelId: thread.channelId,
      serverId: null,
    });
    expect(deleted.deleted).toBe(true);
    expect(deleted.cleanupKeys?.sort()).toEqual(["r2/excl-thumb.webp", "r2/excl.png"]);
  });

  it("enforces resolveWorkRefTargetForMember defense-in-depth, enrolls only active owner bots, tracks recent bot msgs, 3-hop guard, and existing thread IDs", async () => {
    const { db } = database;
    await db.insert(user).values([
      { id: "stranger_owner", name: "Stranger", discriminator: "9999", email: "stranger2@example.test", isBot: false },
      { id: "owner_bot_active", name: "Evan You", discriminator: "4467", email: "evan@example.test", isBot: true, ownerUserId: "owner" },
      { id: "owner_bot_inactive", name: "PausedBot", discriminator: "1111", email: "paused@example.test", isBot: true, ownerUserId: "owner" },
      { id: "other_bot", name: "ForeignBot", discriminator: "2222", email: "foreign@example.test", isBot: true, ownerUserId: "stranger_owner" },
    ]).run();
    await db.insert(communityBotBinding).values([
      { userId: "owner_bot_active", machineId: "mach-1", runtime: "claude", isActive: true },
      { userId: "owner_bot_inactive", machineId: "mach-1", runtime: "claude", isActive: false },
      { userId: "other_bot", machineId: "mach-1", runtime: "claude", isActive: true },
    ]).run();

    const thread = await createOwnerThread(db);
    expect(thread.channelId).toMatch(/^[0-9a-z]{8}$/);

    const msg = await sendOwnerMessage(db, thread.channelId, "Looping in @Evan You#4467 plus @PausedBot#1111 and @ForeignBot#2222");

    const enrolled = await workThread.enrollAndExtractOwnerBotMentions(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      messageId: msg!.id,
      content: msg!.content,
      authorId: "owner",
    });
    expect(enrolled.mentionedBotUserIds).toEqual(["owner_bot_active"]);

    // Mid-sentence mention extracts owner bot identically (unified channel semantics)
    const midSentence = await workThread.enrollAndExtractOwnerBotMentions(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      content: "Please summarize @Evan You#4467's report",
      authorId: "owner",
    });
    expect(midSentence.mentionedBotUserIds).toEqual(["owner_bot_active"]);

    // Silent completed turn (empty text + reasoning-only block + zero attachments) transitions back to idle without persisting a blank message
    const started = await startOwnerTurn(db, thread.channelId, "turn_silent_1");
    expect(started && !("rejected" in started)).toBe(true);
    const silentDone = await completeOwnerTurn(db, thread.channelId, "turn_silent_1", {
      blocks: [{ kind: "reasoning", text: "Owner is speaking directly to the bot; stay silent." }],
      finalText: "   ",
      usage: { inputTokens: 100, outputTokens: 12 },
    });
    expect(silentDone).toMatchObject({ isDuplicate: false, message: null });
    expect(silentDone?.thread.status).toBe("idle");
    expect(silentDone?.thread.activeTurnId).toBeNull();

    // P1-3 replay guard: late duplicate startWorkTurn or completeWorkTurn for settled silent turnId cannot re-open a ghost running turn
    expect(await startOwnerTurn(db, thread.channelId, "turn_silent_1")).toBeNull();
    expect(await completeOwnerTurn(db, thread.channelId, "turn_silent_1", {
      blocks: [],
      finalText: "NO_REPLY",
    })).toMatchObject({ isDuplicate: true });

    // resolveAndAuthorize resolves work_thread for owner and active owner bots, rejecting strangers
    expect(await resolveAndAuthorize(db, { kind: "ref", ref: `/.work/${thread.channelId}`, accountId: "owner" }))
      .toMatchObject({ ok: true, resolved: { channel: { id: thread.channelId, creatorId: "owner" }, canonicalRef: `/.work/${thread.channelId}` } });
    expect(await resolveAndAuthorize(db, { kind: "ref", ref: `/.work/${thread.channelId}`, accountId: "owner_bot_active" }))
      .toMatchObject({ ok: true, resolved: { channel: { id: thread.channelId, creatorId: "owner" }, canonicalRef: `/.work/${thread.channelId}` } });
    expect(await resolveAndAuthorize(db, { kind: "ref", ref: `/.work/${thread.channelId}`, accountId: "stranger_owner" }))
      .toMatchObject({ ok: false, status: 404 });

    // P1-4: 3-hop consecutive bot work-turn counting excludes owner's initial work_turn, allows 3 full bot hops, and does not reset past 20 bot msgs
    const workEmbed = JSON.stringify([{ kind: "work_turn", turnId: "t1", runtime: "claude", status: "completed", blocks: [] }]);
    await messageQueries.createMessage(db, { channelId: thread.channelId, authorId: "owner", authorKind: "human", content: "Owner initial turn", embeds: workEmbed });
    expect(await workThread.countConsecutiveBotWorkTurnsSinceLastHuman(db, thread.channelId)).toBe(0);

    const botMsg1 = await messageQueries.createMessage(db, { channelId: thread.channelId, authorId: "owner_bot_active", authorKind: "bot", content: "Bot note A" });
    expect(await workThread.countConsecutiveBotWorkTurnsSinceLastHuman(db, thread.channelId, { excludeMessageId: botMsg1!.id })).toBe(0);
    await messageQueries.createMessage(db, { channelId: thread.channelId, authorId: "owner", authorKind: "human", content: "Bot-triggered turn 1", embeds: workEmbed });
    const botMsg2 = await messageQueries.createMessage(db, { channelId: thread.channelId, authorId: "owner_bot_active", authorKind: "bot", content: "Bot note B" });
    expect(await workThread.countConsecutiveBotWorkTurnsSinceLastHuman(db, thread.channelId, { excludeMessageId: botMsg2!.id })).toBe(1);
    await messageQueries.createMessage(db, { channelId: thread.channelId, authorId: "owner", authorKind: "human", content: "Bot-triggered turn 2", embeds: workEmbed });
    const botMsg3 = await messageQueries.createMessage(db, { channelId: thread.channelId, authorId: "owner_bot_active", authorKind: "bot", content: "Bot note C" });
    expect(await workThread.countConsecutiveBotWorkTurnsSinceLastHuman(db, thread.channelId, { excludeMessageId: botMsg3!.id })).toBe(2);
    await messageQueries.createMessage(db, { channelId: thread.channelId, authorId: "owner", authorKind: "human", content: "Bot-triggered turn 3", embeds: workEmbed });
    const botMsg4 = await messageQueries.createMessage(db, { channelId: thread.channelId, authorId: "owner_bot_active", authorKind: "bot", content: "Bot note D" });
    expect(await workThread.countConsecutiveBotWorkTurnsSinceLastHuman(db, thread.channelId, { excludeMessageId: botMsg4!.id })).toBe(3);

    // Unbounded steer / silent turns (>20 bot messages with zero work_turn rows) still stay capped
    await messageQueries.createMessage(db, { channelId: thread.channelId, authorId: "owner", authorKind: "human", content: "Human resets loop" });
    expect(await workThread.countConsecutiveBotWorkTurnsSinceLastHuman(db, thread.channelId)).toBe(0);
    let lastSpamId = "";
    for (let i = 0; i < 22; i += 1) {
      const m = await messageQueries.createMessage(db, { channelId: thread.channelId, authorId: "owner_bot_active", authorKind: "bot", content: `Bot steer ${i}` });
      lastSpamId = m!.id;
    }
    expect(await workThread.countConsecutiveBotWorkTurnsSinceLastHuman(db, thread.channelId, { excludeMessageId: lastSpamId })).toBeGreaterThanOrEqual(3);

    // Existing thread ID check for offline work:reconcile cleanup
    const existingIds = await workThread.listExistingWorkThreadChannelIds(db, "mach-1", [thread.channelId, "wt_deleted_offline"]);
    expect(existingIds.has(thread.channelId)).toBe(true);
    expect(existingIds.has("wt_deleted_offline")).toBe(false);
  });

  it("enforces P1-2 default mentions after notification clear, P1-6 real addedAt baseline & active owner-bot SQL read gates", async () => {
    const { db } = database;
    await db.insert(user).values([
      { id: "bot_p16", name: "GuardBot", discriminator: "5555", email: "guard@example.test", isBot: true, ownerUserId: "owner" },
    ]).run();
    await db.insert(communityBotBinding).values([
      { userId: "bot_p16", machineId: "mach-1", runtime: "claude", isActive: true },
    ]).run();

    const thread = await createOwnerThread(db);
    // Pre-enrollment owner history with an earlier timestamp
    const preEnrollIso = new Date(Date.now() - 60_000).toISOString();
    database.sqlite.prepare("UPDATE community_channel_member SET added_at = ? WHERE channel_id = ? AND user_id = ?")
      .run(new Date(Date.now() - 120_000).toISOString(), thread.channelId, "owner");
    const preMsg = await sendOwnerMessage(db, thread.channelId, "Private pre-enrollment note");
    database.sqlite.prepare("UPDATE community_message SET created_at = ? WHERE id = ?").run(preEnrollIso, preMsg!.id);

    // Enroll bot_p16 on a later @mention message
    const mentionMsg = await sendOwnerMessage(db, thread.channelId, "@GuardBot#5555 please take a look");
    await workThread.enrollAndExtractOwnerBotMentions(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      content: mentionMsg!.content,
      messageId: mentionMsg!.id,
      messageCreatedAt: mentionMsg!.createdAt,
      authorId: "owner",
    });

    // P1-6a: Real ISO addedAt (not "") sorts owner before bot in member list
    const members = await groupDmQueries.listGroupDmMembersWithMeta(db, thread.channelId);
    expect(members.map((m) => m.userId)).toEqual(["owner", "bot_p16"]);
    expect(members[1]!.addedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // P1-6b: Switching newly enrolled bot to "all" before advancing read cursor does NOT leak pre-enrollment message
    await notificationSettingQueries.setChannelLevel(db, {
      userId: "bot_p16",
      channelId: thread.channelId,
      level: "all",
      actorKind: "bot",
    });
    const unreadAfterAll = await agentInbox.listUnreadMessagesForAgent(db, "bot_p16", { max: 20 });
    expect(unreadAfterAll.map((m) => m.id)).toEqual([mentionMsg!.id]);

    // P1-2: Clearing notification override (even on legacy row with default_notification_level = NULL) keeps default = "mentions"
    await notificationSettingQueries.removeChannelOverride(db, {
      userId: "bot_p16",
      channelId: thread.channelId,
      actorKind: "bot",
    });
    database.sqlite.prepare("UPDATE community_channel SET default_notification_level = NULL WHERE id = ?").run(thread.channelId);

    const plainFollowUp = await sendOwnerMessage(db, thread.channelId, "Non-mention follow-up after clear");
    expect(await agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_p16", thread.channelId, mentionMsg!.seq)).toBe(false);
    const eligibilityPlain = await notificationEligibility.resolveNotificationEligibilityForUsers(db, ["bot_p16"], plainFollowUp!.id);
    expect(eligibilityPlain.get("bot_p16")?.currentLevel).toBe("mentions");

    const mentionFollowUp = await sendOwnerMessage(db, thread.channelId, "Hey @GuardBot#5555 check again");
    await db.insert(communityMention).values({
      messageId: mentionFollowUp!.id,
      userId: "bot_p16",
      kind: "mention",
    }).run();
    expect(await agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_p16", thread.channelId, plainFollowUp!.seq)).toBe(true);
    expect(mentionFollowUp!.seq).toBeGreaterThan(plainFollowUp!.seq);

    // P1-6c: Revoking/deactivating bot immediately blocks SQL/direct-ID read paths
    database.sqlite.prepare("UPDATE community_bot_binding SET is_active = 0 WHERE user_id = ?").run("bot_p16");
    expect(await workThread.listAccessibleWorkThreadsForUser(db, "bot_p16")).toEqual([]);
    expect((await resolveAndAuthorize(db, { kind: "channel_id", channelId: thread.channelId, accountId: "bot_p16" })).ok).toBe(false);
    expect((await agentInbox.listAccessVisibleAnchorScopeForUser(db, "bot_p16")).dmAndGroupChannels).toEqual([]);
    expect((await requireMessageSurfaceAccess(db, thread.channelId, "bot_p16")).ok).toBe(false);
  });

  it("reconcileUnsyncedLocalWorkTurn skips persisting an empty failed assistant message while settling thread error state", async () => {
    const { db } = database;
    const thread = await createOwnerThread(db);
    const reconciled = await reconcileLocalTurn(
      db,
      thread.channelId,
      "turn_local_empty_fail",
      { prompt: "Trigger empty failure" },
      {
        status: "failed",
        finalText: "",
        blocks: [{ kind: "reasoning", text: "Intermediate thought only" }],
        error: "Provider disconnected",
      },
    );
    expect(reconciled && !reconciled.alreadyPersisted).toBe(true);
    if (reconciled && !reconciled.alreadyPersisted) {
      expect(reconciled.userMessage?.content).toBe("Trigger empty failure");
      expect(reconciled.assistantMessage).toBeNull();
      expect(reconciled.thread.status).toBe("failed");
      expect(reconciled.thread.lastError).toBe("Provider disconnected");
    }
    const stored = await db
      .select()
      .from(communityMessage)
      .where(eq(communityMessage.channelId, thread.channelId));
    expect(stored).toHaveLength(1);
    expect(stored[0]?.content).toBe("Trigger empty failure");
  });

  it("enrollAndExtractOwnerBotMentions with allowEnroll=false wakes only already-enrolled bots and never auto-enrolls uninvited bots", async () => {
    const { db } = database;
    const thread = await createOwnerThread(db);
    await db.insert(user).values([
      { id: "bot_enrolled", name: "EnrolledBot", email: "en@bot.test", emailVerified: true, discriminator: "1001", isBot: true, ownerUserId: "owner", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
      { id: "bot_uninvited", name: "UninvitedBot", email: "un@bot.test", emailVerified: true, discriminator: "1002", isBot: true, ownerUserId: "owner", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
    ]).run();
    await db.insert(communityBotBinding).values([
      { userId: "bot_enrolled", machineId: thread.machineId, runtime: "codex", isActive: true, createdAt: "2026-01-01T00:00:00.000Z" },
      { userId: "bot_uninvited", machineId: thread.machineId, runtime: "codex", isActive: true, createdAt: "2026-01-01T00:00:00.000Z" },
    ]).run();
    // Explicitly enroll only bot_enrolled via human owner mention first
    const humanMsg = await sendOwnerMessage(db, thread.channelId, "@EnrolledBot#1001 join");
    await workThread.enrollAndExtractOwnerBotMentions(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      content: humanMsg!.content,
      messageId: humanMsg!.id,
    });
    // Assistant output mentioning both bots with allowEnroll: false MUST NOT enroll bot_uninvited
    const assistantMsg = await sendOwnerMessage(db, thread.channelId, "@EnrolledBot#1001 and @UninvitedBot#1002 check");
    const result = await workThread.enrollAndExtractOwnerBotMentions(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      content: assistantMsg!.content,
      messageId: assistantMsg!.id,
      allowEnroll: false,
    });
    expect(result.mentionedBotUserIds).toEqual(["bot_enrolled"]);
    // Passing preloaded ownerBots alongside allowEnroll: false still intersects with enrolled bots
    const withPreloaded = await workThread.enrollAndExtractOwnerBotMentions(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      content: assistantMsg!.content,
      allowEnroll: false,
      ownerBots: [
        { id: "bot_enrolled", userId: "bot_enrolled", name: "EnrolledBot", discriminator: "1001" },
        { id: "bot_uninvited", userId: "bot_uninvited", name: "UninvitedBot", discriminator: "1002" },
      ],
    });
    expect(withPreloaded.mentionedBotUserIds).toEqual(["bot_enrolled"]);
    const members = await groupDmQueries.listGroupDmMembersWithMeta(db, thread.channelId);
    expect(members.map((m) => m.userId).sort()).toEqual(["bot_enrolled", "owner"]);
  });

  it("batched updateWorkThreadMeta rejects started title+runtime change without mutating title, and enrollAndExtractOwnerBotMentions skips message lookup when seq is passed", async () => {
    const { db } = database;
    const thread = await createOwnerThread(db, { title: "Original Title", runtime: "claude" });
    await sendOwnerMessage(db, thread.channelId, "first message");

    // 1. Changing both title + runtime on a started thread MUST reject and leave title unchanged
    const rejected = await workThread.updateWorkThreadMeta(db, "owner", thread.channelId, {
      title: "Should Not Apply",
      runtime: "codex",
    });
    expect(rejected).toEqual({ ok: false, reason: "thread_started" });
    expect((await workThread.getWorkThreadForOwner(db, "owner", thread.channelId))?.title).toBe("Original Title");

    // 2. Title-only update on owned thread succeeds in one batch and returns updated title
    const renamed = await workThread.updateWorkThreadMeta(db, "owner", thread.channelId, {
      title: "Renamed Title",
    });
    expect(renamed.ok).toBe(true);
    if (renamed.ok) expect(renamed.thread.title).toBe("Renamed Title");

    // 3. Title-only update by non-owner returns not_found and does NOT mutate channel title
    const foreign = await workThread.updateWorkThreadMeta(db, "other-user", thread.channelId, {
      title: "Hijack Title",
    });
    expect(foreign).toEqual({ ok: false, reason: "not_found" });
    expect((await workThread.getWorkThreadForOwner(db, "owner", thread.channelId))?.title).toBe("Renamed Title");

    // 4. Changing both title + runtime on an UNSTARTED thread succeeds and applies both
    const fresh = await createOwnerThread(db, { title: "Fresh", runtime: "claude" });
    const switched = await workThread.updateWorkThreadMeta(db, "owner", fresh.channelId, {
      title: "Switched Fresh",
      runtime: "codex",
    });
    expect(switched.ok).toBe(true);
    if (switched.ok) {
      expect(switched.runtimeChanged).toBe(true);
      expect(switched.thread.runtime).toBe("codex");
      expect(switched.thread.title).toBe("Switched Fresh");
    }

    // 5. enrollAndExtractOwnerBotMentions with allowEnroll=false & messageSeq passed skips SELECT on community_message
    await db.insert(user).values({
      id: "bot_seq_skip",
      name: "SeqSkipBot",
      email: "seqskip@bot.test",
      emailVerified: true,
      discriminator: "2001",
      isBot: true,
      ownerUserId: "owner",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }).run();
    await db.insert(communityBotBinding).values({
      userId: "bot_seq_skip",
      machineId: thread.machineId,
      runtime: "codex",
      isActive: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    }).run();
    const msgForMention = await sendOwnerMessage(db, thread.channelId, "hello @SeqSkipBot#2001");
    await workThread.enrollAndExtractOwnerBotMentions(db, {
      channelId: thread.channelId,
      ownerUserId: "owner",
      messageId: msgForMention!.id,
      content: msgForMention!.content,
    });
    const sqlLog: string[] = [];
    const origPrepare = database.sqlite.prepare.bind(database.sqlite);
    const prepareSpy = vi.spyOn(database.sqlite, "prepare").mockImplementation(((sqlText: string) => {
      sqlLog.push(sqlText);
      return origPrepare(sqlText);
    }) as typeof database.sqlite.prepare);
    try {
      const mentionRes = await workThread.enrollAndExtractOwnerBotMentions(db, {
        channelId: thread.channelId,
        ownerUserId: "owner",
        messageId: msgForMention!.id,
        messageSeq: msgForMention!.seq,
        content: "hello @SeqSkipBot#2001",
        allowEnroll: false,
      });
      expect(mentionRes.mentionedBotUserIds).toEqual(["bot_seq_skip"]);
    } finally {
      prepareSpy.mockRestore();
    }
    expect(sqlLog.some((s) => /SELECT[\s\S]*FROM\s+"?community_message"?/i.test(s))).toBe(false);
  });
});

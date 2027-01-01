import { describe, it, expect, vi, beforeEach } from "vitest";

const mockGetWakeMessageScopeById = vi.fn();
const mockGetWakeMessageScopesByIds = vi.fn();
vi.mock("../../src/db/queries/community/message", () => ({
  getWakeMessageScopeById: (...a: unknown[]) => mockGetWakeMessageScopeById(...a),
  getWakeMessageScopesByIds: (...a: unknown[]) => mockGetWakeMessageScopesByIds(...a),
}));

const mockGetBotWakeContext = vi.fn();
const mockGetBotWakeContexts = vi.fn();
vi.mock("../../src/db/queries/community/bot", () => ({
  getBotWakeContext: (...a: unknown[]) => mockGetBotWakeContext(...a),
  getBotWakeContexts: (...a: unknown[]) => mockGetBotWakeContexts(...a),
}));

const mockHasMentionForMessage = vi.fn();
const mockListMentionedUserIdsForMessage = vi.fn();
const mockListMentionedPairsForMessages = vi.fn();
vi.mock("../../src/db/queries/community/mention", () => ({
  mentionPairKey: (messageId: string, userId: string) => `${messageId}\u0000${userId}`,
  hasMentionForMessage: (...a: unknown[]) => mockHasMentionForMessage(...a),
  listMentionedUserIdsForMessage: (...a: unknown[]) => mockListMentionedUserIdsForMessage(...a),
  listMentionedPairsForMessages: async (db: unknown, pairs: ReadonlyArray<{ messageId: string; userId: string }>) => {
    if (mockListMentionedPairsForMessages.getMockImplementation()) return mockListMentionedPairsForMessages(db, pairs);
    const byMsg = new Map<string, string[]>();
    for (const { messageId, userId } of pairs) (byMsg.get(messageId) ?? byMsg.set(messageId, []).get(messageId)!).push(userId);
    const out = new Set<string>();
    for (const [messageId, userIds] of byMsg) {
      const hit = userIds.length > 1
        ? [...((await mockListMentionedUserIdsForMessage(db, messageId, userIds)) ?? [])]
        : (await mockHasMentionForMessage(db, messageId, userIds[0]!)) ? [userIds[0]!] : [];
      for (const uid of hit) out.add(`${messageId}\u0000${uid}`);
    }
    return out;
  },
}));

const mockInsertBotAuditWakeTrigger = vi.fn();
const mockInsertBotAuditWakeTriggersBatch = vi.fn();
vi.mock("../../src/db/queries/community/bot-audit-log", () => ({
  insertBotAuditWakeTrigger: (...a: unknown[]) => mockInsertBotAuditWakeTrigger(...a),
  insertBotAuditWakeTriggersBatch: (...a: unknown[]) => mockInsertBotAuditWakeTriggersBatch(...a),
}));

const mockGetUsersByIds = vi.fn();
vi.mock("../../src/db/queries/user", () => ({
  getUsersByIds: (...a: unknown[]) => mockGetUsersByIds(...a),
}));

const mockCanBotReadWakeScope = vi.fn();
const mockCanBotsReadWakeScope = vi.fn();
vi.mock("../../src/db/queries/community/member", () => ({
  canBotReadWakeScope: (...a: unknown[]) => mockCanBotReadWakeScope(...a),
  canBotsReadWakeScope: (...a: unknown[]) => mockCanBotsReadWakeScope(...a),
}));

const mockResolveNotificationEligibilityForUsers = vi.fn();
const mockResolveNotificationEligibilityBatch = vi.fn();
vi.mock("../../src/db/queries/community/notification-eligibility", () => ({
  resolveNotificationEligibilityForUsers: (...a: unknown[]) => mockResolveNotificationEligibilityForUsers(...a),
  resolveNotificationEligibilityBatch: async (db: unknown, reqs: ReadonlyArray<{ messageId: string; userIds: readonly string[] }>) => {
    if (mockResolveNotificationEligibilityBatch.getMockImplementation()) return mockResolveNotificationEligibilityBatch(db, reqs);
    const entries = await Promise.all(reqs.map(async (r) => [r.messageId, await mockResolveNotificationEligibilityForUsers(db, [...r.userIds], r.messageId)] as const));
    return new Map(entries);
  },
}));

const mockResolveUnreadNoticeChannel = vi.fn();
const mockResolveUnreadNoticeChannelsBatch = vi.fn();
vi.mock("../../src/db/queries/community/agent-inbox", () => ({
  unreadNoticeChannelKey: (channelId: string, botUserId?: string) => `${channelId}\u0000${botUserId ?? ""}`,
  resolveUnreadNoticeChannel: (...a: unknown[]) => mockResolveUnreadNoticeChannel(...a),
  resolveUnreadNoticeChannelsBatch: async (db: unknown, reqs: ReadonlyArray<{ channelId: string; botUserId?: string }>) => {
    if (mockResolveUnreadNoticeChannelsBatch.getMockImplementation()) return mockResolveUnreadNoticeChannelsBatch(db, reqs);
    const sharedByCh = new Map<string, unknown>();
    const out = new Map<string, unknown>();
    for (const req of reqs) {
      if (!sharedByCh.has(req.channelId)) sharedByCh.set(req.channelId, await mockResolveUnreadNoticeChannel(db, { channelId: req.channelId }));
      const val = sharedByCh.get(req.channelId) ?? (req.botUserId ? await mockResolveUnreadNoticeChannel(db, { channelId: req.channelId }, req.botUserId) : null);
      out.set(`${req.channelId}\u0000${req.botUserId ?? ""}`, val);
    }
    return out;
  },
}));

import { createUnreadWakeBatchContext, dispatchOneUnreadWake } from "../../src/community/wake-dispatch";
import type { Database } from "../../src/db";

const fakeDb = {} as Database;

const MESSAGE_CHANNEL = {
  id: "msg_1",
  seq: 7,
  authorId: "u_human",
  channelId: "ch_1",
  dmConversationId: null,
};

const BOT_READY = {
  state: "ready" as const,
  botUserId: "bot_1",
  name: "zoe",
  discriminator: "0042",
  machineId: "machine_1",
  runtime: "claude",
  ownerUserId: "owner_1",
};

function seedReady() {
  mockGetWakeMessageScopeById.mockResolvedValue(MESSAGE_CHANNEL);
  mockGetBotWakeContext.mockResolvedValue(BOT_READY);
  mockCanBotReadWakeScope.mockResolvedValue(true);
  mockResolveNotificationEligibilityForUsers.mockResolvedValue(new Map([
    ["bot_1", { currentLevel: "all", hasAttention: false, isUnread: true, isReadable: true }],
  ]));
  mockResolveUnreadNoticeChannel.mockResolvedValue("/srv_1/general");
  mockGetUsersByIds.mockResolvedValue([{ id: "u_human", name: "gustavo", discriminator: "0042" }]);
  mockHasMentionForMessage.mockResolvedValue(false);
  mockInsertBotAuditWakeTrigger.mockResolvedValue({ id: "evt_1", createdAt: "2026-07-23T00:00:00.000Z" });
  mockInsertBotAuditWakeTriggersBatch.mockImplementation(async (db: unknown, entries: unknown[]) =>
    Promise.all(entries.map((entry) => mockInsertBotAuditWakeTrigger(db, entry))),
  );
}

function makeEnv(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>) {
  return { WS_DO_WORKER: { fetch: vi.fn(fetchImpl) } as unknown as Fetcher };
}

/**
 * `dispatchOneUnreadWake` is the ONE per-candidate function both
 * `src/queue-worker`'s real queue consumer and `src/web`'s dev-only inline
 * stand-in call — these tests exercise it through its real
 * `buildUnreadWakeCommand`/`sendWakeToMachine` wiring end-to-end (query
 * modules mocked, `fetch` mocked), so neither caller needs its own
 * "what does a wake candidate resolve to" test coverage.
 */
describe("dispatchOneUnreadWake", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resolves to { outcome: 'attempted' } when a socket write is attempted", async () => {
    seedReady();
    const env = makeEnv(async () => new Response(JSON.stringify({ attempted: 1 }), { status: 200 }));

    const result = await dispatchOneUnreadWake(fakeDb, env, { messageId: "msg_1", botUserId: "bot_1" });

    expect(result).toEqual({ outcome: "attempted" });
  });

  it("resolves to { outcome: 'attempted_nowhere', machineId } when no socket write is attempted", async () => {
    seedReady();
    const env = makeEnv(async () => new Response(JSON.stringify({ attempted: 0 }), { status: 200 }));

    const result = await dispatchOneUnreadWake(fakeDb, env, { messageId: "msg_1", botUserId: "bot_1" });

    expect(result).toEqual({ outcome: "attempted_nowhere", machineId: "machine_1" });
  });

  it("resolves to { outcome: 'skip', reason } without ever calling fetch when the rebuild is a skip", async () => {
    mockGetWakeMessageScopeById.mockResolvedValue(null);
    const fetchMock = vi.fn();
    const env = makeEnv(fetchMock);

    const result = await dispatchOneUnreadWake(fakeDb, env, { messageId: "msg_gone", botUserId: "bot_1" });

    expect(result).toEqual({ outcome: "skip", reason: "message_missing" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("propagates a throw from buildUnreadWakeCommand (caller decides retry vs log)", async () => {
    mockGetWakeMessageScopeById.mockRejectedValue(new Error("D1_ERROR: query failed"));
    const env = makeEnv(async () => new Response("{}", { status: 200 }));

    await expect(
      dispatchOneUnreadWake(fakeDb, env, { messageId: "msg_1", botUserId: "bot_1" }),
    ).rejects.toThrow("D1_ERROR");
  });

  it("propagates a throw from sendWakeToMachine (transient ws-do failure)", async () => {
    seedReady();
    const env = makeEnv(async () => new Response("boom", { status: 500 }));

    await expect(
      dispatchOneUnreadWake(fakeDb, env, { messageId: "msg_1", botUserId: "bot_1" }),
    ).rejects.toThrow();
  });

  it("calls sendWakeToMachine without waiting for writeWakeTriggerAudit to settle while still completing audit best-effort", async () => {
    seedReady();
    let releaseAuditSender!: (rows: Array<{ id: string; name: string; discriminator: string }>) => void;
    mockGetUsersByIds.mockImplementation(
      () => new Promise((resolve) => { releaseAuditSender = resolve; }),
    );
    const urls: string[] = [];
    const env = makeEnv(async (url) => {
      urls.push(url);
      if (url.includes("/forward-agent-wake")) {
        return new Response(JSON.stringify({ attempted: 1 }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    });

    const dispatchPromise = dispatchOneUnreadWake(fakeDb, env, { messageId: "msg_1", botUserId: "bot_1" });
    await vi.waitFor(() => {
      expect(urls.some((url) => url.includes("/forward-agent-wake"))).toBe(true);
    });
    expect(mockInsertBotAuditWakeTrigger).not.toHaveBeenCalled();

    releaseAuditSender([{ id: "u_human", name: "gustavo", discriminator: "0042" }]);
    await expect(dispatchPromise).resolves.toEqual({ outcome: "attempted" });
    expect(mockInsertBotAuditWakeTrigger).toHaveBeenCalledTimes(1);
    expect(urls.some((url) => url.includes("/internal/broadcast-bot-audit-event"))).toBe(true);
  });

  it("hands audit completion to waitUntil when provided so wake dispatch returns as soon as sendWakeToMachine completes", async () => {
    seedReady();
    let releaseAuditSender!: (rows: Array<{ id: string; name: string; discriminator: string }>) => void;
    mockGetUsersByIds.mockImplementation(
      () => new Promise((resolve) => { releaseAuditSender = resolve; }),
    );
    const pendingBackground: Promise<unknown>[] = [];
    const env = makeEnv(async (url) => {
      if (url.includes("/forward-agent-wake")) {
        return new Response(JSON.stringify({ attempted: 1 }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    });

    const result = await dispatchOneUnreadWake(
      fakeDb,
      env,
      { messageId: "msg_1", botUserId: "bot_1" },
      { waitUntil: (promise) => { pendingBackground.push(promise); } },
    );

    expect(result).toEqual({ outcome: "attempted" });
    expect(pendingBackground).toHaveLength(1);
    expect(mockInsertBotAuditWakeTrigger).not.toHaveBeenCalled();

    releaseAuditSender([{ id: "u_human", name: "gustavo", discriminator: "0042" }]);
    await Promise.all(pendingBackground);
    expect(mockInsertBotAuditWakeTrigger).toHaveBeenCalledTimes(1);
  });

  it("keeps wake dispatch succeeding when audit fails under concurrent execution", async () => {
    seedReady();
    mockInsertBotAuditWakeTrigger.mockRejectedValue(new Error("d1 audit blip"));
    const env = makeEnv(async () => new Response(JSON.stringify({ attempted: 1 }), { status: 200 }));

    await expect(
      dispatchOneUnreadWake(fakeDb, env, { messageId: "msg_1", botUserId: "bot_1" }),
    ).resolves.toEqual({ outcome: "attempted" });
  });

  it("batches multi-bot wakes per machine and isolates per-machine failures and skip reasons", async () => {
    mockGetWakeMessageScopeById.mockResolvedValue(MESSAGE_CHANNEL);
    mockGetBotWakeContexts.mockResolvedValue(new Map([
      ["bot_1", { ...BOT_READY, botUserId: "bot_1", machineId: "m_1" }],
      ["bot_2", { ...BOT_READY, botUserId: "bot_2", machineId: "m_1" }],
      ["bot_3", { ...BOT_READY, botUserId: "bot_3", machineId: "m_2" }],
      ["bot_4", { state: "bot_inactive" as const }],
    ]));
    mockResolveNotificationEligibilityForUsers.mockResolvedValue(new Map([
      ["bot_1", { currentLevel: "all", hasAttention: false, isUnread: true, isReadable: true }],
      ["bot_2", { currentLevel: "all", hasAttention: true, isUnread: true, isReadable: true }],
      ["bot_3", { currentLevel: "all", hasAttention: false, isUnread: true, isReadable: true }],
      ["bot_4", { currentLevel: "all", hasAttention: false, isUnread: true, isReadable: true }],
    ]));
    mockCanBotsReadWakeScope.mockResolvedValue(new Map([
      ["bot_1", true],
      ["bot_2", true],
      ["bot_3", true],
    ]));
    mockResolveUnreadNoticeChannel.mockResolvedValue("/srv_1/general");
    mockGetUsersByIds.mockResolvedValue([{ id: "u_human", name: "gustavo", discriminator: "0042" }]);
    mockListMentionedUserIdsForMessage.mockResolvedValue(new Set(["bot_2"]));
    mockInsertBotAuditWakeTriggersBatch.mockResolvedValue([
      { id: "evt_1", createdAt: "2026-07-23T00:00:00.000Z" },
      { id: "evt_2", createdAt: "2026-07-23T00:00:00.000Z" },
      { id: "evt_3", createdAt: "2026-07-23T00:00:00.000Z" },
    ]);

    const calls: string[] = [];
    const sentWakes: Array<{ agentId: string; direct?: boolean }> = [];
    const env = makeEnv(async (url, init) => {
      const pathname = new URL(url).pathname;
      calls.push(pathname);
      if (pathname.includes("/forward-agent-wake") && init?.body) {
        const parsed = JSON.parse(String(init.body)) as {
          agentId?: string;
          unreadNotice?: { direct?: boolean };
          commands?: Array<{ agentId: string; unreadNotice?: { direct?: boolean } }>;
        };
        if (parsed.commands) {
          for (const cmd of parsed.commands) {
            sentWakes.push({ agentId: cmd.agentId, direct: cmd.unreadNotice?.direct });
          }
        } else if (parsed.agentId) {
          sentWakes.push({ agentId: parsed.agentId, direct: parsed.unreadNotice?.direct });
        }
      }
      if (url.includes("/m_2/")) return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify({ attempted: 1 }), { status: 200 });
    });

    const inputs = [
      { messageId: "msg_1", botUserId: "bot_1" },
      { messageId: "msg_1", botUserId: "bot_2" },
      { messageId: "msg_1", botUserId: "bot_3" },
      { messageId: "msg_1", botUserId: "bot_4" },
    ];
    const pendingBg: Promise<unknown>[] = [];
    const batchContext = createUnreadWakeBatchContext(fakeDb, env, inputs, {
      waitUntil: (p) => { pendingBg.push(p); },
    });

    const settled = await Promise.allSettled(
      inputs.map((input) => dispatchOneUnreadWake(fakeDb, env, input, { batchContext })),
    );
    await Promise.all(pendingBg);

    expect(settled[0]).toEqual({ status: "fulfilled", value: { outcome: "attempted" } });
    expect(settled[1]).toEqual({ status: "fulfilled", value: { outcome: "attempted" } });
    expect(settled[2]!.status).toBe("rejected");
    expect(settled[3]).toEqual({ status: "fulfilled", value: { outcome: "skip", reason: "bot_inactive" } });

    expect(mockGetBotWakeContexts).toHaveBeenCalledTimes(1);
    expect(mockGetWakeMessageScopeById).toHaveBeenCalledTimes(1);
    expect(mockResolveNotificationEligibilityForUsers).toHaveBeenCalledTimes(1);
    expect(mockCanBotsReadWakeScope).toHaveBeenCalledTimes(1);
    expect(mockResolveUnreadNoticeChannel).toHaveBeenCalledTimes(1);
    expect(mockListMentionedUserIdsForMessage).not.toHaveBeenCalled();
    expect(sentWakes).toEqual([
      { agentId: "bot_1", direct: false },
      { agentId: "bot_2", direct: true },
      { agentId: "bot_3", direct: false },
    ]);
    const [, auditEntries] = mockInsertBotAuditWakeTriggersBatch.mock.calls[0] as [
      unknown,
      Array<{ botId: string; payload: { reason: string } }>,
    ];
    expect(auditEntries.map((e) => [e.botId, e.payload.reason])).toEqual([
      ["bot_1", "unread"],
      ["bot_2", "mention"],
      ["bot_3", "unread"],
    ]);
    expect(calls).toEqual(expect.arrayContaining([
      "/community-machine/by-id/m_1/forward-agent-wake-batch",
      "/community-machine/by-id/m_2/forward-agent-wake",
      "/internal/broadcast-bot-audit-events",
    ]));
  });

  it("excludes forbidden/already_read/muted/self_authored bots, supports DM per-bot notice fallback, and isolates message D1 throws", async () => {
    const msgDm = { ...MESSAGE_CHANNEL, id: "msg_dm", channelId: "dm_1", authorId: "bot_self" };
    mockGetWakeMessageScopeById.mockImplementation(async (_db, id) => {
      if (id === "msg_boom") throw new Error("D1 transient error");
      return msgDm;
    });
    const botIds = ["bot_ok", "bot_self", "bot_forbid", "bot_read", "bot_muted", "bot_boom"];
    mockGetBotWakeContexts.mockResolvedValue(new Map(
      botIds.map((id) => [id, { ...BOT_READY, botUserId: id, machineId: "m_1" }]),
    ));
    mockResolveNotificationEligibilityForUsers.mockResolvedValue(new Map([
      ["bot_ok", { currentLevel: "all", hasAttention: false, isUnread: true, isReadable: true }],
      ["bot_self", { currentLevel: "all", hasAttention: false, isUnread: true, isReadable: true }],
      ["bot_forbid", { currentLevel: "all", hasAttention: false, isUnread: true, isReadable: true }],
      ["bot_read", { currentLevel: "all", hasAttention: false, isUnread: false, isReadable: true }],
      ["bot_muted", { currentLevel: "nothing", hasAttention: false, isUnread: true, isReadable: true }],
    ]));
    mockCanBotsReadWakeScope.mockResolvedValue(new Map([
      ["bot_ok", true],
      ["bot_forbid", false],
      ["bot_read", true],
      ["bot_muted", true],
    ]));
    // Shared non-DM lookup returns null -> per-bot DM fallback resolves "/.dm/peer#0001"
    mockResolveUnreadNoticeChannel.mockImplementation(async (_db, _scope, viewerId) =>
      viewerId ? `/.dm/peer#${viewerId}` : null,
    );
    mockGetUsersByIds.mockResolvedValue([{ id: "bot_self", name: "sender", discriminator: "0001" }]);
    mockHasMentionForMessage.mockResolvedValue(false);
    mockInsertBotAuditWakeTrigger.mockResolvedValue({ id: "evt_1", createdAt: "2026-07-23T00:00:00.000Z" });
    mockInsertBotAuditWakeTriggersBatch.mockImplementation(async (db: unknown, entries: unknown[]) =>
      Promise.all(entries.map((entry) => mockInsertBotAuditWakeTrigger(db, entry))),
    );

    const wakeBodies: Array<{ agentId?: string; commands?: Array<{ agentId: string }> }> = [];
    const env = makeEnv(async (url, init) => {
      if (url.includes("/forward-agent-wake")) {
        wakeBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ attempted: 1 }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    });

    const inputs = [
      ...["bot_ok", "bot_self", "bot_forbid", "bot_read", "bot_muted"].map((botUserId) => ({ messageId: "msg_dm", botUserId })),
      { messageId: "msg_boom", botUserId: "bot_boom" },
    ];
    const batchContext = createUnreadWakeBatchContext(fakeDb, env, inputs);
    const settled = await Promise.allSettled(inputs.map((i) => dispatchOneUnreadWake(fakeDb, env, i, { batchContext })));

    expect(settled.slice(0, 5)).toEqual([
      { status: "fulfilled", value: { outcome: "attempted" } },
      { status: "fulfilled", value: { outcome: "skip", reason: "self_authored" } },
      { status: "fulfilled", value: { outcome: "skip", reason: "forbidden" } },
      { status: "fulfilled", value: { outcome: "skip", reason: "already_read" } },
      { status: "fulfilled", value: { outcome: "skip", reason: "muted" } },
    ]);
    expect(settled[5]!.status).toBe("rejected");
    expect(wakeBodies).toHaveLength(1);
    expect(wakeBodies[0]!.agentId).toBe("bot_ok");
    expect(mockInsertBotAuditWakeTrigger).toHaveBeenCalledTimes(1);
    expect(mockInsertBotAuditWakeTrigger).toHaveBeenCalledWith(
      fakeDb,
      expect.objectContaining({ botId: "bot_ok", payload: expect.objectContaining({ channel: "/.dm/peer#bot_ok" }) }),
    );
    expect(mockInsertBotAuditWakeTriggersBatch).toHaveBeenCalledTimes(1);
  });

  it("chunks >200 commands per machine and isolates chunk-level failures", async () => {
    const count = 205;
    const inputs = Array.from({ length: count }, (_, i) => ({ messageId: "msg_1", botUserId: `bot_${i}` }));
    mockGetWakeMessageScopeById.mockResolvedValue(MESSAGE_CHANNEL);
    mockGetBotWakeContexts.mockResolvedValue(new Map(
      inputs.map(({ botUserId }) => [botUserId, { ...BOT_READY, botUserId, machineId: "m_1" }]),
    ));
    mockResolveNotificationEligibilityForUsers.mockResolvedValue(new Map(
      inputs.map(({ botUserId }) => [botUserId, { currentLevel: "all", hasAttention: false, isUnread: true, isReadable: true }]),
    ));
    mockCanBotsReadWakeScope.mockResolvedValue(new Map(inputs.map(({ botUserId }) => [botUserId, true])));
    mockResolveUnreadNoticeChannel.mockResolvedValue("/srv_1/general");
    mockGetUsersByIds.mockResolvedValue([{ id: "u_human", name: "gustavo", discriminator: "0042" }]);
    mockListMentionedUserIdsForMessage.mockResolvedValue(new Set());
    mockInsertBotAuditWakeTriggersBatch.mockResolvedValue([]);

    const chunkSizes: number[] = [];
    let wakeCalls = 0;
    const env = makeEnv(async (url, init) => {
      if (url.includes("/forward-agent-wake-batch")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { commands: unknown[] };
        chunkSizes.push(body.commands.length);
        wakeCalls += 1;
        return wakeCalls === 1
          ? new Response(JSON.stringify({ attempted: body.commands.length }), { status: 200 })
          : new Response("chunk 2 boom", { status: 503 });
      }
      return new Response(null, { status: 204 });
    });

    const batchContext = createUnreadWakeBatchContext(fakeDb, env, inputs);
    const settled = await Promise.allSettled(inputs.map((i) => dispatchOneUnreadWake(fakeDb, env, i, { batchContext })));

    expect(chunkSizes).toEqual([200, 5]);
    expect(settled.slice(0, 200).every((r) => r.status === "fulfilled" && r.value.outcome === "attempted")).toBe(true);
    expect(settled.slice(200).every((r) => r.status === "rejected")).toBe(true);
  });

  function setupReadyBatchMocks(botMachines: Record<string, string>) {
    mockGetBotWakeContexts.mockResolvedValue(new Map(
      Object.entries(botMachines).map(([botUserId, machineId]) => [botUserId, { ...BOT_READY, botUserId, machineId }]),
    ));
    mockResolveNotificationEligibilityForUsers.mockImplementation(async (_db: unknown, botIds: string[]) => new Map(
      botIds.map((id) => [id, { currentLevel: "all", hasAttention: false, isUnread: true, isReadable: true }]),
    ));
    mockCanBotsReadWakeScope.mockImplementation(async (_db: unknown, botIds: string[]) => new Map(
      botIds.map((id) => [id, true]),
    ));
    mockResolveUnreadNoticeChannel.mockResolvedValue("/srv_1/general");
    mockGetUsersByIds.mockResolvedValue([{ id: "u_human", name: "gustavo", discriminator: "0042" }]);
    mockListMentionedUserIdsForMessage.mockResolvedValue(new Set());
    mockHasMentionForMessage.mockResolvedValue(false);
    mockInsertBotAuditWakeTriggersBatch.mockResolvedValue([]);
  }

  it("bounds per-message resolution concurrency to <= 6 and deduplicates shared channel notice lookups across distinct messages", async () => {
    const messageCount = 20;
    const inputs = Array.from({ length: messageCount }, (_, i) => ({
      messageId: `msg_${i}`,
      botUserId: `bot_${i % 4}`,
    }));
    let inFlight = 0;
    let peakInFlight = 0;
    mockGetWakeMessageScopeById.mockImplementation(async (_db: unknown, messageId: string) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      return { ...MESSAGE_CHANNEL, id: messageId };
    });
    setupReadyBatchMocks({ bot_0: "m_1", bot_1: "m_1", bot_2: "m_1", bot_3: "m_1" });

    let singleForwardCalls = 0;
    const env = makeEnv(async (url) => {
      if (url.endsWith("/forward-agent-wake")) {
        singleForwardCalls += 1;
        return new Response(JSON.stringify({ attempted: 1 }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    });

    const batchContext = createUnreadWakeBatchContext(fakeDb, env, inputs);
    const results = await Promise.all(inputs.map((i) => dispatchOneUnreadWake(fakeDb, env, i, { batchContext })));

    expect(results.every((r) => r.outcome === "attempted")).toBe(true);
    expect(peakInFlight).toBeLessThanOrEqual(6);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(mockGetBotWakeContexts).toHaveBeenCalledTimes(1);
    expect(mockResolveUnreadNoticeChannel).toHaveBeenCalledTimes(1);
    expect(singleForwardCalls).toBe(messageCount);
  });

  it("propagates transient notice-channel batch errors cleanly to affected wake callers", async () => {
    const inputs = Array.from({ length: 4 }, (_, i) => ({ messageId: `msg_${i}`, botUserId: "bot_1" }));
    mockGetWakeMessageScopeById.mockImplementation(async (_db: unknown, messageId: string) => ({
      ...MESSAGE_CHANNEL,
      id: messageId,
    }));
    setupReadyBatchMocks({ bot_1: "m_1" });
    mockResolveUnreadNoticeChannel.mockRejectedValueOnce(new Error("transient D1 notice failure"));

    const env = makeEnv(async () => new Response(JSON.stringify({ attempted: 1 }), { status: 200 }));
    const batchContext = createUnreadWakeBatchContext(fakeDb, env, inputs);
    const settled = await Promise.allSettled(inputs.map((i) => dispatchOneUnreadWake(fakeDb, env, i, { batchContext })));

    expect(mockResolveUnreadNoticeChannel).toHaveBeenCalledTimes(1);
    expect(settled.every((r) => r.status === "rejected")).toBe(true);
  });

  it("bounds concurrent machine wake RPCs to <= 6 across > 6 distinct machines", async () => {
    const inputs = Array.from({ length: 12 }, (_, i) => ({ messageId: "msg_1", botUserId: `bot_${i}` }));
    mockGetWakeMessageScopeById.mockResolvedValue(MESSAGE_CHANNEL);
    setupReadyBatchMocks(Object.fromEntries(inputs.map(({ botUserId }, i) => [botUserId, `m_${i}`])));

    let inFlight = 0;
    let peakInFlight = 0;
    const env = makeEnv(async (url) => {
      if (url.includes("/forward-agent-wake")) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 4));
        inFlight -= 1;
        return new Response(JSON.stringify({ attempted: 1 }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    });

    const batchContext = createUnreadWakeBatchContext(fakeDb, env, inputs);
    const results = await Promise.all(inputs.map((i) => dispatchOneUnreadWake(fakeDb, env, i, { batchContext })));

    expect(results.every((r) => r.outcome === "attempted")).toBe(true);
    expect(peakInFlight).toBeLessThanOrEqual(6);
    expect(peakInFlight).toBeGreaterThan(1);
  });

  it("isolates wake RPC failures between distinct 1-bot messages on the same machine while sharing context, notice, and audit batches", async () => {
    const inputs = [
      { messageId: "msg_1", botUserId: "bot_1" },
      { messageId: "msg_2", botUserId: "bot_2" },
    ];
    mockGetWakeMessageScopeById.mockImplementation(async (_db: unknown, messageId: string) => ({
      ...MESSAGE_CHANNEL,
      id: messageId,
      seq: messageId === "msg_1" ? 1 : 2,
    }));
    setupReadyBatchMocks({ bot_1: "m_1", bot_2: "m_1" });
    mockInsertBotAuditWakeTriggersBatch.mockResolvedValue([
      { id: "evt_1", createdAt: "2026-07-23T00:00:00.000Z" },
      { id: "evt_2", createdAt: "2026-07-23T00:00:00.000Z" },
    ]);

    const paths: string[] = [];
    const env = makeEnv(async (url, init) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path.endsWith("/forward-agent-wake")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { agentId?: string };
        if (body.agentId === "bot_2") return new Response("downstream 503", { status: 503 });
        return new Response(JSON.stringify({ attempted: 1 }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    });

    const batchContext = createUnreadWakeBatchContext(fakeDb, env, inputs);
    const settled = await Promise.allSettled(inputs.map((i) => dispatchOneUnreadWake(fakeDb, env, i, { batchContext })));

    expect(settled[0]).toEqual({ status: "fulfilled", value: { outcome: "attempted" } });
    expect(settled[1]?.status).toBe("rejected");
    expect(paths.filter((p) => p.includes("/forward-agent-wake"))).toEqual([
      "/community-machine/by-id/m_1/forward-agent-wake",
      "/community-machine/by-id/m_1/forward-agent-wake",
    ]);
    expect(mockGetBotWakeContexts).toHaveBeenCalledTimes(1);
    expect(mockResolveUnreadNoticeChannel).toHaveBeenCalledTimes(1);
    expect(mockInsertBotAuditWakeTriggersBatch).toHaveBeenCalledTimes(1);
    expect(paths.filter((p) => p === "/internal/broadcast-bot-audit-events")).toHaveLength(1);
  });

  const runBatchSettled = (
    inputs: ReadonlyArray<{ messageId: string; botUserId: string }>,
    env = makeEnv(async () => new Response(JSON.stringify({ attempted: 1 }), { status: 200 })),
    opts?: { coalesceByMachine?: boolean },
  ) => {
    const batchContext = createUnreadWakeBatchContext(fakeDb, env, inputs, opts);
    return Promise.allSettled(inputs.map((i) => dispatchOneUnreadWake(fakeDb, env, i, { batchContext })));
  };

  it("batches distinct message-scope lookups via getWakeMessageScopesByIds and coalesces same-machine wakes when coalesceByMachine is true", async () => {
    const inputs = Array.from({ length: 12 }, (_, i) => ({ messageId: `msg_${i}`, botUserId: `bot_${i}` }));
    mockGetWakeMessageScopesByIds.mockResolvedValueOnce(
      new Map(inputs.map(({ messageId }, idx) => [messageId, { ...MESSAGE_CHANNEL, id: messageId, seq: idx + 1 }])),
    );
    setupReadyBatchMocks(Object.fromEntries(inputs.map(({ botUserId }) => [botUserId, "m_1"])));

    const forwardBatches: Array<{ path: string; count: number }> = [];
    const env = makeEnv(async (url, init) => {
      const path = new URL(url).pathname;
      if (path.includes("/forward-agent-wake")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { commands?: unknown[] };
        forwardBatches.push({ path, count: body.commands?.length ?? 1 });
        return new Response(JSON.stringify({ attempted: body.commands?.length ?? 1 }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    });

    const settled = await runBatchSettled(inputs, env, { coalesceByMachine: true });
    expect(settled.every((r) => r.status === "fulfilled" && r.value.outcome === "attempted")).toBe(true);
    expect(mockGetWakeMessageScopesByIds).toHaveBeenCalledTimes(1);
    expect(mockGetWakeMessageScopeById).not.toHaveBeenCalled();
    expect(forwardBatches).toEqual([{ path: "/community-machine/by-id/m_1/forward-agent-wake-batch", count: 12 }]);
  });

  it("falls back to per-message getWakeMessageScopeById when batched getWakeMessageScopesByIds throws", async () => {
    const inputs = [{ messageId: "msg_a", botUserId: "bot_a" }, { messageId: "msg_b", botUserId: "bot_b" }];
    mockGetWakeMessageScopesByIds.mockRejectedValueOnce(new Error("batch scope error"));
    mockGetWakeMessageScopeById.mockImplementation(async (_db: unknown, messageId: string) => ({
      ...MESSAGE_CHANNEL, id: messageId, seq: messageId === "msg_a" ? 1 : 2,
    }));
    setupReadyBatchMocks({ bot_a: "m_1", bot_b: "m_1" });
    const settled = await runBatchSettled(inputs);
    expect(settled.every((r) => r.status === "fulfilled" && r.value.outcome === "attempted")).toBe(true);
    expect(mockGetWakeMessageScopesByIds).toHaveBeenCalledTimes(1);
    expect(mockGetWakeMessageScopeById).toHaveBeenCalledTimes(2);
  });

  it("propagates resolveNotificationEligibilityBatch failures to affected wake callers cleanly", async () => {
    const inputs = [{ messageId: "msg_1", botUserId: "bot_1" }, { messageId: "msg_2", botUserId: "bot_2" }];
    mockGetWakeMessageScopesByIds.mockResolvedValueOnce(new Map([
      ["msg_1", { ...MESSAGE_CHANNEL, id: "msg_1", seq: 1 }],
      ["msg_2", { ...MESSAGE_CHANNEL, id: "msg_2", seq: 2 }],
    ]));
    setupReadyBatchMocks({ bot_1: "m_1", bot_2: "m_1" });
    mockResolveNotificationEligibilityBatch.mockImplementationOnce(async () => { throw new Error("eligibility D1 down"); });
    const settled = await runBatchSettled(inputs);
    expect(settled.every((r) => r.status === "rejected")).toBe(true);
    expect((settled[0] as PromiseRejectedResult).reason).toMatchObject({ message: "eligibility D1 down" });
  });

  it("isolates per-channel canBotsReadWakeScope errors so healthy channels still dispatch", async () => {
    const inputs = [{ messageId: "msg_bad", botUserId: "bot_1" }, { messageId: "msg_ok", botUserId: "bot_2" }];
    mockGetWakeMessageScopesByIds.mockResolvedValueOnce(new Map([
      ["msg_bad", { ...MESSAGE_CHANNEL, id: "msg_bad", channelId: "ch_bad", seq: 1 }],
      ["msg_ok", { ...MESSAGE_CHANNEL, id: "msg_ok", channelId: "ch_ok", seq: 2 }],
    ]));
    setupReadyBatchMocks({ bot_1: "m_1", bot_2: "m_2" });
    mockCanBotsReadWakeScope.mockImplementation(async (_db: unknown, botIds: string[], scope: { channelId: string }) => {
      if (scope.channelId === "ch_bad") throw new Error("channel ACL read boom");
      return new Map(botIds.map((id) => [id, true]));
    });
    const settled = await runBatchSettled(inputs);
    expect(settled[0]?.status).toBe("rejected");
    expect((settled[0] as PromiseRejectedResult).reason).toMatchObject({ message: "channel ACL read boom" });
    expect(settled[1]).toEqual({ status: "fulfilled", value: { outcome: "attempted" } });
  });

  it("rejects only eligible bots when resolveUnreadNoticeChannelsBatch throws while letting already-skipped bots skip cleanly", async () => {
    const inputs = ["bot_ok", "bot_forbidden", "bot_read", "bot_muted"].map((botUserId) => ({ messageId: "msg_1", botUserId }));
    mockGetWakeMessageScopeById.mockResolvedValue(MESSAGE_CHANNEL);
    setupReadyBatchMocks({ bot_ok: "m_1", bot_forbidden: "m_1", bot_read: "m_1", bot_muted: "m_1" });
    mockCanBotsReadWakeScope.mockResolvedValue(new Map([["bot_ok", true], ["bot_forbidden", false], ["bot_read", true], ["bot_muted", true]]));
    mockResolveNotificationEligibilityForUsers.mockResolvedValue(new Map([
      ["bot_ok", { currentLevel: "all", hasAttention: false, isUnread: true, isReadable: true }],
      ["bot_forbidden", { currentLevel: "all", hasAttention: false, isUnread: true, isReadable: true }],
      ["bot_read", { currentLevel: "all", hasAttention: false, isUnread: false, isReadable: true }],
      ["bot_muted", { currentLevel: "nothing", hasAttention: false, isUnread: true, isReadable: true }],
    ]));
    mockResolveUnreadNoticeChannelsBatch.mockImplementationOnce(async () => { throw new Error("notice batch D1 down"); });
    const settled = await runBatchSettled(inputs);
    expect(settled[0]?.status).toBe("rejected");
    expect((settled[0] as PromiseRejectedResult).reason).toMatchObject({ message: "notice batch D1 down" });
    expect(settled.slice(1)).toEqual([
      { status: "fulfilled", value: { outcome: "skip", reason: "forbidden" } },
      { status: "fulfilled", value: { outcome: "skip", reason: "already_read" } },
      { status: "fulfilled", value: { outcome: "skip", reason: "muted" } },
    ]);
  });
});

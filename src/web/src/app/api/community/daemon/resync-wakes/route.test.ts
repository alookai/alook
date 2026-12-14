import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { mockBindingFetch, mockHttpFetch } = vi.hoisted(() => ({
  mockBindingFetch: vi.fn(),
  mockHttpFetch: vi.fn(),
}));

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(async () => ({ env: {
    DB: {},
    WS_DO_WORKER: { fetch: mockBindingFetch },
    DEV_WS_DO_URL: "http://localhost:8789",
  } })),
}));

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})), getPrimaryDb: vi.fn(() => ({})) }));

const mockFindCred = vi.fn();
const mockListBotsForMachine = vi.fn();
const mockListAccessVisibleAnchorScopeForUser = vi.fn();
const DEFAULT_ANCHOR_SCOPE = {
  topLevelServerChannels: [{ id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, archived: 0 }],
  dmAndGroupChannels: [],
  anchorChannelIds: ["ch_1"],
};
const mockGetLatestUnreadMessageForAgent = vi.fn();
const mockCountMarksForUser = vi.fn();
const mockListUserIdsWithAnyMarks = vi.fn();
const mockLoadNotificationSettingLookupsForUsers = vi.fn();
const mockDispatchOneUnreadWake = vi.fn();
const mockResyncBotPrivateInboxForBots = vi.fn();

vi.mock("@alook/shared/wake-dispatch", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/wake-dispatch")>("@alook/shared/wake-dispatch")
  return {
    ...actual,
    dispatchOneUnreadWake: (...a: unknown[]) => mockDispatchOneUnreadWake(...a),
  }
})
vi.mock("@alook/shared/bot-private-inbox-dispatch", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/bot-private-inbox-dispatch")>("@alook/shared/bot-private-inbox-dispatch")
  return {
    ...actual,
    resyncBotPrivateInboxForBots: (...a: unknown[]) => mockResyncBotPrivateInboxForBots(...a),
  }
})
vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    queries: {
      communityMachine: {
        findActiveCredentialByBearer: (...a: unknown[]) => mockFindCred(...a),
      },
      communityBot: {
        listBotsForMachine: (...a: unknown[]) => mockListBotsForMachine(...a),
      },
      communityAgentInbox: {
        listAccessVisibleAnchorScopeForUser: (...a: unknown[]) =>
          mockListAccessVisibleAnchorScopeForUser(...a),
        getLatestUnreadMessageForAgent: (...a: unknown[]) =>
          mockGetLatestUnreadMessageForAgent(...a),
      },
      communityNotificationEligibility: {
        loadNotificationSettingLookupsForUsers: (...a: unknown[]) =>
          mockLoadNotificationSettingLookupsForUsers(...a),
      },
      communityMessageMark: {
        countMarksForUser: (...a: unknown[]) => mockCountMarksForUser(...a),
        listUserIdsWithAnyMarks: (...a: unknown[]) => mockListUserIdsWithAnyMarks(...a),
      },
    },
  }
});

import { POST } from "./route";
import { makeRuntimeConfig, type HostCommand } from "@alook/shared";
import { sendWakeToMachine } from "@alook/shared/wake-dispatch";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function req(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/community/daemon/resync-wakes", {
    method: "POST",
    headers,
  });
}

describe("POST /api/community/daemon/resync-wakes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDispatchOneUnreadWake.mockReset();
    mockResyncBotPrivateInboxForBots.mockReset();
    mockResyncBotPrivateInboxForBots.mockResolvedValue({ attempted: 0, dispatched: 0, blocked: 0, dispatchedBotIds: [] });
    mockListAccessVisibleAnchorScopeForUser.mockReset();
    mockListAccessVisibleAnchorScopeForUser.mockResolvedValue(DEFAULT_ANCHOR_SCOPE);
    mockCountMarksForUser.mockReset();
    mockCountMarksForUser.mockResolvedValue(0);
    mockListUserIdsWithAnyMarks.mockReset();
    mockListUserIdsWithAnyMarks.mockImplementation(async (_db: unknown, ids: string[]) => new Set(ids));
    mockLoadNotificationSettingLookupsForUsers.mockReset();
    mockLoadNotificationSettingLookupsForUsers.mockResolvedValue(new Map());
    mockBindingFetch.mockReset();
    mockHttpFetch.mockReset();
    mockFindCred.mockResolvedValue({
      credentialId: "cmk_ok",
      userId: "u_1",
      machineId: "cm_1",
    });
  });

  it("returns { attempted: 0, markedBotIds: [] } and does nothing when the machine has no bots", async () => {
    mockListBotsForMachine.mockResolvedValue([]);
    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ attempted: 0, markedBotIds: [] });
    expect(mockListAccessVisibleAnchorScopeForUser).not.toHaveBeenCalled();
    expect(mockGetLatestUnreadMessageForAgent).not.toHaveBeenCalled();
    expect(mockCountMarksForUser).not.toHaveBeenCalled();
    expect(mockDispatchOneUnreadWake).not.toHaveBeenCalled();
  });

  it("dispatches a wake for a bot with pending unread and omits it from markedBotIds", async () => {
    mockListBotsForMachine.mockResolvedValue([
      { id: "bot_1", name: "Gus", description: "" },
    ]);
    mockGetLatestUnreadMessageForAgent.mockResolvedValue({
      messageId: "msg_1",
    });
    mockDispatchOneUnreadWake.mockResolvedValue({ outcome: "attempted" });
    mockCountMarksForUser.mockResolvedValue(2);

    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));

    expect(mockGetLatestUnreadMessageForAgent).toHaveBeenCalledWith(
      expect.anything(),
      "bot_1",
      { anchorScope: DEFAULT_ANCHOR_SCOPE },
    );
    expect(mockDispatchOneUnreadWake).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { messageId: "msg_1", botUserId: "bot_1" },
    );
    expect(mockCountMarksForUser).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({ attempted: 1, markedBotIds: [] });
  });

  it("skips bots with no pending unread and no marks — not counted, dispatch never called for them", async () => {
    mockListBotsForMachine.mockResolvedValue([
      { id: "bot_1", name: "Gus", description: "" },
    ]);
    mockGetLatestUnreadMessageForAgent.mockResolvedValue(null);

    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));

    expect(mockDispatchOneUnreadWake).not.toHaveBeenCalled();
    expect(mockCountMarksForUser).toHaveBeenCalledWith(
      expect.anything(),
      "bot_1",
      { visibleAnchorChannelIds: ["ch_1"] },
    );
    expect(await res.json()).toEqual({ attempted: 0, markedBotIds: [] });
  });

  it("returns markedBotIds for bots with visible un-cleared marks and no unread", async () => {
    mockListBotsForMachine.mockResolvedValue([
      { id: "bot_marked", name: "Maia", description: "" },
      { id: "bot_clean", name: "Clean", description: "" },
    ]);
    mockGetLatestUnreadMessageForAgent.mockResolvedValue(null);
    mockCountMarksForUser.mockImplementation(async (_db, botId: string) =>
      botId === "bot_marked" ? 2 : 0,
    );

    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));

    expect(mockDispatchOneUnreadWake).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({ attempted: 0, markedBotIds: ["bot_marked"] });
  });

  it("omits bots woken via private inbox from markedBotIds", async () => {
    mockListBotsForMachine.mockResolvedValue([
      { id: "bot_priv", name: "Priv", description: "" },
      { id: "bot_marked", name: "Marked", description: "" },
    ]);
    mockGetLatestUnreadMessageForAgent.mockResolvedValue(null);
    mockResyncBotPrivateInboxForBots.mockResolvedValue({
      attempted: 1,
      dispatched: 1,
      blocked: 0,
      dispatchedBotIds: ["bot_priv"],
    });
    mockCountMarksForUser.mockResolvedValue(1);

    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));

    expect(mockCountMarksForUser).toHaveBeenCalledTimes(1);
    expect(mockCountMarksForUser).toHaveBeenCalledWith(
      expect.anything(),
      "bot_marked",
      { visibleAnchorChannelIds: ["ch_1"] },
    );
    expect(await res.json()).toEqual({ attempted: 1, markedBotIds: ["bot_marked"] });
  });

  it("skips unread and mark queries when a bot has no visible channels", async () => {
    mockListBotsForMachine.mockResolvedValue([
      { id: "bot_no_access", name: "Hidden", description: "" },
    ]);
    mockListAccessVisibleAnchorScopeForUser.mockResolvedValue({
      topLevelServerChannels: [],
      dmAndGroupChannels: [],
      anchorChannelIds: [],
    });

    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));

    expect(mockGetLatestUnreadMessageForAgent).not.toHaveBeenCalled();
    expect(mockCountMarksForUser).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({ attempted: 0, markedBotIds: [] });
  });

  it("checks marks when unread dispatch returns skip or attempted_nowhere", async () => {
    mockListBotsForMachine.mockResolvedValue([
      { id: "bot_1", name: "a", description: "" },
      { id: "bot_2", name: "b", description: "" },
    ]);
    mockGetLatestUnreadMessageForAgent.mockResolvedValue({
      messageId: "msg_x",
    });
    mockDispatchOneUnreadWake
      .mockResolvedValueOnce({ outcome: "skip", reason: "already_read" })
      .mockResolvedValueOnce({
        outcome: "attempted_nowhere",
        machineId: "cm_1",
      });
    mockCountMarksForUser.mockImplementation(async (_db, botId: string) =>
      botId === "bot_1" ? 1 : 0,
    );

    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));

    expect(await res.json()).toEqual({ attempted: 0, markedBotIds: ["bot_1"] });
  });

  it("degrades gracefully when countMarksForUser fails transiently", async () => {
    mockListBotsForMachine.mockResolvedValue([
      { id: "bot_1", name: "a", description: "" },
    ]);
    mockGetLatestUnreadMessageForAgent.mockResolvedValue(null);
    mockCountMarksForUser.mockRejectedValue(new Error("d1 timeout"));

    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ attempted: 0, markedBotIds: [] });
  });

  it("401 without Authorization", async () => {
    const res = await POST(req());
    expect(res.status).toBe(401);
    expect(mockListBotsForMachine).not.toHaveBeenCalled();
  });

  it("401 with unknown credential", async () => {
    mockFindCred.mockResolvedValue(null);
    const res = await POST(req({ Authorization: "Bearer cmk_bad" }));
    expect(res.status).toBe(401);
  });

  it("Mellicent regression: bot on a server whose only unread lives in a non-participated forum_post — feeder returns null → attempted: 0", async () => {
    mockListBotsForMachine.mockResolvedValue([
      { id: "bot_Y", name: "Mellicent", description: "" },
    ]);
    mockGetLatestUnreadMessageForAgent.mockResolvedValue(null);

    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));

    expect(await res.json()).toEqual({ attempted: 0, markedBotIds: [] });
    expect(mockDispatchOneUnreadWake).not.toHaveBeenCalled();
  });

  it("batches notification settings and mark prefilter across bots, skipping countMarksForUser for zero-mark bots", async () => {
    const bot1Settings = { byChannelId: new Map([["ch_1", "mentions"]]), byServerId: new Map() };
    const bot2Settings = { byChannelId: new Map(), byServerId: new Map() };
    mockListBotsForMachine.mockResolvedValue([
      { id: "bot_1", name: "B1", description: "" },
      { id: "bot_2", name: "B2", description: "" },
      { id: "bot_3", name: "B3", description: "" },
    ]);
    mockLoadNotificationSettingLookupsForUsers.mockResolvedValue(new Map([
      ["bot_1", bot1Settings],
      ["bot_2", bot2Settings],
    ]));
    mockListUserIdsWithAnyMarks.mockResolvedValue(new Set(["bot_2"]));
    mockGetLatestUnreadMessageForAgent.mockResolvedValue(null);
    mockCountMarksForUser.mockResolvedValue(3);

    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ attempted: 0, markedBotIds: ["bot_2"] });
    expect(mockLoadNotificationSettingLookupsForUsers).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      ["bot_1", "bot_2", "bot_3"],
      { includeServerDefaults: true },
    );
    expect(mockListUserIdsWithAnyMarks).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      ["bot_1", "bot_2", "bot_3"],
    );
    expect(mockGetLatestUnreadMessageForAgent).toHaveBeenCalledWith(
      expect.anything(),
      "bot_1",
      { anchorScope: DEFAULT_ANCHOR_SCOPE, settings: bot1Settings },
    );
    // Only bot_2 was returned by listUserIdsWithAnyMarks; bot_1 and bot_3 skipped countMarksForUser.
    expect(mockCountMarksForUser).toHaveBeenCalledTimes(1);
    expect(mockCountMarksForUser).toHaveBeenCalledWith(
      expect.anything(),
      "bot_2",
      { visibleAnchorChannelIds: ["ch_1"] },
    );
  });
});


describe("resync wake transport", () => {
  const command: HostCommand = {
    type: "agent:wake",
    agentId: "bot_1",
    config: makeRuntimeConfig({ runtime: "antigravity" }),
    launchId: "launch_1",
    unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
  };
  const path = "/community-machine/by-id/cm_1/forward-agent-wake";
  const receipt = () => Response.json({ attempted: 1 });

  beforeEach(() => {
    vi.clearAllMocks();
    mockBindingFetch.mockReset();
    mockHttpFetch.mockReset();
    vi.stubEnv("NODE_ENV", "development");
    vi.stubGlobal("fetch", mockHttpFetch);
    mockFindCred.mockResolvedValue({ credentialId: "cmk_ok", userId: "u_1", machineId: "cm_1" });
    mockListBotsForMachine.mockResolvedValue([{ id: "bot_1" }]);
    mockListAccessVisibleAnchorScopeForUser.mockResolvedValue(DEFAULT_ANCHOR_SCOPE);
    mockCountMarksForUser.mockResolvedValue(0);
    mockResyncBotPrivateInboxForBots.mockResolvedValue({ attempted: 0, dispatched: 0, blocked: 0, dispatchedBotIds: [] });
    mockGetLatestUnreadMessageForAgent.mockResolvedValue({ messageId: "msg_1" });
    mockDispatchOneUnreadWake.mockImplementation(async (_db, env) => {
      const { attempted } = await sendWakeToMachine(env, "cm_1", command);
      return { outcome: attempted ? "attempted" : "attempted_nowhere" };
    });
  });

  it.each(["503", "throw"])("development recovers a binding %s through the same worker path and wake body", async (failure) => {
    if (failure === "503") mockBindingFetch.mockResolvedValue(new Response("unavailable", { status: 503 }));
    else mockBindingFetch.mockRejectedValue(new Error("binding disconnected"));
    mockHttpFetch.mockResolvedValue(receipt());

    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));

    expect(await res.json()).toEqual({ attempted: 1, markedBotIds: [] });
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command) };
    expect(mockBindingFetch).toHaveBeenCalledWith(`http://internal${path}`, init);
    expect(mockHttpFetch).toHaveBeenCalledWith(`http://localhost:8789${path}`, init);
  });

  it("successful binding stays binding-only", async () => {
    mockBindingFetch.mockImplementation(async (input: string) => {
      if (input.includes("/owner-schedule/")) {
        return Response.json({ attempted: 0, dispatched: 0, blocked: 0 });
      }
      return receipt();
    });
    expect(await (await POST(req({ Authorization: "Bearer cmk_ok" }))).json()).toEqual({ attempted: 1, markedBotIds: [] });
    expect(mockHttpFetch).not.toHaveBeenCalled();
  });

  it("flushes pending system private inbox events (schedule + webhook) through one unified resync path", async () => {
    mockGetLatestUnreadMessageForAgent.mockResolvedValue(null);
    mockResyncBotPrivateInboxForBots.mockResolvedValue({ attempted: 3, dispatched: 2, blocked: 1, dispatchedBotIds: ["bot_1"] });
    expect(await (await POST(req({ Authorization: "Bearer cmk_ok" }))).json()).toEqual({ attempted: 2, markedBotIds: [] });
    expect(mockResyncBotPrivateInboxForBots).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Function),
      "u_1",
      ["bot_1"],
      expect.objectContaining({ notifyScheduleChange: expect.any(Function) }),
    );
  });

  it("development preserves a binding 4xx without HTTP fallback", async () => {
    mockBindingFetch.mockResolvedValue(new Response("bad request", { status: 400 }));
    await expect(POST(req({ Authorization: "Bearer cmk_ok" }))).rejects.toThrow("ws-do route returned 400");
    expect(mockHttpFetch).not.toHaveBeenCalled();
  });

  it.each(["503", "throw"])("production preserves binding %s failure without HTTP fallback", async (failure) => {
    vi.stubEnv("NODE_ENV", "production");
    if (failure === "503") mockBindingFetch.mockResolvedValue(new Response("unavailable", { status: 503 }));
    else mockBindingFetch.mockRejectedValue(new Error("binding disconnected"));
    await expect(POST(req({ Authorization: "Bearer cmk_ok" }))).rejects.toThrow(failure === "503" ? "ws-do route returned 503" : "binding disconnected");
    expect(mockHttpFetch).not.toHaveBeenCalled();
  });

  it("failed development fallback remains a resync failure", async () => {
    mockBindingFetch.mockResolvedValue(new Response("unavailable", { status: 503 }));
    mockHttpFetch.mockResolvedValue(new Response("worker unavailable", { status: 502 }));
    await expect(POST(req({ Authorization: "Bearer cmk_ok" }))).rejects.toThrow("ws-do route returned 502");
  });
});

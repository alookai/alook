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

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})) }));

const mockFindCred = vi.fn();
const mockListBotsForMachine = vi.fn();
const mockGetLatestUnreadMessageForAgent = vi.fn();
const mockDispatchOneUnreadWake = vi.fn();
const mockResyncBotPrivateInboxForBots = vi.fn();

vi.mock("@ameyateams/shared", async () => {
  const actual = await vi.importActual<any>("@ameyateams/shared");
  return {
    ...actual,
    dispatchOneUnreadWake: (...a: unknown[]) => mockDispatchOneUnreadWake(...a),
    resyncBotPrivateInboxForBots: (...a: unknown[]) => mockResyncBotPrivateInboxForBots(...a),
    queries: {
      communityMachine: {
        findActiveCredentialByBearer: (...a: unknown[]) => mockFindCred(...a),
      },
      communityBot: {
        listBotsForMachine: (...a: unknown[]) => mockListBotsForMachine(...a),
      },
      communityAgentInbox: {
        getLatestUnreadMessageForAgent: (...a: unknown[]) =>
          mockGetLatestUnreadMessageForAgent(...a),
      },
    },
  };
});

import { POST } from "./route";
import { makeRuntimeConfig, sendWakeToMachine, type HostCommand } from "@ameyateams/shared";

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
    mockResyncBotPrivateInboxForBots.mockResolvedValue({ attempted: 0, dispatched: 0, blocked: 0 });
    mockBindingFetch.mockReset();
    mockHttpFetch.mockReset();
    mockFindCred.mockResolvedValue({
      credentialId: "cmk_ok",
      userId: "u_1",
      machineId: "cm_1",
    });
  });

  it("returns { attempted: 0 } and does nothing when the machine has no bots", async () => {
    mockListBotsForMachine.mockResolvedValue([]);
    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ attempted: 0 });
    expect(mockGetLatestUnreadMessageForAgent).not.toHaveBeenCalled();
    expect(mockDispatchOneUnreadWake).not.toHaveBeenCalled();
  });

  it("dispatches a wake for a bot with pending unread and counts it", async () => {
    mockListBotsForMachine.mockResolvedValue([
      { id: "bot_1", name: "Gus", description: "" },
    ]);
    mockGetLatestUnreadMessageForAgent.mockResolvedValue({
      messageId: "msg_1",
    });
    mockDispatchOneUnreadWake.mockResolvedValue({ outcome: "attempted" });

    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));

    expect(mockDispatchOneUnreadWake).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { messageId: "msg_1", botUserId: "bot_1" },
    );
    expect(await res.json()).toEqual({ attempted: 1 });
  });

  it("skips bots with no pending unread — not counted, dispatch never called for them", async () => {
    mockListBotsForMachine.mockResolvedValue([
      { id: "bot_1", name: "Gus", description: "" },
    ]);
    mockGetLatestUnreadMessageForAgent.mockResolvedValue(null);

    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));

    expect(mockDispatchOneUnreadWake).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({ attempted: 0 });
  });

  it("does not count a skip/attempted_nowhere outcome as attempted", async () => {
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

    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));

    expect(await res.json()).toEqual({ attempted: 0 });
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
    // Post-fix behaviour: `getLatestUnreadMessageForAgent` applies the
    // thread-participation post-filter,
    // so a message in a forum_post the bot isn't a participant of no longer
    // surfaces. The feeder returns null → resync-wakes reports attempted: 0 and
    // never touches the wake dispatcher.
    mockListBotsForMachine.mockResolvedValue([
      { id: "bot_Y", name: "Mellicent", description: "" },
    ]);
    mockGetLatestUnreadMessageForAgent.mockResolvedValue(null);

    const res = await POST(req({ Authorization: "Bearer cmk_ok" }));

    expect(await res.json()).toEqual({ attempted: 0 });
    expect(mockDispatchOneUnreadWake).not.toHaveBeenCalled();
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
    mockResyncBotPrivateInboxForBots.mockResolvedValue({ attempted: 0, dispatched: 0, blocked: 0 });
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

    expect(await res.json()).toEqual({ attempted: 1 });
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
    expect(await (await POST(req({ Authorization: "Bearer cmk_ok" }))).json()).toEqual({ attempted: 1 });
    expect(mockHttpFetch).not.toHaveBeenCalled();
  });

  it("flushes pending system private inbox events (schedule + webhook) through one unified resync path", async () => {
    mockGetLatestUnreadMessageForAgent.mockResolvedValue(null);
    mockResyncBotPrivateInboxForBots.mockResolvedValue({ attempted: 3, dispatched: 2, blocked: 1 });
    expect(await (await POST(req({ Authorization: "Bearer cmk_ok" }))).json()).toEqual({ attempted: 2 });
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

import {
  BUSINESS_SCHEMA_VERSION,
  OWNER_SECURITY_BLOCK_RING_MAX_ITEMS,
  OWNER_SECURITY_BLOCK_TTL_MS,
  SDK_WS_SESSION_PREFIX,
  WS_EVENTS,
  type OwnerSecurityBlockEvent,
} from "@alook/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockWebSocket } from "../__mocks__/cf";
import { handleOwnerSecurity } from "../routes/owner-security";
import { IDENTITY_KEY } from "./internal";
import {
  AUTHENTICATED_MACHINE_ID_HEADER,
  OWNER_SECURITY_BLOCKS_STORAGE_KEY,
  sendOwnerSecurityBlocksSnapshot,
} from "./owner-security-blocks";
import {
  cleanupHarness,
  createDO,
  createMachineSocket,
  createUserSocket,
  mockStubFetch,
  resetHarness,
} from "./test-harness";

function makeBlockItem(overrides: Partial<OwnerSecurityBlockEvent> = {}): OwnerSecurityBlockEvent {
  return {
    eventId: "blk_evt_1",
    occurredAt: Date.now(),
    machineId: "cm_1",
    machineLabel: "MacBook Pro",
    category: "message",
    hint: "device_reapproval",
    count: 1,
    referenceId: "blk_ref00001",
    channelRef: "/.dm/gus#1813",
    messageSeq: 12,
    ...overrides,
  };
}

function parseSentFrames(ws: MockWebSocket): Array<Record<string, unknown>> {
  return ws.send.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
}

describe("owner-security-blocks WS-DO ring, anti-spoofing, snapshot & clear", () => {
  beforeEach(() => resetHarness());
  afterEach(() => cleanupHarness());

  it("rejects machineId spoofing and malformed frames at Machine DO before forwarding to User DO", async () => {
    const { durable, env, storage } = createDO();
    await storage.put(IDENTITY_KEY, {
      userId: "usr_owner",
      machineId: "cm_real",
      credentialHash: "h_1",
    });
    const machineWs = createMachineSocket({
      machineId: "cm_real",
      userId: "usr_owner",
      authenticated: true,
    });

    // 1. Spoofed machineId -> rejected, zero forward
    await durable.webSocketMessage(
      machineWs as unknown as WebSocket,
      JSON.stringify({ type: "owner:security_block", item: makeBlockItem({ machineId: "cm_victim" }) }),
    );
    expect(mockStubFetch).not.toHaveBeenCalled();

    // 2. Malformed / extra field -> rejected, zero forward
    await durable.webSocketMessage(
      machineWs as unknown as WebSocket,
      JSON.stringify({
        type: "owner:security_block",
        item: { ...makeBlockItem({ machineId: "cm_real" }), rawError: "OWNER_SIG_INVALID" },
      }),
    );
    expect(mockStubFetch).not.toHaveBeenCalled();

    // 3. Valid authenticated machine frame -> forwarded to owner's User DO with auth header
    const validItem = makeBlockItem({ machineId: "cm_real" });
    await durable.webSocketMessage(
      machineWs as unknown as WebSocket,
      JSON.stringify({ type: "owner:security_block", item: validItem }),
    );
    expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:usr_owner");
    expect(mockStubFetch).toHaveBeenCalledTimes(1);
    const forwardedReq = mockStubFetch.mock.calls[0]![0] as Request;
    expect(forwardedReq.url).toBe("http://internal/internal/owner-security/blocks/ingest");
    expect(forwardedReq.headers.get("x-alook-owner-user-id")).toBe("usr_owner");
    expect(forwardedReq.headers.get(AUTHENTICATED_MACHINE_ID_HEADER)).toBe("cm_real");
    expect(await forwardedReq.json()).toEqual({ item: validItem });
  });

  it("persists bounded ring in User DO, broadcasts owner-only, snapshots on reconnect (zero cost when empty), and clears", async () => {
    const { durable, getWebSockets, storage } = createDO();

    const ownerBrowser = createUserSocket({
      userId: "usr_owner",
      sessionId: "sess_browser_1",
      clientKind: "desktop",
      communityContract: BUSINESS_SCHEMA_VERSION,
    });
    const ownerOtherTab = createUserSocket({
      userId: "usr_owner",
      sessionId: "sess_browser_2",
      clientKind: "web",
      communityContract: BUSINESS_SCHEMA_VERSION,
    });
    const ownerSdk = createUserSocket({
      userId: "usr_owner",
      sessionId: `${SDK_WS_SESSION_PREFIX}tok_1`,
      communityContract: BUSINESS_SCHEMA_VERSION,
    });
    const strangerBrowser = createUserSocket({
      userId: "usr_stranger",
      sessionId: "sess_stranger",
      clientKind: "web",
      communityContract: BUSINESS_SCHEMA_VERSION,
    });
    getWebSockets.mockReturnValue([ownerBrowser, ownerOtherTab, ownerSdk, strangerBrowser]);

    // 1. Empty ring -> snapshot sends NOTHING (zero cost!)
    await sendOwnerSecurityBlocksSnapshot(
      (durable as unknown as { domainContext(): Parameters<typeof sendOwnerSecurityBlocksSnapshot>[0] }).domainContext(),
      ownerBrowser as unknown as WebSocket,
      "usr_owner",
    );
    expect(ownerBrowser.send).not.toHaveBeenCalled();

    // 2. Direct User DO ingest rejects spoofed machineId header mismatch -> 403
    const spoofRes = await durable.fetch(
      new Request("http://internal/internal/owner-security/blocks/ingest", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-alook-owner-user-id": "usr_owner",
          [AUTHENTICATED_MACHINE_ID_HEADER]: "cm_other",
        },
        body: JSON.stringify({ item: makeBlockItem({ machineId: "cm_1" }) }),
      }),
    );
    expect(spoofRes.status).toBe(403);

    // 3. Valid ingest persists to ctx.storage and broadcasts ONLY to owner browser sockets
    const item1 = makeBlockItem({ eventId: "blk_evt_1", machineId: "cm_1" });
    const ingest1 = await durable.fetch(
      new Request("http://internal/internal/owner-security/blocks/ingest", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-alook-owner-user-id": "usr_owner",
          [AUTHENTICATED_MACHINE_ID_HEADER]: "cm_1",
        },
        body: JSON.stringify({ item: item1 }),
      }),
    );
    expect(ingest1.status).toBe(200);
    expect(await ingest1.json()).toEqual({ ok: true, stored: true, sent: 2 });

    expect(parseSentFrames(ownerBrowser)).toEqual([
      { type: WS_EVENTS.OWNER_SECURITY_BLOCK, item: item1, schemaVersion: BUSINESS_SCHEMA_VERSION },
    ]);
    expect(parseSentFrames(ownerOtherTab)).toEqual([
      { type: WS_EVENTS.OWNER_SECURITY_BLOCK, item: item1, schemaVersion: BUSINESS_SCHEMA_VERSION },
    ]);
    expect(ownerSdk.send).not.toHaveBeenCalled();
    expect(strangerBrowser.send).not.toHaveBeenCalled();

    // 4. Same-eventId coalesced update from daemon (count 1 -> 3) updates idempotently (count = 3, NOT 4!)
    const item1Updated = { ...item1, count: 3, occurredAt: item1.occurredAt + 2_000 };
    const ingest2 = await durable.fetch(
      new Request("http://internal/internal/owner-security/blocks/ingest", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-alook-owner-user-id": "usr_owner",
          [AUTHENTICATED_MACHINE_ID_HEADER]: "cm_1",
        },
        body: JSON.stringify({ item: item1Updated }),
      }),
    );
    expect(ingest2.status).toBe(200);
    const storedAfter2 = (await storage.get(OWNER_SECURITY_BLOCKS_STORAGE_KEY)) as
      | { items: OwnerSecurityBlockEvent[]; clearedBefore: number }
      | undefined;
    expect(storedAfter2?.items).toHaveLength(1);
    expect(storedAfter2?.items[0]?.count).toBe(3);

    // 5. Reconnecting owner browser receives snapshot with persisted items; SDK receives nothing
    const reconnectedBrowser = createUserSocket({
      userId: "usr_owner",
      sessionId: "sess_reconnect",
      clientKind: "web",
      communityContract: BUSINESS_SCHEMA_VERSION,
    });
    const ctx = (
      durable as unknown as { domainContext(): Parameters<typeof sendOwnerSecurityBlocksSnapshot>[0] }
    ).domainContext();
    await sendOwnerSecurityBlocksSnapshot(ctx, reconnectedBrowser as unknown as WebSocket, "usr_owner");
    expect(parseSentFrames(reconnectedBrowser)).toEqual([
      {
        type: WS_EVENTS.OWNER_SECURITY_BLOCKS_SNAPSHOT,
        items: [item1Updated],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      },
    ]);
    await sendOwnerSecurityBlocksSnapshot(ctx, ownerSdk as unknown as WebSocket, "usr_owner");
    expect(ownerSdk.send).not.toHaveBeenCalled();

    // 6. Clear via routes/owner-security -> clears ring, updates clearedBefore, broadcasts cleared to owner browsers only
    ownerBrowser.send.mockClear();
    ownerOtherTab.send.mockClear();
    const routeEnv = {
      WS_DO: {
        idFromName: vi.fn((name: string) => name as unknown as DurableObjectId),
        get: vi.fn(() => ({ fetch: (req: Request) => durable.fetch(req) })),
      },
    } as unknown as Env;
    const clearRes = await handleOwnerSecurity({
      request: new Request("http://ws/user/usr_owner/owner-security/blocks/clear", { method: "POST" }),
      env: routeEnv,
      url: new URL("http://ws/user/usr_owner/owner-security/blocks/clear"),
      traceId: "t_1",
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    });
    expect(clearRes).not.toBeNull();
    expect(clearRes!.status).toBe(200);
    const { clearedBefore } = (await clearRes!.json()) as { clearedBefore: number };
    expect(clearedBefore).toBeGreaterThan(0);

    expect(parseSentFrames(ownerBrowser)).toEqual([
      {
        type: WS_EVENTS.OWNER_SECURITY_BLOCKS_CLEARED,
        clearedBefore,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      },
    ]);
    expect(parseSentFrames(ownerOtherTab)).toEqual([
      {
        type: WS_EVENTS.OWNER_SECURITY_BLOCKS_CLEARED,
        clearedBefore,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      },
    ]);
    expect(ownerSdk.send).not.toHaveBeenCalled();
    expect(strangerBrowser.send).not.toHaveBeenCalled();

    // 7. Reconnecting browser after clear gets snapshot carrying clearedBefore watermark
    const postClearSock = createUserSocket({
      userId: "usr_owner",
      sessionId: "sess_post_clear",
      clientKind: "desktop",
      communityContract: BUSINESS_SCHEMA_VERSION,
    });
    await sendOwnerSecurityBlocksSnapshot(ctx, postClearSock as unknown as WebSocket, "usr_owner");
    expect(parseSentFrames(postClearSock)).toEqual([
      {
        type: WS_EVENTS.OWNER_SECURITY_BLOCKS_SNAPSHOT,
        items: [],
        clearedBefore,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      },
    ]);

    // 8. Stale block occurredAt <= clearedBefore is ignored
    const staleRes = await durable.fetch(
      new Request("http://internal/internal/owner-security/blocks/ingest", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-alook-owner-user-id": "usr_owner",
          [AUTHENTICATED_MACHINE_ID_HEADER]: "cm_1",
        },
        body: JSON.stringify({ item: makeBlockItem({ eventId: "blk_old", occurredAt: clearedBefore - 1 }) }),
      }),
    );
    expect(await staleRes.json()).toEqual({ ok: true, stored: false, sent: 0 });
  });

  it("enforces 50-item FIFO cap and prunes expired 7-day items on snapshot", async () => {
    const { durable, storage } = createDO();
    const now = Date.now();
    const seeded: OwnerSecurityBlockEvent[] = [
      makeBlockItem({ eventId: "blk_expired", occurredAt: now - OWNER_SECURITY_BLOCK_TTL_MS - 5_000 }),
      ...Array.from({ length: 50 }, (_, idx) =>
        makeBlockItem({
          eventId: `blk_live_${idx + 1}`,
          occurredAt: now - (50 - idx) * 1_000,
          targetLabel: `Bot ${idx + 1}`,
        })),
    ];
    await storage.put(OWNER_SECURITY_BLOCKS_STORAGE_KEY, {
      items: seeded.slice(0, OWNER_SECURITY_BLOCK_RING_MAX_ITEMS),
      clearedBefore: 0,
    });

    const sock = createUserSocket({
      userId: "usr_owner",
      sessionId: "sess_ttl",
      clientKind: "web",
      communityContract: BUSINESS_SCHEMA_VERSION,
    });
    const ctx = (
      durable as unknown as { domainContext(): Parameters<typeof sendOwnerSecurityBlocksSnapshot>[0] }
    ).domainContext();
    await sendOwnerSecurityBlocksSnapshot(ctx, sock as unknown as WebSocket, "usr_owner");
    const [frame] = parseSentFrames(sock);
    expect(frame?.type).toBe(WS_EVENTS.OWNER_SECURITY_BLOCKS_SNAPSHOT);
    const snapItems = frame?.items as OwnerSecurityBlockEvent[];
    expect(snapItems).toHaveLength(49);
    expect(snapItems.some((i) => i.eventId === "blk_expired")).toBe(false);
  });
});

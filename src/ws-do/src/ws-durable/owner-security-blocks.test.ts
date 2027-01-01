import {
  BUSINESS_SCHEMA_VERSION,
  OWNER_SECURITY_BLOCK_RING_MAX_ITEMS,
  OWNER_SECURITY_BLOCK_TTL_MS,
  SDK_WS_SESSION_PREFIX,
  WS_EVENTS,
  type OwnerSecurityBlockCategory,
  type OwnerSecurityBlockEvent,
  type OwnerSecurityBlockHint,
} from "@alook/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockWebSocket } from "../__mocks__/cf";
import { handleOwnerSecurity } from "../routes/owner-security";
import { IDENTITY_KEY } from "./internal";
import { sendOwnerSecurityBlocksSnapshot } from "./owner-security-blocks";
import {
  cleanupHarness,
  createDO,
  createMachineSocket,
  createUserSocket,
  mockStubFetch,
  resetHarness,
} from "./test-harness";

const STORAGE_KEY = "owner_security_blocks_v1";
const AUTH_MACHINE_HEADER = "x-alook-authenticated-machine-id";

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

describe("owner-security-blocks WS-DO ring, anti-spoofing, snapshot, expiry & real index router", () => {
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

    await durable.webSocketMessage(
      machineWs as unknown as WebSocket,
      JSON.stringify({ type: "owner:security_block", item: makeBlockItem({ machineId: "cm_victim" }) }),
    );
    expect(mockStubFetch).not.toHaveBeenCalled();

    await durable.webSocketMessage(
      machineWs as unknown as WebSocket,
      JSON.stringify({
        type: "owner:security_block",
        item: { ...makeBlockItem({ machineId: "cm_real" }), rawError: "OWNER_SIG_INVALID" },
      }),
    );
    expect(mockStubFetch).not.toHaveBeenCalled();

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
    expect(forwardedReq.headers.get(AUTH_MACHINE_HEADER)).toBe("cm_real");
    expect(await forwardedReq.json()).toEqual({ item: validItem });
  });

  it("P0-1: routes POST /user/:id/owner-security/blocks/clear through real src/ws-do/src/index.ts default fetch", async () => {
    const { default: workerEntry } = await import("../index");
    const { durable, getWebSockets } = createDO();
    const ownerBrowser = createUserSocket({
      userId: "usr_owner",
      sessionId: "sess_browser",
      clientKind: "desktop",
      communityContract: BUSINESS_SCHEMA_VERSION,
    });
    getWebSockets.mockReturnValue([ownerBrowser]);

    const workerEnv = {
      ALOOK_INTERNAL_TOKEN: "secret_tok",
      WS_DO: {
        idFromName: vi.fn((name: string) => name as unknown as DurableObjectId),
        get: vi.fn(() => ({ fetch: (req: Request) => durable.fetch(req) })),
      },
    } as unknown as Env;

    // Without Content-Type: application/json -> 415 from guardInternalWorkerHttpRequest!
    const missingCt = await workerEntry.fetch(
      new Request("https://ws.internal/user/usr_owner/owner-security/blocks/clear", {
        method: "POST",
        headers: { Authorization: "Bearer secret_tok" },
      }),
      workerEnv,
    );
    expect(missingCt.status).toBe(415);

    // With Content-Type: application/json + "{}" -> 200 and broadcasts cleared to owner browser!
    const okRes = await workerEntry.fetch(
      new Request("https://ws.internal/user/usr_owner/owner-security/blocks/clear", {
        method: "POST",
        headers: {
          Authorization: "Bearer secret_tok",
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      workerEnv,
    );
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as { clearedBefore: number; sent: number };
    expect(body.clearedBefore).toBeGreaterThan(0);
    expect(body.sent).toBe(1);
    expect(parseSentFrames(ownerBrowser)).toEqual([
      {
        type: WS_EVENTS.OWNER_SECURITY_BLOCKS_CLEARED,
        clearedBefore: body.clearedBefore,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      },
    ]);
  });

  it("P0-2: clamps future occurredAt to now and prevents compromised Machine A from evicting/blackholing healthy Machine B", async () => {
    const { durable, storage } = createDO();
    const now = Date.now();
    const ingest = (machineId: string, item: OwnerSecurityBlockEvent) =>
      durable.fetch(
        new Request("http://internal/internal/owner-security/blocks/ingest", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-alook-owner-user-id": "usr_owner",
            [AUTH_MACHINE_HEADER]: machineId,
          },
          body: JSON.stringify({ item }),
        }),
      );

    // Healthy Machine B reports a real alert
    const healthyB = makeBlockItem({
      eventId: "blk_healthy_b",
      machineId: "cm_healthy_b",
      machineLabel: "Mac Studio",
      occurredAt: now - 10_000,
    });
    expect((await ingest("cm_healthy_b", healthyB)).status).toBe(200);

    // Compromised Machine A floods all 6 categories × 3 hints with +60s/+10y future timestamps and distinct seqs
    const categories: OwnerSecurityBlockCategory[] = [
      "message", "bot_settings", "schedule", "trigger", "remote_machine", "security_sync",
    ];
    const hints: OwnerSecurityBlockHint[] = ["unexpected", "device_reapproval", "clock_or_sync"];
    let seq = 1;
    for (const category of categories) {
      for (const hint of hints) {
        for (let k = 0; k < 4; k += 1) {
          seq += 1;
          await ingest(
            "cm_evil_a",
            makeBlockItem({
              eventId: `blk_evil_${seq}`,
              machineId: "cm_evil_a",
              machineLabel: "Compromised Box",
              category,
              hint,
              occurredAt: now + 60_000 + seq * 100_000,
              messageSeq: seq,
              targetLabel: `Spam ${seq}`,
            }),
          );
        }
      }
    }

    const afterNow = Date.now();
    const stored = (await storage.get(STORAGE_KEY)) as { items: OwnerSecurityBlockEvent[]; clearedBefore: number };
    // Machine A occupies at most 6 × 3 = 18 slots; Machine B is 100% preserved!
    expect(stored.items.filter((i) => i.machineId === "cm_evil_a")).toHaveLength(18);
    expect(stored.items.some((i) => i.eventId === "blk_healthy_b")).toBe(true);
    for (const item of stored.items) {
      expect(item.occurredAt).toBeLessThanOrEqual(afterNow);
    }

    // R2 P0-1: 54-frame backdated burst (>5m in the past) is clamped to [now - 60s, now] and coalesces in-place!
    for (let i = 1; i <= 54; i += 1) {
      await ingest(
        "cm_evil_backdate",
        makeBlockItem({
          eventId: `blk_bd_${i}`,
          machineId: "cm_evil_backdate",
          category: "message",
          hint: "unexpected",
          occurredAt: now - i * 6 * 60_000,
        }),
      );
    }
    const storedAfterBd = (await storage.get(STORAGE_KEY)) as {
      items: OwnerSecurityBlockEvent[];
      clearedBefore: number;
    };
    const bdItems = storedAfterBd.items.filter((i) => i.machineId === "cm_evil_backdate");
    expect(bdItems).toHaveLength(1);
    expect(bdItems[0]?.count).toBe(54);
    expect(bdItems[0]!.occurredAt).toBeGreaterThanOrEqual(now - 60_000);
    expect(storedAfterBd.items.some((i) => i.eventId === "blk_healthy_b")).toBe(true);

    // R2 P0-1: Cross-machine eventId collision cannot overwrite Machine B's entry
    await ingest(
      "cm_evil_a",
      makeBlockItem({
        eventId: "blk_healthy_b",
        machineId: "cm_evil_a",
        category: "message",
        hint: "device_reapproval",
        count: 999,
        occurredAt: Date.now(),
      }),
    );
    const storedAfterCollision = (await storage.get(STORAGE_KEY)) as {
      items: OwnerSecurityBlockEvent[];
      clearedBefore: number;
    };
    expect(storedAfterCollision.items.find((i) => i.machineId === "cm_healthy_b")?.count).toBe(1);
  });

  it("persists bounded ring in User DO, broadcasts owner-only, snapshots on reconnect, clears, and expires clearedBefore after 7d", async () => {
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

    const ctx = (
      durable as unknown as { domainContext(): Parameters<typeof sendOwnerSecurityBlocksSnapshot>[0] }
    ).domainContext();

    // 1. Empty ring -> snapshot sends NOTHING (zero cost!)
    await sendOwnerSecurityBlocksSnapshot(ctx, ownerBrowser as unknown as WebSocket, "usr_owner");
    expect(ownerBrowser.send).not.toHaveBeenCalled();

    // 2. Spoofed machineId header mismatch -> 403
    const spoofRes = await durable.fetch(
      new Request("http://internal/internal/owner-security/blocks/ingest", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-alook-owner-user-id": "usr_owner",
          [AUTH_MACHINE_HEADER]: "cm_other",
        },
        body: JSON.stringify({ item: makeBlockItem({ machineId: "cm_1" }) }),
      }),
    );
    expect(spoofRes.status).toBe(403);

    // 3. Valid ingest persists and broadcasts ONLY to owner browser sockets
    const item1 = makeBlockItem({ eventId: "blk_evt_1", machineId: "cm_1", occurredAt: Date.now() - 5_000 });
    const ingest1 = await durable.fetch(
      new Request("http://internal/internal/owner-security/blocks/ingest", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-alook-owner-user-id": "usr_owner",
          [AUTH_MACHINE_HEADER]: "cm_1",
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

    // 4. Same-eventId update from daemon updates idempotently (count = 3, NOT 4!)
    const item1Updated = { ...item1, count: 3, occurredAt: item1.occurredAt + 2_000 };
    await durable.fetch(
      new Request("http://internal/internal/owner-security/blocks/ingest", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-alook-owner-user-id": "usr_owner",
          [AUTH_MACHINE_HEADER]: "cm_1",
        },
        body: JSON.stringify({ item: item1Updated }),
      }),
    );
    const storedAfter2 = (await storage.get(STORAGE_KEY)) as
      | { items: OwnerSecurityBlockEvent[]; clearedBefore: number }
      | undefined;
    expect(storedAfter2?.items).toHaveLength(1);
    expect(storedAfter2?.items[0]?.count).toBe(3);

    // 5. Reconnecting owner browser receives snapshot; SDK receives nothing
    const reconnectedBrowser = createUserSocket({
      userId: "usr_owner",
      sessionId: "sess_reconnect",
      clientKind: "web",
      communityContract: BUSINESS_SCHEMA_VERSION,
    });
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

    // 6. Clear via routes/owner-security -> broadcasts cleared to owner browsers only
    ownerBrowser.send.mockClear();
    ownerOtherTab.send.mockClear();
    const routeEnv = {
      WS_DO: {
        idFromName: vi.fn((name: string) => name as unknown as DurableObjectId),
        get: vi.fn(() => ({ fetch: (req: Request) => durable.fetch(req) })),
      },
    } as unknown as Env;
    const clearRes = await handleOwnerSecurity({
      request: new Request("http://ws/user/usr_owner/owner-security/blocks/clear", { method: "POST", body: "{}" }),
      env: routeEnv,
      url: new URL("http://ws/user/usr_owner/owner-security/blocks/clear"),
      traceId: "t_1",
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    });
    expect(clearRes!.status).toBe(200);
    const { clearedBefore } = (await clearRes!.json()) as { clearedBefore: number };
    expect(clearedBefore).toBeGreaterThan(0);

    // 7. Reconnecting browser within 7d gets clearedBefore watermark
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

    // 8. P1-4: Once clearedBefore is > 7 days old and items is empty, storage key is deleted and reconnect emits ZERO frames
    await storage.put(STORAGE_KEY, {
      items: [],
      clearedBefore: Date.now() - OWNER_SECURITY_BLOCK_TTL_MS - 5_000,
    });
    const expiredClearSock = createUserSocket({
      userId: "usr_owner",
      sessionId: "sess_expired_clear",
      clientKind: "web",
      communityContract: BUSINESS_SCHEMA_VERSION,
    });
    await sendOwnerSecurityBlocksSnapshot(ctx, expiredClearSock as unknown as WebSocket, "usr_owner");
    expect(expiredClearSock.send).not.toHaveBeenCalled();
    expect(await storage.get(STORAGE_KEY)).toBeUndefined();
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
    await storage.put(STORAGE_KEY, {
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

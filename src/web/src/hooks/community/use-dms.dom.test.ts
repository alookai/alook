import { dmListRowFixture } from "@/test/community-resource-fixtures"
import React from "react"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { QueryClient, QueryClientProvider as BareQueryClientProvider } from "@tanstack/react-query"
import { CommunityTestProvider as QueryClientProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { dmsProjectedQueryFn } from "./use-dms"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityWsStore } from "@/stores/community/ws"
import type { CommunityDmsRead } from "@alook/shared"
import type { DM } from "@/lib/community/models/people"
import { inboxDmRowTarget } from "./inbox-read-reservation"
import {
  createCommunityDbRegistry,
  registerCommunityDbRegistry,
  getCommunityDbRegistry,
} from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import {
  captureCommunityLiveSnapshotToken,
  ingestDms,
  publishCommunityGroupDmCreated,
  publishCommunityResourceBundle,
} from "@/lib/community-db/sync"
import {
  beginCommunityProfileSeed,
  communityUserProfilePatch,
  writeCommunityProfilePatches,
} from "@/lib/community/social/profile-seed"
import { channelResourceFixture, profileResourceFixture } from "@/test/community-resource-fixtures"

function seedDms(client: QueryClient, data: CommunityDmsRead) {
  ingestDms(getCommunityDbRegistry(client)!, data)
  client.setQueryData(communityKeys.dms(), { ids: data.conversations.map((dm) => dm.id) })
}

const apiFetchMock = vi.fn()
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function dmFacts(fields: { id: string; userId: string; [field: string]: unknown }) {
  const full = dmListRowFixture(fields as DM, "viewer")
  return { ...full, profile: { ...full.profile, avatar: typeof fields.avatar === "string" ? fields.avatar : null } }
}
function dm(id: string) {
  return dmFacts({ id, userId: id + "-peer", name: id, discriminator: "0001", avatar: id, status: "offline", preview: "" })
}

beforeEach(() => {
  apiFetchMock.mockReset()


})

describe("useDms / dmsQueryFn", () => {
  it("returns the DM conversations from GET /api/community/users/me/dms", async () => {
    const conversations = ([
      { id: "dm_1", userId: "u_1", name: "Alice", discriminator: "0000", avatar: "A", status: "offline", preview: "" },
    ]).map(dmFacts)
    apiFetchMock.mockResolvedValueOnce({ conversations })
    const { client: qc, registry } = await createCommunityQueryOwner()
    const data = await qc.query({ queryKey: communityKeys.dms(), queryFn: dmsProjectedQueryFn(qc) })
    expect(apiFetchMock).toHaveBeenCalledWith("/api/community/users/me/dms", expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer" }))
    expect(data).toEqual({ ids: ["dm_1"] })
    expect(registry.collections.channels.get("dm_1")?.type).toBe("dm")
    expect(registry.collections.profiles.get("u_1")?.name).toBe("Alice")
  })

  it("populates queryClient at communityKeys.dms()", async () => {
    apiFetchMock.mockResolvedValueOnce({ conversations: [] })
    const { client: qc } = await createCommunityQueryOwner()
    const key = communityKeys.dms()
    await qc.query({ queryKey: key, queryFn: dmsProjectedQueryFn(qc) })
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/users/me/dms",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(qc.getQueryData(key)).toEqual({ ids: [] })
  })

  it.each(["cancel", "account", "access"] as const)(
    "rejects a %s-superseded DM list before destructive publication",
    async (race) => {
      const { client: queryClient } = await createCommunityQueryOwner()
      const registry = createCommunityDbRegistry(queryClient, "viewer")
      await registry.preload()
      const unregister = registerCommunityDbRegistry(registry)
      const disposeRegistry = registry.cleanup
      ingestDms(registry, { conversations: [dm("dm-current")] })
      const request = deferred<{ conversations: DM[] }>()
      apiFetchMock.mockReturnValueOnce(request.promise)
      const { dmsProjectedQueryFn } = await import("./use-dms")
      const controller = new AbortController()

      const pending = dmsProjectedQueryFn(queryClient)({
        client: queryClient, signal: controller.signal,
      } as never)
      await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/community/users/me/dms",
        expect.objectContaining({ signal: controller.signal }),
      ))
      if (race === "cancel") controller.abort()
      else if (race === "account") registry.runtime.ws.actions.activateProfileAccount("other")
      else registry.runtime.ws.setState((state) => ({ ...state,  accessEpoch: state.accessEpoch + 1 }))
      request.resolve({ conversations: [] })

      await expect(pending).rejects.toMatchObject({ name: "AbortError" })
      expect(registry.collections.channels.get("dm-current")).toBeDefined()
      unregister()
      await disposeRegistry()
    },
  )

  it("lets a current DM-list generation replace canonical rows", async () => {
    const { client: queryClient } = await createCommunityQueryOwner()
    const registry = createCommunityDbRegistry(queryClient, "viewer")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    const disposeRegistry = registry.cleanup
    ingestDms(registry, { conversations: [dm("dm-current")] })
    apiFetchMock.mockResolvedValueOnce({ conversations: [] })
    const { dmsProjectedQueryFn } = await import("./use-dms")

    await queryClient.query({ queryKey: communityKeys.dms(), queryFn: dmsProjectedQueryFn(queryClient) })

    expect(registry.collections.channels.get("dm-current")).toBeUndefined()
    unregister()
    await disposeRegistry()
  })

  it("reuses a projected DM across layout mounts without refetching the canonical list", async () => {
    const conversations = ([{
      id: "dm_projected",
      userId: "u_1",
      name: "Alice",
      discriminator: "0001",
      avatar: "a",
      status: "offline",
      preview: "projected from inbox",
    }]).map(dmFacts)
    apiFetchMock.mockResolvedValue({ conversations })
    const { useDms } = await import("./use-dms")
    const { client: qc } = await createCommunityQueryOwner()
    seedDms(qc, { conversations })

    function Probe() {
      useDms()
      return null
    }

    const renderer = render(React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(Probe),
    ))

    expect(apiFetchMock).not.toHaveBeenCalled()
    await act(async () => renderer.unmount())
  })

  it("ignores legacy transport conversations without a canonical provider", async () => {
    const conversations = ([dm("dm-providerless")]).map(dmFacts)
    const { useDms } = await import("./use-dms")
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    qc.setQueryData(communityKeys.dms(), { conversations })
    let latest: ReturnType<typeof useDms> | undefined

    function Probe() {
      latest = useDms()
      return null
    }

    const renderer = render(React.createElement(
      BareQueryClientProvider,
      { client: qc },
      React.createElement(Probe),
    ))
    expect(latest?.dms).toEqual([])
    await act(async () => renderer.unmount())
  })

  it("uses canonical conversations while a registry is active", async () => {
    const { useDms } = await import("./use-dms")
    const { client: qc } = await createCommunityQueryOwner()
    const registry = createCommunityDbRegistry(qc, "viewer")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    const disposeRegistry = registry.cleanup
    ingestDms(registry, { conversations: [dm("dm-canonical")] })
    let latest: ReturnType<typeof useDms> | undefined

    function Probe() {
      latest = useDms()
      return null
    }
    const renderer = render(React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(CommunityDbProvider, { registry }, React.createElement(Probe)),
    ))
    expect(latest?.dms.map(({ id }) => id)).toEqual(["dm-canonical"])
    await act(async () => renderer.unmount())
    unregister()
    await disposeRegistry()
  })

  it("uses transient presence without rewriting the raw canonical DM identity", async () => {
    const { useDms } = await import("./use-dms")
    const { client: qc } = await createCommunityQueryOwner()
    const raw = {
      conversations: [{
        id: "dm_1",
        userId: "u_1",
        name: "Raw Alice",
        discriminator: "0001",
        avatar: "raw",
        avatarVersion: 1,
        status: "offline",
        preview: "hello",
      }],
    }
    seedDms(qc, { conversations: raw.conversations.map(dmFacts) })
    createCommunityDbRegistry(qc, "viewer").runtime.ws.actions.setPresence("u_1", "online")
    let projected!: ReturnType<typeof useDms>
    function Probe() {
      projected = useDms()
      return null
    }
    const renderer = render(React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(Probe),
    ))

    expect(projected.dms[0]).toMatchObject({
      name: "Raw Alice",
      discriminator: "0001",
      avatar: "raw",
      avatarVersion: 1,
      status: "online",
      preview: "hello",
    })
    expect(qc.getQueryData(communityKeys.dms())).toEqual({ ids: raw.conversations.map((dm) => dm.id) })
    await act(async () => renderer.unmount())
  })

  it("renders persisted DM identity without a live profile seed", async () => {
    const { useDms } = await import("./use-dms")
    const { client: qc } = await createCommunityQueryOwner()
    seedDms(qc, {
      conversations: [{
        id: "dm_cached",
        userId: "u_cached",
        name: "Cached Alice",
        discriminator: "0042",
        avatar: "cached-avatar",
        avatarVersion: 7,
        status: "online",
        preview: "cached preview",
      }].map(dmFacts),
    })
    let projected!: ReturnType<typeof useDms>
    function Probe() {
      projected = useDms()
      return null
    }
    const renderer = render(React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(Probe),
    ))

    expect(projected.dms[0]).toMatchObject({
      name: "Cached Alice",
      discriminator: "0042",
      avatar: "cached-avatar",
      avatarVersion: 7,
      status: "offline",
    })
    expect(apiFetchMock).not.toHaveBeenCalled()
    await act(async () => renderer.unmount())
  })

  it("keeps legacy unread flags subordinate to canonical attention", async () => {
    const conversations = ([
      {
        id: "dm_1", userId: "u_1", name: "Alice", discriminator: "0001",
        avatar: "a", avatarVersion: 1, status: "offline", preview: "one", unread: false,
      },
      {
        id: "dm_2", userId: "u_2", name: "Bob", discriminator: "0002",
        avatar: "b", avatarVersion: 1, status: "offline", preview: "two",
        unread: true, lastUnreadSeq: 3,
      },
      {
        id: "dm_legacy", userId: "u_3", name: "Carol", discriminator: "0003",
        avatar: "c", avatarVersion: 1, status: "offline", preview: "three", unread: true, lastUnreadSeq: 7,
      },
    ]).map(dmFacts)
    apiFetchMock.mockResolvedValue({ conversations })
    const { useDms } = await import("./use-dms")
    const { client: qc } = await createCommunityQueryOwner()
    seedDms(qc, { conversations })
    let latest: ReturnType<typeof useDms> | undefined

    function Harness() {
      latest = useDms()
      return null
    }
    const renderer = render(React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(Harness),
    ))

    expect(latest?.dms[0]?.unread).toBe(false)
    expect(latest?.dms[1]?.unread).toBe(false)
    expect(latest?.dms[2]?.unread).toBe(false)
    expect(qc.getQueryData(communityKeys.dms())).toEqual({ ids: conversations.map((dm) => dm.id) })
    await act(async () => renderer.unmount())
  })

  it("does not let a legacy Inbox reservation mutate canonical DM attention", async () => {
    const conversations = ([
      {
        id: "dm_1", userId: "u_1", name: "Alice", discriminator: "0001",
        avatar: "a", avatarVersion: 1, status: "offline", preview: "one",
        unread: true, lastUnreadSeq: 2,
      },
      {
        id: "dm_2", userId: "u_2", name: "Bob", discriminator: "0002",
        avatar: "b", avatarVersion: 1, status: "offline", preview: "two",
        unread: true, lastUnreadSeq: 3,
      },
    ]).map(dmFacts)
    const inboxDm = {
      channelId: "dm_1",
      otherUserId: "u_1",
      otherUserName: "Alice",
      otherUserDiscriminator: "0001",
      otherUserAvatar: "a",
      otherUserAvatarVersion: 1,
      lastMessageAt: "2026-09-02T00:00:00.000Z",
      lastUnreadSeq: 2,
    }
    const { useDms } = await import("./use-dms")
    const { useInboxAutoCollapse } = await import("./use-inbox-auto-collapse")
    const { client: qc } = await createCommunityQueryOwner()
    seedDms(qc, { conversations })
    let latest: ReturnType<typeof useDms> | undefined
    let collapse: ReturnType<typeof useInboxAutoCollapse> | undefined
    function Harness() {
      latest = useDms()
      collapse = useInboxAutoCollapse({
        queryClient: qc,
        publishedHref: "/c/me",
        navigationPending: false,
        pendingHref: null,
      })
      return null
    }
    const renderer = render(React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(Harness),
    ))

    let epoch = 0
    await act(async () => {
      epoch = collapse!.beginProjection(inboxDmRowTarget(inboxDm), "/c/me/dm_1")
    })
    expect(latest?.dms.map((dm) => dm.unread)).toEqual([false, false])

    await act(async () => {
      collapse!.rollbackProjection(epoch)
    })
    expect(latest?.dms.map((dm) => dm.unread)).toEqual([false, false])
    await act(async () => renderer.unmount())
  })

  it("returns a stable empty projection while the query has no data", async () => {
    apiFetchMock.mockReturnValue(new Promise(() => undefined))
    const { useDms } = await import("./use-dms")
    const { client: qc } = await createCommunityQueryOwner()
    let latest: ReturnType<typeof useDms> | undefined
    function Harness() {
      latest = useDms()
      return null
    }
    const renderer = render(React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(Harness),
    ))
    const first = latest?.dms
    renderer.rerender(React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(Harness),
    ))
    expect(latest?.dms).toBe(first)
    expect(latest?.dms).toEqual([])
    await act(async () => renderer.unmount())
  })

  it("skips presence re-renders when includePresence is false while preserving live updates by default", async () => {
    const conversations = ([{
      id: "dm_presence",
      userId: "u_peer_presence",
      name: "Bob",
      discriminator: "0002",
      avatar: "b",
      status: "offline",
      preview: "hi",
    }]).map(dmFacts)
    const { useDms } = await import("./use-dms")
    const { client: qc, registry } = await createCommunityQueryOwner()
    seedDms(qc, { conversations })

    let staticRenders = 0
    let liveRenders = 0
    let liveStatus: string | undefined
    function StaticProbe() {
      staticRenders += 1
      useDms(false, true, { includePresence: false })
      return null
    }
    function LiveProbe() {
      liveRenders += 1
      liveStatus = useDms(false, true).dms[0]?.status
      return null
    }

    const renderer = render(React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(React.Fragment, null, React.createElement(StaticProbe), React.createElement(LiveProbe)),
    ))
    const staticBefore = staticRenders
    const liveBefore = liveRenders
    expect(liveStatus).toBe("offline")

    await act(async () => {
      registry.runtime.ws.actions.setPresence("u_peer_presence", "online")
      await Promise.resolve()
    })
    expect(staticRenders).toBe(staticBefore)
    expect(liveRenders).toBeGreaterThan(liveBefore)
    expect(liveStatus).toBe("online")
    await act(async () => renderer.unmount())
  })
})


describe("complete DM read prepublication refusal", () => {
  it.each(["missing-core", "wrong-peer", "wrong-channel", "wrong-viewer", "missing-unread-seq", "foreign-parent", "foreign-category", "foreign-opener"])("keeps every canonical collection unchanged for a later %s row", async defect => {
    const { client, registry } = await createCommunityQueryOwner("viewer");
    const initial = [dm("first"), dm("second")];
    await act(async () => { ingestDms(registry, { conversations: initial }); });
    const snapshot = () => Object.fromEntries(Object.entries(registry.collections).map(([name, collection]) => [name, JSON.parse(JSON.stringify([...collection.base.values()]))]));
    const before = snapshot();
    const beforeRevision = beginCommunityProfileSeed(registry).revision;
    const first = structuredClone(initial[0]!);
    const second = structuredClone(initial[1]!);
    first.profile.name = "Must not publish first";
    second.profile.name = "Must not publish second";
    if (defect === "missing-core") delete (second.profile as Partial<typeof second.profile>).avatarVersion;
    if (defect === "wrong-peer") second.profile.id = first.profile.id;
    if (defect === "wrong-channel") second.channel.id = "foreign-channel";
    if (defect === "wrong-viewer") second.memberships[0]!.userId = "foreign-viewer";
    if (defect === "foreign-parent") second.channel.parentChannelId = "foreign"
    if (defect === "foreign-category") second.channel.categoryId = "foreign"
    if (defect === "foreign-opener") second.channel.parentMessageId = "foreign"
    if (defect === "missing-unread-seq") Object.assign(second, { unread: true, lastUnreadSeq: undefined });
    apiFetchMock.mockResolvedValueOnce({ conversations: [first, second] });

    await expect(client.query({ queryKey: communityKeys.dms(), queryFn: dmsProjectedQueryFn(client) })).rejects.toThrow();

    expect(snapshot()).toEqual(before);
    expect(beginCommunityProfileSeed(registry).revision).toBe(beforeRevision);
    expect(registry.collections.profiles.get(first.profile.id)?.name).not.toBe("Must not publish first");
    expect(registry.collections.profiles.get(initial[1]!.profile.id)?.name).not.toBe("Must not publish second");
  });

  it("strips additive or unknown fields from DM read rows before publishing to strict canonical collections", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer");
    const row = Object.assign(dm("dm-extra"), { name: "Ignored top-level name", futurePinOrder: 1 });
    apiFetchMock.mockResolvedValueOnce({ conversations: [row] });

    const data = await client.query({ queryKey: communityKeys.dms(), queryFn: dmsProjectedQueryFn(client) });
    expect(data).toEqual({ ids: ["dm-extra"] });
    expect(registry.collections.channels.get("dm-extra")).not.toHaveProperty("futurePinOrder");
    expect(registry.collections.profiles.get("dm-extra-peer")?.name).toBe("dm-extra");
  });

  it("preserves optional hasSidechats: true from GET /users/me/dms onto projected DM rows", async () => {
    const { useDms } = await import("./use-dms");
    const { client, registry } = await createCommunityQueryOwner("viewer");
    apiFetchMock.mockResolvedValueOnce({ conversations: [Object.assign(dm("dm-bot-1"), { hasSidechats: true })] });
    let projected!: ReturnType<typeof useDms>;
    function Probe() { projected = useDms(); return null; }
    const view = render(React.createElement(QueryClientProvider, { client },
      React.createElement(CommunityDbProvider, { registry }, React.createElement(Probe))));
    await waitFor(() => expect(projected.dms[0]?.hasSidechats).toBe(true));
    await act(async () => view.unmount());
  });

  it(
    "R4-P1-2: preserves globally visible bot profiles across DM, group DM, and resource bundle writes",
    async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer");
    const visibleBot = profileResourceFixture({
      id: "bot_global",
      name: "VisibleBot",
      discriminator: "4242",
      kind: "bot",
      ownerUserId: "u_bob",
      ownerHandle: "Bob#2222",
      botRuntime: "claude",
      aboutMe: "Helper bot",
    });
    await writeCommunityProfilePatches([communityUserProfilePatch(visibleBot.id, visibleBot)], registry);

    const maskedBot = profileResourceFixture({
      id: "bot_global",
      name: "VisibleBot",
      discriminator: "4242",
      kind: "human",
      ownerUserId: null,
      aboutMe: "",
    });
    const gdmRow = {
      kind: "group_dm" as const,
      id: "gdm_masked",
      channel: channelResourceFixture({ id: "gdm_masked", serverId: null, type: "group_dm", name: "Crew" }),
      name: "Crew",
      creatorId: "viewer",
      memberCount: 2,
      memberPreviews: [maskedBot],
      preview: "hello",
      activityAt: "2026-12-28T00:00:00.000Z",
      pinnedAt: null,
      unread: false,
    };
    const dmRow = {
      ...dmFacts({
        id: "dm_masked",
        userId: "bot_global",
        name: "VisibleBot",
        discriminator: "4242",
        avatar: null,
        status: "online",
        preview: "hi",
      }),
      profile: maskedBot,
    };

    // 1. loadDms + ingestDms (1:1 DM + Group DM previews) must NOT downgrade bot_global to human.
    apiFetchMock.mockResolvedValueOnce({ conversations: [dmRow, gdmRow] });
    await client.query({ queryKey: communityKeys.dms(), queryFn: dmsProjectedQueryFn(client) });
    expect(registry.collections.profiles.get("bot_global")).toMatchObject({
      kind: "bot",
      ownerUserId: "u_bob",
      botRuntime: "claude",
      aboutMe: "Helper bot",
    });

    // 2. publishCommunityGroupDmCreated must NOT downgrade bot_global to human.
    publishCommunityGroupDmCreated(client, {
      ...gdmRow,
      id: "gdm_created",
      channel: channelResourceFixture({ id: "gdm_created", serverId: null, type: "group_dm", name: "NewCrew" }),
      name: "NewCrew",
    });
    expect(registry.collections.profiles.get("bot_global")).toMatchObject({
      kind: "bot",
      ownerUserId: "u_bob",
      aboutMe: "Helper bot",
    });

    // 3. publishCommunityResourceBundle (pins/marks) must NOT downgrade bot_global to human.
    const token = captureCommunityLiveSnapshotToken(client);
    publishCommunityResourceBundle(client, {
      viewerId: "viewer",
      servers: [],
      serverMemberships: [],
      channels: [],
      memberships: [],
      messages: [],
      profiles: [maskedBot],
    }, { token });
    expect(registry.collections.profiles.get("bot_global")).toMatchObject({
      kind: "bot",
      ownerUserId: "u_bob",
      botRuntime: "claude",
      aboutMe: "Helper bot",
    });
  });
});

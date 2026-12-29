import { beforeEach, describe, expect, it, vi } from "vitest"
import { communityKeys } from "@/lib/query-keys"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { PROFILE_STALE_TIME_MS, userProfileQueryFn } from "./use-user-profile"
import { ApiError } from "@/lib/errors"
import { communityUserProfilePatch, writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"

const apiFetchMock = vi.fn()
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => apiFetchMock(...args) }))

const profile = {
  id: "u_1", name: "Alice", discriminator: "0042", image: null, avatarVersion: 2,
  aboutMe: "about", bannerColor: null, mutualServers: 2, kind: "human" as const,
  statusEmoji: null, statusText: null,
}
beforeEach(() => { apiFetchMock.mockReset() })

it.each([404, 500])("handles an authoritative %s without confusing a failed refresh with deletion", async status => {
  const { client, registry, runtime } = await createCommunityQueryOwner()
  apiFetchMock.mockResolvedValueOnce(profile)
  const options = { queryKey: communityKeys.profile(profile.id), queryFn: userProfileQueryFn(profile.id) }
  await client.query(options)
  runtime.ws.actions.setPresence(profile.id, "online")
  apiFetchMock.mockRejectedValueOnce(new ApiError("response", status))
  await expect(client.query(options)).rejects.toThrow()
  if (status === 404) {
    expect(registry.collections.profiles.get(profile.id)).toBeUndefined()
    expect(runtime.ws.get().presenceByUserId.has(profile.id)).toBe(false)
  } else {
    expect(registry.collections.profiles.get(profile.id)).toMatchObject({ name: "Alice" })
    expect(runtime.ws.get().presenceByUserId.get(profile.id)).toBe("online")
  }
})

it.each(["identity", "presence"])("does not let an older 404 retire a newer %s event", async field => {
  const { client, registry, runtime } = await createCommunityQueryOwner()
  apiFetchMock.mockResolvedValueOnce(profile)
  const options = { queryKey: communityKeys.profile(profile.id), queryFn: userProfileQueryFn(profile.id) }
  await client.query(options)
  let reject!: (error: Error) => void
  apiFetchMock.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
  const fetching = client.query(options).catch(error => error)
  await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2))
  if (field === "identity") writeCommunityProfilePatches([communityUserProfilePatch(profile.id, { name: "New event" })], registry, { event: true })
  else runtime.ws.actions.setPresence(profile.id, "online")
  reject(new ApiError("not found", 404))
  await fetching
  expect(registry.collections.profiles.has(profile.id)).toBe(true)
  expect(registry.collections.profiles.get(profile.id)?.name).toBe(field === "identity" ? "New event" : "Alice")
})

describe("useUserProfile / userProfileQueryFn", () => {
  it("fetches the profile envelope into canonical DB and returns the parsed card", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    apiFetchMock.mockResolvedValueOnce(profile)
    const key = communityKeys.profile(profile.id)
    expect(await client.query({ queryKey: key, queryFn: userProfileQueryFn(profile.id) })).toEqual(profile)
    expect(apiFetchMock).toHaveBeenCalledWith("/api/community/users/u_1/profile", expect.objectContaining({ headers: expect.objectContaining({ "x-alook-profile-runtime": "1" }), signal: expect.any(AbortSignal), assertActive: expect.any(Function) }))
    expect(registry.collections.profiles.get(profile.id)).toMatchObject({ id: profile.id, name: "Alice", aboutMe: "about", mutualServers: 2, avatarVersion: 2 })
    expect(client.getQueryData(key)).toEqual(profile)
  })

  it("populates queryClient at communityKeys.profile(userId) and supports prefix invalidation", async () => {
    const { client } = await createCommunityQueryOwner()
    apiFetchMock.mockResolvedValueOnce(profile)
    const key = communityKeys.profile(profile.id)
    await client.query({ queryKey: key, queryFn: userProfileQueryFn(profile.id) })
    await client.invalidateQueries({ queryKey: communityKeys.all })
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  })

  it("a re-fetch for the same userId within the stale window resolves from cache, no second network call", async () => {
    const { client } = await createCommunityQueryOwner()
    apiFetchMock.mockResolvedValueOnce(profile)
    const options = { queryKey: communityKeys.profile(profile.id), queryFn: userProfileQueryFn(profile.id), staleTime: PROFILE_STALE_TIME_MS }
    const first = await client.query(options)
    expect(await client.query(options)).toEqual(first)
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
  })

  it("a re-fetch past the stale window hits the network again and refreshes canonical facts", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    apiFetchMock.mockResolvedValueOnce(profile).mockResolvedValueOnce({ ...profile, aboutMe: "updated", mutualServers: 4 })
    const options = { queryKey: communityKeys.profile(profile.id), queryFn: userProfileQueryFn(profile.id), staleTime: 1 }
    await client.query(options)
    await new Promise((resolve) => setTimeout(resolve, 5))
    await client.query(options)
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(registry.collections.profiles.get(profile.id)).toMatchObject({ aboutMe: "updated", mutualServers: 4 })
  })

  it("native cancellation aborts a held request and prevents late canonical publication", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    let release!: (data: typeof profile) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    const key = communityKeys.profile(profile.id)
    const result = client.query({ queryKey: key, queryFn: userProfileQueryFn(profile.id) }).then(() => null, (error) => error)
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1))
    const signal = apiFetchMock.mock.calls[0]![1].signal as AbortSignal
    await client.cancelQueries({ queryKey: key, exact: true })
    expect(signal.aborted).toBe(true)
    release(profile)
    expect(await result).toBeTruthy()
    await Promise.resolve()
    expect(registry.collections.profiles.get(profile.id)).toBeUndefined()
  })
})

it.each(["missing-core", "wrong-target", "invalid-late-field"])("rejects a warm complete card %s before any canonical write", async defect => {
  const { communityRegistrySnapshot } = await import("@/test/community-registry-snapshot")
  const { client, registry } = await createCommunityQueryOwner()
  const options = { queryKey: communityKeys.profile(profile.id), queryFn: userProfileQueryFn(profile.id) }
  apiFetchMock.mockResolvedValueOnce(profile)
  await client.query(options)
  const before = communityRegistrySnapshot(registry)
  const malformed: Record<string, unknown> = { ...profile, name: "Must not publish" }
  if (defect === "missing-core") delete malformed.avatarVersion
  if (defect === "wrong-target") malformed.id = "foreign-target"
  if (defect === "invalid-late-field") malformed.mutualServers = -1
  apiFetchMock.mockResolvedValueOnce(malformed)
  await expect(client.query(options)).rejects.toThrow()
  expect(communityRegistrySnapshot(registry)).toEqual(before)
})

it(
  "R8 B-P1-1: 4-segment userProfileQueryFn downgrade cleans single-server hidden bot and preserves cross-server bot",
  async () => {
    const { writeCommunityCollectionChanges } = await import("@/lib/community-db/write")
    const { client, registry, runtime } = await createCommunityQueryOwner()
    await writeCommunityCollectionChanges(registry, "serverMemberships", [
      { id: "srv_a:bot_s", serverId: "srv_a", userId: "bot_s", memberId: "ms", role: "member", viewer: false },
      { id: "srv_a:bot_c", serverId: "srv_a", userId: "bot_c", memberId: "mca", role: "member", viewer: false },
      { id: "srv_b:bot_c", serverId: "srv_b", userId: "bot_c", memberId: "mcb", role: "member", viewer: false },
    ])
    await writeCommunityCollectionChanges(registry, "profiles", [
      {
        id: "bot_s", name: "BotS", discriminator: "0001", avatar: null, avatarVersion: 0,
        aboutMe: "secret", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
        kind: "bot", ownerUserId: "u_bob",
      },
      {
        id: "bot_c", name: "BotC", discriminator: "0002", avatar: null, avatarVersion: 0,
        aboutMe: "secret2", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
        kind: "bot", ownerUserId: "u_bob",
      },
    ])
    runtime.ws.actions.setBotActivity("bot_s", "⚡", "Working")
    runtime.ws.actions.setBotActivity("bot_c", "⚡", "Working")
    client.setQueryData(communityKeys.members("srv_a"), {
      pages: [{ members: [{ id: "ms", userId: "bot_s", isBot: true }, { id: "mca", userId: "bot_c", isBot: true }] }],
    })
    client.setQueryData(communityKeys.members("srv_b"), {
      pages: [{ members: [{ id: "mcb", userId: "bot_c", isBot: true }] }],
    })
    const card3S = communityKeys.profile("bot_s")
    client.setQueryData(card3S, {
      id: "bot_s", name: "BotS", discriminator: "0001", image: null, avatarVersion: 0,
      aboutMe: "secret", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
      mutualServers: 1, kind: "bot", ownedByViewer: false,
    })

    apiFetchMock.mockResolvedValueOnce({ ...profile, id: "bot_s", name: "BotS", kind: "human" as const })
    await client.query({
      queryKey: communityKeys.profile("bot_s", "srv_a"),
      queryFn: userProfileQueryFn("bot_s", "srv_a"),
    })
    expect(registry.collections.profiles.get("bot_s")).toMatchObject({ kind: "human", aboutMe: "" })
    expect(runtime.ws.get().botActivityById.get("bot_s")).toBeNull()
    expect(client.getQueryState(card3S)).toBeUndefined()

    apiFetchMock.mockResolvedValueOnce({ ...profile, id: "bot_c", name: "BotC", kind: "human" as const })
    await client.query({
      queryKey: communityKeys.profile("bot_c", "srv_a"),
      queryFn: userProfileQueryFn("bot_c", "srv_a"),
    })
    expect(registry.collections.profiles.get("bot_c")?.kind).toBe("bot")
    expect(runtime.ws.get().botActivityById.get("bot_c")).toEqual({ statusEmoji: "⚡", statusText: "Working" })
  },
)

it(
  "R8 R2 P1-2: dual-server sequential 4-seg profile hide scrubs each server members cache and downgrades on second",
  async () => {
    const { writeCommunityCollectionChanges } = await import("@/lib/community-db/write")
    const { client, registry, runtime } = await createCommunityQueryOwner()
    await writeCommunityCollectionChanges(registry, "serverMemberships", [
      { id: "srv_a:bot_dual", serverId: "srv_a", userId: "bot_dual", memberId: "ma", role: "member", viewer: false },
      { id: "srv_b:bot_dual", serverId: "srv_b", userId: "bot_dual", memberId: "mb", role: "member", viewer: false },
    ])
    await writeCommunityCollectionChanges(registry, "profiles", [
      {
        id: "bot_dual", name: "DualBot", discriminator: "0001", avatar: null, avatarVersion: 0,
        aboutMe: "secret", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
        kind: "bot", ownerUserId: "u_bob",
      },
    ])
    runtime.ws.actions.setBotActivity("bot_dual", "⚡", "Working")
    client.setQueryData(communityKeys.members("srv_a"), {
      pages: [{ members: [{ id: "ma", userId: "bot_dual", isBot: true }] }],
    })
    client.setQueryData(communityKeys.members("srv_b"), {
      pages: [{ members: [{ id: "mb", userId: "bot_dual", isBot: true }] }],
    })
    const card3Key = communityKeys.profile("bot_dual")
    client.setQueryData(card3Key, {
      id: "bot_dual", name: "DualBot", discriminator: "0001", image: null, avatarVersion: 0,
      aboutMe: "secret", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
      mutualServers: 2, kind: "bot", ownedByViewer: false,
    })

    // 1. First hidden server (srv_a) refreshes: scrubs members("srv_a"), stays bot while srv_b is still cached.
    apiFetchMock.mockResolvedValueOnce({ ...profile, id: "bot_dual", name: "DualBot", kind: "human" as const })
    await client.query({
      queryKey: communityKeys.profile("bot_dual", "srv_a"),
      queryFn: userProfileQueryFn("bot_dual", "srv_a"),
    })
    expect(registry.collections.profiles.get("bot_dual")?.kind).toBe("bot")
    expect(
      (client.getQueryData<{ pages: Array<{ members: Array<{ isBot?: boolean }> }> }>(
        communityKeys.members("srv_a"),
      ))?.pages[0]?.members[0]?.isBot,
    ).toBe(false)

    // 2. Second hidden server (srv_b) refreshes: srv_a is already scrubbed, so bot_dual now downgrades cleanly!
    apiFetchMock.mockResolvedValueOnce({ ...profile, id: "bot_dual", name: "DualBot", kind: "human" as const })
    await client.query({
      queryKey: communityKeys.profile("bot_dual", "srv_b"),
      queryFn: userProfileQueryFn("bot_dual", "srv_b"),
    })
    expect(registry.collections.profiles.get("bot_dual")).toMatchObject({
      kind: "human", aboutMe: "", ownerUserId: null, statusEmoji: null, statusText: null,
    })
    expect(runtime.ws.get().botActivityById.get("bot_dual")).toBeNull()
    expect(client.getQueryState(card3Key)).toBeUndefined()
  },
)

it(
  "R9 B-P1-3: unscoped 3-segment userProfileQueryFn downgrade clears botActivityById and scrubs member/4-seg caches",
  async () => {
    const { writeCommunityCollectionChanges } = await import("@/lib/community-db/write")
    const { client, registry, runtime } = await createCommunityQueryOwner()
    await writeCommunityCollectionChanges(registry, "profiles", [
      {
        id: "bot_unscoped", name: "UnscopedBot", discriminator: "0001", avatar: null, avatarVersion: 0,
        aboutMe: "secret", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
        kind: "bot", ownerUserId: "u_bob",
      },
    ])
    runtime.ws.actions.setBotActivity("bot_unscoped", "⚡", "Working")
    const membersKey = communityKeys.members("srv_u")
    const card4Key = communityKeys.profile("bot_unscoped", "srv_u")
    client.setQueryData(membersKey, {
      pages: [{
        members: [{ id: "m_u", userId: "bot_unscoped", isBot: true, statusEmoji: "⚡", statusText: "Working" }],
      }],
    })
    client.setQueryData(card4Key, {
      id: "bot_unscoped", name: "UnscopedBot", discriminator: "0001", image: null, avatarVersion: 0,
      aboutMe: "secret", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
      mutualServers: 1, kind: "bot", ownedByViewer: false,
    })

    const humanCard = {
      ...profile, id: "bot_unscoped", name: "UnscopedBot", aboutMe: "", kind: "human" as const,
      statusEmoji: null, statusText: null,
    }
    apiFetchMock.mockResolvedValueOnce(humanCard)
    const result = await client.query({
      queryKey: communityKeys.profile("bot_unscoped"),
      queryFn: userProfileQueryFn("bot_unscoped"),
    })
    expect(result).toEqual(humanCard)
    expect(registry.collections.profiles.get("bot_unscoped")).toMatchObject({ kind: "human", aboutMe: "" })
    expect(runtime.ws.get().botActivityById.get("bot_unscoped")).toBeNull()
    expect(client.getQueryState(card4Key)).toBeUndefined()
    expect(
      (client.getQueryData<{ pages: Array<{ members: Array<{ isBot?: boolean }> }> }>(membersKey))
        ?.pages[0]?.members[0]?.isBot,
    ).toBe(false)
  },
)

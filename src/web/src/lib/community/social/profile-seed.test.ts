import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Msg } from "@/lib/community/models/message"
import { communityKeys } from "@/lib/query-keys"
import { beginCommunityProfileSeed, communityUserProfilePatch, messageProfilePatches, writeCommunityProfilePatches, retireCommunityProfile } from "./profile-seed"
import {
  createCommunityDbRegistry,
  registerCommunityDbRegistry,
  type CommunityDbRegistry,
} from "@/lib/community-db/collections"

const apiFetch = vi.hoisted(() => vi.fn())

vi.mock("@/lib/api/client", () => ({ apiFetch }))

let registry: CommunityDbRegistry
let unregister: () => void

function chat(overrides: Partial<Msg> = {}): Msg {
  return {
    id: "m1",
    type: "chat",
    content: "hello",
    ...overrides,
  }
}

beforeEach(async () => {
  apiFetch.mockReset()
  registry = createCommunityDbRegistry(new QueryClient(), "viewer")
  await registry.preload()
  unregister = registerCommunityDbRegistry(registry)
})

afterEach(async () => {
  unregister()
  await registry.cleanup()
})

describe("communityUserProfilePatch", () => {
  it("maps only canonical profile fields and never treats row presence or sub as profile data", () => {
    const patch = communityUserProfilePatch("u1", {
      name: "Alice",
      discriminator: "0001",
      avatar: "/alice.png",
      avatarVersion: 4,
      status: "online",
      sub: "placeholder biography",
      statusEmoji: null,
      statusText: "Heads down",
    } as unknown as Parameters<typeof communityUserProfilePatch>[1])

    expect(patch).toEqual({
      id: "u1",
      identityAbout: { name: "Alice", discriminator: "0001" },
      avatar: { avatar: "/alice.png", avatarVersion: 4 },
      status: { statusEmoji: null, statusText: "Heads down" },
    })
    expect(patch).not.toHaveProperty("presence")
    expect(patch.identityAbout).not.toHaveProperty("aboutMe")
  })
})

describe("messageProfilePatches", () => {
  it("extracts typed author, reply, thread, and approval identities", () => {
    const patches = messageProfilePatches([chat({
      authorId: "author",
      authorName: "Author",
      authorAvatar: "/author.png",
      authorAvatarVersion: 7,
      replyTo: {
        id: "prior",
        authorId: "reply",
        authorName: "Reply",
        text: "prior text",
      },
      thread: {
        id: "thread",
        name: "Thread",
        messageCount: 1,
        participants: [{
          id: "participant",
          name: "Participant",
          avatar: "/participant.png",
          avatarVersion: 3,
        }],
      },
      approval: {
        friendshipId: "friendship",
        status: "pending",
        waitingOn: "you",
        otherProfile: {
          id: "other",
          name: "Other",
          discriminator: "0002",
          image: null,
          avatarVersion: 2,
        },
        botProfile: {
          id: "bot",
          name: "Bot",
          discriminator: "0003",
          image: "/bot.png",
          avatarVersion: 5,
        },
        waitingOnProfile: null,
      },
    })])

    expect(patches).toEqual([
      {
        id: "author",
        identityAbout: { name: "Author" },
        avatar: { avatar: "/author.png", avatarVersion: 7 },
      },
      { id: "reply", identityAbout: { name: "Reply" } },
      {
        id: "participant",
        identityAbout: { name: "Participant" },
        avatar: { avatar: "/participant.png", avatarVersion: 3 },
      },
      {
        id: "other",
        identityAbout: { name: "Other", discriminator: "0002" },
        avatar: { avatar: null, avatarVersion: 2 },
      },
      {
        id: "bot",
        identityAbout: { name: "Bot", discriminator: "0003" },
        avatar: { avatar: "/bot.png", avatarVersion: 5 },
      },
    ])
  })
})

describe("profile seeding boundaries", () => {
  it.each([null, "/actual.png"])("upgrades real complete identity with avatar %s and retained enrichment", avatar => {
    writeCommunityProfilePatches([{
      id: "complete", identityAbout: { name: "Complete", discriminator: "12345", aboutMe: "actual bio" },
      avatar: { avatar, avatarVersion: 4 }, status: { statusEmoji: null, statusText: "actual status" },
    }], registry)
    expect(registry.collections.profiles.get("complete")).toMatchObject({
      id: "complete", name: "Complete", discriminator: "12345", avatar, avatarVersion: 4,
      aboutMe: "actual bio", statusEmoji: null, statusText: "actual status",
    })
    writeCommunityProfilePatches([{ id: "partial", identityAbout: { name: "Partial", discriminator: "67890" }, avatar: { avatarVersion: 4 } }], registry)
    expect(registry.collections.profiles.get("partial")).toBeUndefined()
  })

  it("writes profile patches into the canonical collection", () => {
    writeCommunityProfilePatches([{
      id: "u1",
      identityAbout: { name: "Alice", discriminator: "0001" },
      avatar: { avatar: "/alice.png", avatarVersion: 8 },
    }], registry)

    expect(registry.collections.profiles.get("u1")).toMatchObject({
      name: "Alice",
      avatar: "/alice.png",
      avatarVersion: 8,
    })
  })

  it("falls back to live collection rows when the canonical query cache is absent", () => {
    writeCommunityProfilePatches([{
      id: "u-cache-gap",
      identityAbout: { name: "Before", discriminator: "0009" },
      avatar: { avatar: null, avatarVersion: 0 },
    }], registry)
    const queryKey = communityKeys.communityDbCollection(registry.scopeId, "profiles")
    registry.queryClient.removeQueries({ queryKey, exact: true })

    writeCommunityProfilePatches([{
      id: "u-cache-gap",
      status: { statusEmoji: "🌱", statusText: "Growing" },
    }], registry)

    expect(registry.collections.profiles.get("u-cache-gap")).toMatchObject({
      name: "Before",
      discriminator: "0009",
      statusEmoji: "🌱",
    })
  })

  it("rejects malformed empty discriminator patches without overwriting known identity", () => {
    writeCommunityProfilePatches([{ id: "numbered", identityAbout: { name: "Original", discriminator: "123456" }, avatar: { avatar: null, avatarVersion: 0 }, status: { statusEmoji: "🌱", statusText: "Known" } }], registry)
    const patch = communityUserProfilePatch("numbered", { name: "Renamed", discriminator: "", avatar: "avatar", avatarVersion: 1 })
    expect(patch.identityAbout).toEqual({ name: "Renamed", discriminator: "" })
    expect(patch).not.toHaveProperty("status")
    writeCommunityProfilePatches([patch], registry)
    writeCommunityProfilePatches([{ id: "numbered", identityAbout: { name: "Latest", discriminator: "" } }], registry)
    expect(registry.collections.profiles.get("numbered")).toMatchObject({ name: "Original", discriminator: "123456", statusEmoji: "🌱", statusText: "Known" })
  })

  it("rejects a request snapshot captured by a different registry", async () => {
    const other = createCommunityDbRegistry(new QueryClient(), "other")
    await other.preload()
    const snapshot = beginCommunityProfileSeed(other)

    writeCommunityProfilePatches([{
      id: "u-mismatch",
      identityAbout: { name: "Wrong account" },
    }], registry, { snapshot })

    expect(registry.collections.profiles.get("u-mismatch")).toBeUndefined()
    await other.cleanup()
  })

  it("merges partial updates without erasing canonical fields", () => {
    writeCommunityProfilePatches([{
      id: "u3",
      identityAbout: { name: "Alice", discriminator: "0003", aboutMe: "hello" },
      avatar: { avatar: "/alice.png", avatarVersion: 3 },
    }], registry)
    writeCommunityProfilePatches([{
      id: "u3",
      status: { statusEmoji: "🌱", statusText: "Growing" },
    }], registry)
    writeCommunityProfilePatches([{
      id: "u3",
      avatar: { avatar: "/stale.png", avatarVersion: 2 },
      status: { statusEmoji: null, statusText: null },
    }], registry)

    expect(registry.collections.profiles.get("u3")).toMatchObject({
      name: "Alice",
      discriminator: "0003",
      aboutMe: "hello",
      avatar: "/alice.png",
      avatarVersion: 3,
      statusEmoji: null,
      statusText: null,
    })
  })
})


describe("partial identity facts", () => {
  it("keeps exact avatar facts and does not manufacture an unknown identity", () => {
    expect(communityUserProfilePatch("peer", { name: "Peer", avatar: "P", avatarVersion: 4 }))
      .toEqual({ id: "peer", identityAbout: { name: "Peer" }, avatar: { avatar: "P", avatarVersion: 4 } })
    expect(communityUserProfilePatch("peer", {})).toEqual({ id: "peer", identityAbout: {} })
    expect(communityUserProfilePatch("peer", { name: "Peer", avatar: "P", avatarVersion: 4 }).avatar).toEqual({ avatar: "P", avatarVersion: 4 })
    type ThreadParticipant = NonNullable<
      NonNullable<Parameters<typeof messageProfilePatches>[0][number]["thread"]>["participants"]
    >[number]
    const participant = {
      id: "peer",
      avatar: null,
      avatarVersion: 4,
    } as unknown as ThreadParticipant
    expect(messageProfilePatches([
      { thread: { id: "thread", name: null, messageCount: 0, participants: [participant] } },
    ])).toEqual([{ id: "peer", avatar: { avatar: null, avatarVersion: 4 } }])
  })
})

describe("actual card facts through canonical mapper ownership",()=>{
  it.each(["human","other-bot","owned-bot"] as const)("keeps actual %s null/zero/false and single-field card facts",async kind=>{
    const {CommunityUserCardReadSchema}=await import("@alook/shared")
    const {userProfileQueryFn}=await import("@/hooks/community/use-user-profile")
    const profile=CommunityUserCardReadSchema.parse({id:"card-peer",name:"Peer",discriminator:"0042",image:null,avatarVersion:0,aboutMe:"",bannerColor:null,statusEmoji:null,statusText:null,mutualServers:0,
      ...(kind==="human"?{kind:"human"}:{kind:"bot",runtime:kind==="owned-bot"?"codex-app":null,ownerProfile:{id:kind==="owned-bot"?"viewer":"other",handle:"Owner#0043"},ownedByViewer:kind==="owned-bot"})})
    apiFetch.mockResolvedValueOnce(profile)
    expect(await registry.queryClient.query({queryKey:communityKeys.profile(profile.id),queryFn:userProfileQueryFn(profile.id)})).toEqual(profile)
    const canonical=registry.collections.profiles.get(profile.id)!
    const card={ownerHandle:kind==="human"?null:"Owner#0043",mutualServers:0,ownedByViewer:kind==="owned-bot",botRuntime:kind==="owned-bot"?"codex-app":null}
    expect(canonical).toMatchObject(card)
    expect(communityUserProfilePatch(profile.id,canonical).card).toEqual(card)
    for(const fields of [{ownerHandle:canonical.ownerHandle},{mutualServers:canonical.mutualServers},{ownedByViewer:canonical.ownedByViewer},{botRuntime:canonical.botRuntime}]) {
      const patch=communityUserProfilePatch(profile.id,fields)
      expect(patch.card).toEqual(fields)
      writeCommunityProfilePatches([patch],registry)
      expect(registry.collections.profiles.get(profile.id)).toMatchObject(card)
    }
    const ordinary=communityUserProfilePatch(profile.id,{name:"New resource name",discriminator:"0042",avatar:null,avatarVersion:0})
    expect(ordinary).not.toHaveProperty("card")
    writeCommunityProfilePatches([ordinary],registry)
    expect(registry.collections.profiles.get(profile.id)).toMatchObject({...card,name:"New resource name"})
  })
})

it("retires a confirmed deleted user and fences older HTTP, resource seeds and restore input", async () => {
  const fields = { name: "Peer", discriminator: "0042", avatar: null, avatarVersion: 0 }
  writeCommunityProfilePatches([communityUserProfilePatch("deleted", fields)], registry)
  registry.runtime.ws.actions.setPresence("deleted", "online")
  const before = beginCommunityProfileSeed(registry)
  const disk = registry.collections.profiles.get("deleted")!
  retireCommunityProfile("deleted", registry, before)
  expect(registry.collections.profiles.get("deleted")).toBeUndefined()
  expect(registry.runtime.ws.get().presenceByUserId.has("deleted")).toBe(false)
  writeCommunityProfilePatches([communityUserProfilePatch("deleted", fields)], registry, { snapshot: before })
  writeCommunityProfilePatches([communityUserProfilePatch("deleted", fields)], registry, { resourceSeed: true })
  const { restoreCommunityCollections } = await import("@/lib/community-db/sync")
  await restoreCommunityCollections(registry, { profiles: { rows: [{ ...fields, id: "deleted" }], updatedAt: Date.now() } })
  expect(registry.collections.profiles.get("deleted")).toBeUndefined()
  const after = beginCommunityProfileSeed(registry)
  writeCommunityProfilePatches([communityUserProfilePatch("deleted", { ...fields, name: "New confirmed read" })], registry, { snapshot: after })
  expect(registry.collections.profiles.get("deleted")?.name).toBe("New confirmed read")
  writeCommunityProfilePatches([communityUserProfilePatch("deleted", fields)], registry, { snapshot: before })
  expect(registry.collections.profiles.get("deleted")?.name).toBe("New confirmed read")
  expect(disk.name).toBe("Peer")
})

describe("R5-P0-4 human masking clears stale bot status without erasing known human status", () => {
  it("writes explicit null status when cold or transitioning bot->human, while preserving known human status", () => {
    writeCommunityProfilePatches([{
      id: "cold_human",
      identityAbout: { name: "Cold", discriminator: "0001", kind: "human" },
      avatar: { avatar: null, avatarVersion: 0 },
    }], registry)
    expect(registry.collections.profiles.get("cold_human")).toMatchObject({
      kind: "human",
      statusEmoji: null,
      statusText: null,
    })

    writeCommunityProfilePatches([{
      id: "cold_human",
      status: { statusEmoji: "🏖️", statusText: "Vacation" },
    }], registry)
    writeCommunityProfilePatches([{
      id: "cold_human",
      identityAbout: { name: "ColdRenamed", kind: "human" },
    }], registry)
    expect(registry.collections.profiles.get("cold_human")).toMatchObject({
      name: "ColdRenamed",
      kind: "human",
      statusEmoji: "🏖️",
      statusText: "Vacation",
    })

    writeCommunityProfilePatches([{
      id: "masked_bot",
      identityAbout: { name: "MaskedBot", discriminator: "0002", kind: "bot", ownerUserId: "u_bob", aboutMe: "bio" },
      avatar: { avatar: null, avatarVersion: 0 },
      status: { statusEmoji: "⚡", statusText: "Working" },
    }], registry)
    writeCommunityProfilePatches([{
      id: "masked_bot",
      identityAbout: { name: "MaskedBot", discriminator: "0002", kind: "human" },
    }], registry)
    expect(registry.collections.profiles.get("masked_bot")).toMatchObject({
      kind: "human",
      ownerUserId: null,
      aboutMe: "",
      statusEmoji: null,
      statusText: null,
    })

    // R5-R2 P1-C: pending custom human status arriving before cold identity seed is preserved,
    // while pending bot Working activity is still cleared when seeded as masked human.
    writeCommunityProfilePatches([{
      id: "cold_pending_human",
      status: { statusEmoji: "🏖️", statusText: "Vacation" },
    }], registry)
    writeCommunityProfilePatches([{
      id: "cold_pending_human",
      identityAbout: { name: "PendingHuman", discriminator: "0003", kind: "human" },
      avatar: { avatar: null, avatarVersion: 0 },
    }], registry)
    expect(registry.collections.profiles.get("cold_pending_human")).toMatchObject({
      kind: "human",
      statusEmoji: "🏖️",
      statusText: "Vacation",
    })

    writeCommunityProfilePatches([{
      id: "cold_pending_bot",
      status: { statusEmoji: "⚡", statusText: "Working" },
    }], registry)
    writeCommunityProfilePatches([{
      id: "cold_pending_bot",
      identityAbout: { name: "PendingBot", discriminator: "0004", kind: "human" },
      avatar: { avatar: null, avatarVersion: 0 },
    }], registry)
    expect(registry.collections.profiles.get("cold_pending_bot")).toMatchObject({
      kind: "human",
      statusEmoji: null,
      statusText: null,
    })

    // R6 B-P1-5: human -> human partial patch preserves human aboutMe and custom status (even if text matches preset),
    // while bot -> human partial patch still clears aboutMe and status.
    writeCommunityProfilePatches([{
      id: "human_keep",
      identityAbout: { name: "Alice", discriminator: "0005", aboutMe: "Staff engineer", kind: "human" },
      avatar: { avatar: null, avatarVersion: 1 },
      status: { statusEmoji: "⚡", statusText: "Working" },
    }], registry)
    writeCommunityProfilePatches([{
      id: "human_keep",
      identityAbout: { name: "Alice Renamed", kind: "human" },
    }], registry)
    expect(registry.collections.profiles.get("human_keep")).toMatchObject({
      name: "Alice Renamed",
      kind: "human",
      aboutMe: "Staff engineer",
      statusEmoji: "⚡",
      statusText: "Working",
    })

    writeCommunityProfilePatches([{
      id: "bot_downgrade",
      identityAbout: { name: "Bot", discriminator: "0006", aboutMe: "Bot bio", kind: "bot", ownerUserId: "u_other" },
      avatar: { avatar: null, avatarVersion: 1 },
      status: { statusEmoji: "⚡", statusText: "Working" },
    }], registry)
    writeCommunityProfilePatches([{
      id: "bot_downgrade",
      identityAbout: { kind: "human" },
    }], registry)
    expect(registry.collections.profiles.get("bot_downgrade")).toMatchObject({
      kind: "human",
      aboutMe: "",
      ownerUserId: null,
      statusEmoji: null,
      statusText: null,
    })
  })
})

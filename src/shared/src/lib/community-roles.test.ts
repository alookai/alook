import { describe, it, expect } from "vitest"
import {
  canManageServerMember,
  isMessageBearingSurface,
  isChannelType,
  CHANNEL_TRAITS,
  channelReach,
  reachIsParticipantSet,
  isStoredChannelType,
  channelVisibility,
  visibilityIsDmParticipant,
  messagePropertyCapabilities,
  supportsMessageProperty,
  type StoredChannelType,
} from "./community-roles"

describe("isMessageBearingSurface", () => {
  it("is true for all 5 stored types — text/forum/thread/dm/group_dm", () => {
    expect(isMessageBearingSurface("text")).toBe(true)
    expect(isMessageBearingSurface("forum")).toBe(true)
    expect(isMessageBearingSurface("thread")).toBe(true)
    expect(isMessageBearingSurface("dm")).toBe(true)
    expect(isMessageBearingSurface("group_dm")).toBe(true)
  })

  it("is false for null/undefined/unknown — equivalent to isStoredChannelType(t), so anything outside the closed 4-value set is denied", () => {
    expect(isMessageBearingSurface(null)).toBe(false)
    expect(isMessageBearingSurface(undefined)).toBe(false)
    expect(isMessageBearingSurface("bogus")).toBe(false)
    expect(isMessageBearingSurface("forum_post")).toBe(false)
  })
})

describe("isChannelType (creatable top-level types)", () => {
  it("accepts only text and forum", () => {
    expect(isChannelType("text")).toBe(true)
    expect(isChannelType("forum")).toBe(true)
    expect(isChannelType("thread")).toBe(false)
    expect(isChannelType("dm")).toBe(false)
  })
})

// B0 trait table — lock each type's trait values to today's hand-branched
// behavior. This is the "scan enum assignment vs current code" gate as an
// executable assertion: a later refactor that silently flips a type's axis
// fails here.
describe("CHANNEL_TRAITS (B0 trait model)", () => {
  it("maps each stored channel type to its extracted trait values", () => {
    expect(CHANNEL_TRAITS).toEqual({
      text: { addressing: "by-server-name", visibility: "own-roster", reach: "server-or-roster", creation: "reject-on-collision", messageProperties: ["emoji", "mark"] },
      forum: { addressing: "by-server-name", visibility: "own-roster", reach: "server-or-roster", creation: "reject-on-collision", messageProperties: ["tag", "mark"] },
      thread: { addressing: "by-root-seq", visibility: "inherit-parent", reach: "participant-set", creation: "get-or-create", messageProperties: ["emoji", "mark"] },
      dm: { addressing: "by-peer-identity", visibility: "dm-participant", reach: "dm-pair", creation: "get-or-create", messageProperties: ["emoji", "mark"] },
      group_dm: { addressing: "by-group-id", visibility: "group-member", reach: "group-roster", creation: "reject-on-collision", messageProperties: ["emoji", "mark"] },
      work_thread: { addressing: "by-work-id", visibility: "group-member", reach: "group-roster", creation: "reject-on-collision", messageProperties: ["emoji", "mark"] },
    })
  })

  it("each CreationTrait value names exactly one collision contract", () => {
    // reject-on-collision = top-level 409/0-rows (idx_channel_server_name);
    // get-or-create = thread/dm fetch-winner.
    expect(CHANNEL_TRAITS.text.creation).toBe("reject-on-collision")
    expect(CHANNEL_TRAITS.forum.creation).toBe("reject-on-collision")
    expect(CHANNEL_TRAITS.thread.creation).toBe("get-or-create")
    expect(CHANNEL_TRAITS.dm.creation).toBe("get-or-create")
  })

  it("covers every stored channel type (no type left un-traited)", () => {
    const types: StoredChannelType[] = ["text", "forum", "thread", "dm", "group_dm", "work_thread"]
    for (const t of types) expect(CHANNEL_TRAITS[t]).toBeDefined()
    expect(Object.keys(CHANNEL_TRAITS).sort()).toEqual([...types].sort())
  })
})

describe("message property capability axis", () => {
  it("maps forum openers to tags, chat surfaces to emoji, and every surface to marks", () => {
    expect(messagePropertyCapabilities("forum")).toEqual(["tag", "mark"])
    expect(messagePropertyCapabilities("text")).toEqual(["emoji", "mark"])
    expect(messagePropertyCapabilities("thread")).toEqual(["emoji", "mark"])
    expect(messagePropertyCapabilities("dm")).toEqual(["emoji", "mark"])
  })

  it("rejects properties outside a surface capability", () => {
    expect(supportsMessageProperty("forum", "tag")).toBe(true)
    expect(supportsMessageProperty("forum", "emoji")).toBe(false)
    expect(supportsMessageProperty("thread", "emoji")).toBe(true)
    expect(supportsMessageProperty("thread", "tag")).toBe(false)
    expect(supportsMessageProperty("unknown", "emoji")).toBe(false)
  })

  it("exposes mark on every stored message surface", () => {
    for (const type of ["text", "forum", "thread", "dm", "group_dm"] as const) {
      expect(messagePropertyCapabilities(type)).toContain("mark")
      expect(supportsMessageProperty(type, "mark")).toBe(true)
    }
  })
})

// B2 reach axis — the single-source classification the three reach faces (fanout
// recipients / inbox deliverable-narrowing / send-path enroll) share.
describe("reach axis helpers", () => {
  it("channelReach reads the reach value straight from the trait table", () => {
    expect(channelReach("text")).toBe("server-or-roster")
    expect(channelReach("forum")).toBe("server-or-roster")
    expect(channelReach("thread")).toBe("participant-set")
    expect(channelReach("dm")).toBe("dm-pair")
    expect(channelReach("group_dm")).toBe("group-roster")
  })

  it("reachIsParticipantSet is true for exactly thread (the enroll ⟷ read shared predicate)", () => {
    expect(reachIsParticipantSet("thread")).toBe(true)
    expect(reachIsParticipantSet("text")).toBe(false)
    expect(reachIsParticipantSet("forum")).toBe(false)
    expect(reachIsParticipantSet("dm")).toBe(false)
  })

  it("reachIsParticipantSet tolerates the loose null/unknown types from the query layer", () => {
    expect(reachIsParticipantSet(null)).toBe(false)
    expect(reachIsParticipantSet(undefined)).toBe(false)
    expect(reachIsParticipantSet("bogus")).toBe(false)
    expect(reachIsParticipantSet("forum_post")).toBe(false)
  })

  it("isStoredChannelType guards the four stored types", () => {
    for (const t of ["text", "forum", "thread", "dm"]) expect(isStoredChannelType(t)).toBe(true)
    expect(isStoredChannelType(null)).toBe(false)
    expect(isStoredChannelType("channel")).toBe(false)
    expect(isStoredChannelType("forum_post")).toBe(false)
  })
})

// B3 visibility axis — how the access check resolves (NOT the miss status, which
// is surface-partitioned and stays in the caller's translation layer).
describe("visibility axis helpers", () => {
  it("channelVisibility reads the visibility value straight from the trait table", () => {
    expect(channelVisibility("text")).toBe("own-roster")
    expect(channelVisibility("forum")).toBe("own-roster")
    expect(channelVisibility("thread")).toBe("inherit-parent")
    expect(channelVisibility("dm")).toBe("dm-participant")
  })

  it("visibilityIsDmParticipant is true for exactly dm (the shared DM access-rule predicate)", () => {
    expect(visibilityIsDmParticipant("dm")).toBe(true)
    expect(visibilityIsDmParticipant("text")).toBe(false)
    expect(visibilityIsDmParticipant("forum")).toBe(false)
    expect(visibilityIsDmParticipant("thread")).toBe(false)
  })

  it("visibilityIsDmParticipant tolerates the loose null/unknown types from the query layer", () => {
    expect(visibilityIsDmParticipant(null)).toBe(false)
    expect(visibilityIsDmParticipant(undefined)).toBe(false)
    expect(visibilityIsDmParticipant("bogus")).toBe(false)
  })
})

describe("canManageServerMember", () => {
  it("denies non-managers regardless of target role", () => {
    expect(canManageServerMember({ actorRole: "member", targetRole: "member", actorUserId: "u1", targetUserId: "u2" })).toBe(false)
    expect(canManageServerMember({ actorRole: undefined, targetRole: "member", actorUserId: "u1", targetUserId: "u2" })).toBe(false)
  })

  it("denies managing self or the server owner", () => {
    expect(canManageServerMember({ actorRole: "owner", targetRole: "owner", actorUserId: "u1", targetUserId: "u1" })).toBe(false)
    expect(canManageServerMember({ actorRole: "admin", targetRole: "admin", actorUserId: "u1", targetUserId: "u1" })).toBe(false)
    expect(canManageServerMember({ actorRole: "admin", targetRole: "owner", actorUserId: "u1", targetUserId: "u2" })).toBe(false)
  })

  it("allows admins to manage members, but not peer admins", () => {
    expect(canManageServerMember({ actorRole: "admin", targetRole: "member", actorUserId: "u1", targetUserId: "u2" })).toBe(true)
    expect(canManageServerMember({ actorRole: "admin", targetRole: "admin", actorUserId: "u1", targetUserId: "u2" })).toBe(false)
  })

  it("allows the owner to manage both admins and members", () => {
    expect(canManageServerMember({ actorRole: "owner", targetRole: "admin", actorUserId: "u1", targetUserId: "u2" })).toBe(true)
    expect(canManageServerMember({ actorRole: "owner", targetRole: "member", actorUserId: "u1", targetUserId: "u2" })).toBe(true)
  })
})

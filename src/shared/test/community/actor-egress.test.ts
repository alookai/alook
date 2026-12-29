import { describe, expect, it } from "vitest"
import { projectSplitBotProfileEvents, scopeForChannel } from "../../src/index"

describe("actor-egress scopeForChannel fail-closed mapping", () => {
  it("maps server channels (text, forum, thread) to server scope", () => {
    for (const type of ["text", "forum", "thread"] as const) {
      expect(scopeForChannel("u_viewer", { serverId: "srv_1", type })).toEqual({
        kind: "server",
        serverId: "srv_1",
        viewerId: "u_viewer",
      })
    }
  })

  it("maps 1:1 DM to dm scope", () => {
    expect(scopeForChannel("u_viewer", { serverId: null, type: "dm" })).toEqual({
      kind: "dm",
      viewerId: "u_viewer",
    })
  })

  it("maps group_dm and Group DM side-threads (serverId: null, type: 'thread') to group_dm scope", () => {
    expect(scopeForChannel("u_viewer", { serverId: null, type: "group_dm" })).toEqual({
      kind: "group_dm",
      viewerId: "u_viewer",
    })
    expect(scopeForChannel("u_viewer", { serverId: null, type: "thread" })).toEqual({
      kind: "group_dm",
      viewerId: "u_viewer",
    })
  })

  it("fails closed to group_dm for any unknown or missing channel type when serverId is null", () => {
    for (const type of [undefined, null, "", "voice", "text", "forum", "unknown_future_type"]) {
      expect(scopeForChannel("u_viewer", { serverId: null, type })).toEqual({
        kind: "group_dm",
        viewerId: "u_viewer",
      })
    }
  })
})

describe("projectSplitBotProfileEvents STATUS_UPDATE isBot wire flag", () => {
  it("sets isBot: true on visibleStatus and omits isBot on hiddenStatus", () => {
    const events = projectSplitBotProfileEvents({
      id: "bot_1",
      name: "BotOne",
      discriminator: "0001",
      aboutMe: "Bot bio",
      bannerColor: "#112233",
      ownerUserId: "owner_1",
      status: { statusEmoji: "⚡", statusText: "Working on it" },
    })
    expect(events.visibleStatus).toEqual({
      type: "community:status.update",
      userId: "bot_1",
      statusEmoji: "⚡",
      statusText: "Working on it",
      isBot: true,
    })
    expect(events.hiddenStatus).toBeDefined()
    expect(events.hiddenStatus?.type).toBe("community:status.update")
    expect("isBot" in (events.hiddenStatus ?? {})).toBe(false)
  })
})

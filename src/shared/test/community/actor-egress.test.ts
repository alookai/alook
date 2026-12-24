import { describe, expect, it } from "vitest"
import { scopeForChannel } from "../../src/index"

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

  it("isolates work_thread strictly from group_dm", () => {
    const scope = scopeForChannel("u_owner", { serverId: null, type: "work_thread" })
    expect(scope).toEqual({
      kind: "work_thread",
      viewerId: "u_owner",
    })
    expect(scope.kind).not.toBe("group_dm")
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

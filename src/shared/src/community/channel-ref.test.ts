import { describe, expect, it } from "vitest"
import {
  formatCanonicalMessageRef,
  formatCanonicalRef,
  isDmRef,
  parseFullMessageRef,
} from "./channel-ref"

describe("channel-ref canonical parsing and formatting", () => {
  it("parses canonical full message refs and rejects invalid or seq-less inputs", () => {
    expect(parseFullMessageRef(" /Acme#1234/general#42 ")).toEqual({
      channelRef: "/Acme#1234/general",
      seq: 42,
    })
    expect(parseFullMessageRef("/Acme#1234/general/#10#3")).toEqual({
      channelRef: "/Acme#1234/general/#10",
      seq: 3,
    })
    expect(parseFullMessageRef("")).toBeNull()
    expect(parseFullMessageRef("/Acme#1234/general")).toBeNull()
    expect(parseFullMessageRef("/Acme#1234/general#0")).toBeNull()
    expect(parseFullMessageRef("not-a-ref")).toBeNull()
  })

  it("identifies DM refs and falls back cleanly on unparseable channel refs", () => {
    expect(isDmRef("/.dm/Alice#0042")).toBe(true)
    expect(isDmRef("/Acme#1234/general")).toBe(false)
    expect(isDmRef("invalid")).toBe(false)
    expect(formatCanonicalMessageRef("raw-channel", 9)).toBe("raw-channel#9")
  })

  it("formats canonical refs across server, thread, DM, and group scopes", () => {
    expect(formatCanonicalRef({ type: "text", serverHandle: "Acme#1234", name: "general", seq: 5 }))
      .toBe("/Acme#1234/general#5")
    expect(formatCanonicalRef({ type: "text", serverHandle: "Acme#1234" })).toBeNull()

    expect(formatCanonicalRef({
      type: "thread",
      serverHandle: "Acme#1234",
      parentName: "general",
      rootSeq: 10,
      seq: 2,
    })).toBe("/Acme#1234/general/#10#2")
    expect(formatCanonicalRef({ type: "thread", peerSegment: "Alice#0042", rootSeq: 4 }))
      .toBe("/.dm/Alice#0042/#4")
    expect(formatCanonicalRef({ type: "thread", groupId: "grp12345", rootSeq: 7, seq: 1 }))
      .toBe("/.group/grp12345/#7#1")
    expect(formatCanonicalRef({ type: "thread", serverHandle: "Acme#1234" })).toBeNull()

    expect(formatCanonicalRef({ type: "dm", peerSegment: "Alice#0042", seq: 8 }))
      .toBe("/.dm/Alice#0042#8")
    expect(formatCanonicalRef({ type: "dm" })).toBeNull()

    expect(formatCanonicalRef({ type: "group_dm", groupId: "grp12345", seq: 3 }))
      .toBe("/.group/grp12345#3")
    expect(formatCanonicalRef({ type: "group_dm" })).toBeNull()
  })
})

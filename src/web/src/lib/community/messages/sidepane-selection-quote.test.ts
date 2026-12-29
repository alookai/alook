import { describe, expect, it } from "vitest"
import {
  buildBlockPaneQuoteSource,
  buildSidepaneBlockQuote,
  buildSidepaneSelectionQuote,
  claimActiveSelectionQuoteOverlay,
  resolvePaneQuoteSourceRef,
  resolveSidepaneQuoteTarget,
  subscribeSelectionQuoteExclusivity,
  type SidepaneQuoteRegistryLike,
} from "./sidepane-selection-quote"

function createRegistry(): SidepaneQuoteRegistryLike {
  return {
    collections: {
      servers: new Map([
        ["srv_1", { name: "Alook", discriminator: "5620" }],
      ]),
      channels: new Map([
        ["ch_gen", { id: "ch_gen", serverId: "srv_1", name: "general", type: "text" }],
        [
          "ch_thread",
          {
            id: "ch_thread",
            serverId: "srv_1",
            name: "thread",
            type: "thread",
            parentChannelId: "ch_gen",
            openerSeq: 12,
          },
        ],
        [
          "ch_thread_parent_msg",
          {
            id: "ch_thread_parent_msg",
            serverId: "srv_1",
            name: "thread-2",
            type: "thread",
            parentChannelId: "ch_gen",
            parentMessageId: "msg_root",
          },
        ],
        ["ch_dm", { id: "ch_dm", serverId: null, name: "dm", type: "dm" }],
        ["ch_no_srv", { id: "ch_no_srv", serverId: "srv_missing", name: "orphan", type: "text" }],
      ]),
      messages: new Map([
        ["msg_root", { id: "msg_root", channelId: "ch_gen", seq: 77, authorId: "u_root" }],
        ["msg_gen", { id: "msg_gen", channelId: "ch_gen", seq: 42, authorId: "u_alice" }],
        ["msg_dm", { id: "msg_dm", channelId: "ch_dm", seq: 19, authorId: "u_bob" }],
        ["msg_failed", { id: "msg_failed", channelId: "ch_gen", seq: 43, failed: true }],
      ]),
    },
  }
}

describe("resolvePaneQuoteSourceRef", () => {
  it("resolves canonical server channel, server thread, and same-channel DM refs", () => {
    const registry = createRegistry()
    expect(resolvePaneQuoteSourceRef(registry, { channelId: "ch_gen", seq: 42, sameChannel: true }))
      .toBe("/Alook#5620/general#42")
    expect(resolvePaneQuoteSourceRef(registry, { channelId: "ch_thread", seq: 55, sameChannel: true }))
      .toBe("/Alook#5620/general/#12#55")
    expect(resolvePaneQuoteSourceRef(registry, { channelId: "ch_thread_parent_msg", seq: 81, sameChannel: true }))
      .toBe("/Alook#5620/general/#77#81")
    expect(resolvePaneQuoteSourceRef(registry, { channelId: "ch_dm", seq: 19, sameChannel: true }))
      .toBe("#19")
  })

  it("fails closed on cross-channel DM, uncached channel/server, invalid seq, or missing registry", () => {
    const registry = createRegistry()
    expect(resolvePaneQuoteSourceRef(registry, { channelId: "ch_dm", seq: 19, sameChannel: false }))
      .toBeNull()
    expect(resolvePaneQuoteSourceRef(registry, { channelId: "ch_uncached", seq: 19, sameChannel: true }))
      .toBeNull()
    expect(resolvePaneQuoteSourceRef(registry, { channelId: "ch_no_srv", seq: 19, sameChannel: true }))
      .toBeNull()
    expect(resolvePaneQuoteSourceRef(registry, { channelId: "ch_gen", seq: 0, sameChannel: true }))
      .toBeNull()
    expect(resolvePaneQuoteSourceRef(registry, { channelId: "ch_gen", seq: null, sameChannel: true }))
      .toBeNull()
    expect(resolvePaneQuoteSourceRef(null, { channelId: "ch_dm", seq: 19, sameChannel: true }))
      .toBeNull()
  })

  it("builds block pane quote source only when a messageId is available", () => {
    expect(buildBlockPaneQuoteSource({}, null)).toBeUndefined()
    expect(buildBlockPaneQuoteSource({
      messageId: "m_1",
      messageSeq: 9,
      channelId: "ch_gen",
      authorId: "u_1",
      authorName: "Alice",
    }, null)).toEqual({
      messageId: "m_1",
      messageSeq: 9,
      channelId: "ch_gen",
      authorId: "u_1",
      authorName: "Alice",
    })
  })
})

describe("resolveSidepaneQuoteTarget", () => {
  it("resolves a valid same-channel target and hydrates seq/channelId from registry", () => {
    const registry = createRegistry()
    expect(resolveSidepaneQuoteTarget({
      registry,
      activeChannelId: "ch_gen",
      quoteSource: { messageId: "msg_gen", authorName: "Alice" },
    })).toEqual({
      messageId: "msg_gen",
      channelId: "ch_gen",
      seq: 42,
      sourceRef: "/Alook#5620/general#42",
      authorId: "u_alice",
      authorName: "Alice",
    })

    expect(resolveSidepaneQuoteTarget({
      registry,
      activeChannelId: "ch_dm",
      quoteSource: { messageId: "msg_dm" },
    })).toEqual({
      messageId: "msg_dm",
      channelId: "ch_dm",
      seq: 19,
      sourceRef: "#19",
      authorId: "u_bob",
      authorName: "",
    })
  })

  it("fails closed on cross-channel mismatch, missing messageId, failed message, or uncached channel", () => {
    const registry = createRegistry()
    expect(resolveSidepaneQuoteTarget({
      registry,
      activeChannelId: "ch_thread",
      quoteSource: { messageId: "msg_gen", channelId: "ch_gen", messageSeq: 42 },
    })).toBeNull()

    expect(resolveSidepaneQuoteTarget({
      registry,
      activeChannelId: "ch_gen",
      quoteSource: { messageId: "msg_dm", channelId: "ch_dm", messageSeq: 19 },
    })).toBeNull()

    expect(resolveSidepaneQuoteTarget({
      registry,
      activeChannelId: "ch_gen",
      quoteSource: { channelId: "ch_gen", messageSeq: 42 },
    })).toBeNull()

    expect(resolveSidepaneQuoteTarget({
      registry,
      activeChannelId: "ch_gen",
      quoteSource: { messageId: "msg_failed", channelId: "ch_gen", messageSeq: 43 },
    })).toBeNull()

    expect(resolveSidepaneQuoteTarget({
      registry,
      activeChannelId: "ch_uncached",
      quoteSource: { messageId: "msg_u", channelId: "ch_uncached", messageSeq: 7 },
    })).toBeNull()

    expect(resolveSidepaneQuoteTarget({
      registry,
      activeChannelId: null,
      quoteSource: { messageId: "msg_gen", channelId: "ch_gen", messageSeq: 42 },
    })).toBeNull()
  })

  it("allows explicit normalized sourceRef when registry is absent in isolated harnesses, else fails closed", () => {
    expect(resolveSidepaneQuoteTarget({
      registry: null,
      activeChannelId: "ch_gen",
      quoteSource: {
        messageId: "msg_gen",
        channelId: "ch_gen",
        messageSeq: 42,
        sourceRef: "/Alook#5620/general#42",
      },
    })).toEqual({
      messageId: "msg_gen",
      channelId: "ch_gen",
      seq: 42,
      sourceRef: "/Alook#5620/general#42",
      authorName: "",
    })

    expect(resolveSidepaneQuoteTarget({
      registry: null,
      activeChannelId: "ch_gen",
      quoteSource: { messageId: "msg_gen", channelId: "ch_gen", messageSeq: 42 },
    })).toBeNull()
  })
})

describe("buildSidepaneSelectionQuote and buildSidepaneBlockQuote", () => {
  const target = {
    messageId: "msg_gen",
    channelId: "ch_gen",
    seq: 42,
    sourceRef: "/Alook#5620/general#42",
    authorId: "u_alice",
    authorName: "Alice",
  }

  it("uses hybrid code quoting: single-line as inline text, multi-line as fenced code block", () => {
    expect(buildSidepaneSelectionQuote(target, "  return true  ", {
      bodyKind: "code",
      codeLanguage: "ts",
    })).toEqual({
      messageId: "msg_gen",
      kind: "text",
      preview: "return true",
      quotedText: "return true",
      sourceRef: "/Alook#5620/general#42",
      sourceSeq: 42,
      sourceChannelId: "ch_gen",
    })

    expect(buildSidepaneSelectionQuote(target, "  if (ok) {\n\u200b\n    return true\n  }", {
      bodyKind: "code",
      codeLanguage: "ts",
    })).toEqual({
      messageId: "msg_gen",
      kind: "code",
      preview: "ts · if (ok) {",
      quotedText: "```ts\n  if (ok) {\n\n    return true\n  }\n```",
      sourceRef: "/Alook#5620/general#42",
      sourceSeq: 42,
      sourceChannelId: "ch_gen",
    })

    expect(buildSidepaneSelectionQuote(target, "\u200b   \n\u200b", {
      bodyKind: "code",
      codeLanguage: "ts",
    })).toBeNull()
  })

  it("builds markdown/table/html selection quotes and block quotes with source metadata", () => {
    expect(buildSidepaneSelectionQuote(target, "Col A\tCol B\nVal 1\tVal 2", {
      bodyKind: "table",
    })).toEqual({
      messageId: "msg_gen",
      kind: "text",
      preview: "Col A Col B Val 1 Val 2",
      quotedText: "Col A\tCol B\nVal 1\tVal 2",
      sourceRef: "/Alook#5620/general#42",
      sourceSeq: 42,
      sourceChannelId: "ch_gen",
    })

    expect(buildSidepaneBlockQuote(target, {
      kind: "code",
      preview: "ts · const x = 1",
      quotedText: "```ts\nconst x = 1\n```",
    })).toEqual({
      messageId: "msg_gen",
      kind: "code",
      preview: "ts · const x = 1",
      quotedText: "```ts\nconst x = 1\n```",
      sourceRef: "/Alook#5620/general#42",
      sourceSeq: 42,
      sourceChannelId: "ch_gen",
    })
  })
})

describe("single-pill mutual exclusion coordinator", () => {
  it("notifies only other subscribers when one host claims the active overlay", () => {
    const a = Symbol("primary")
    const b = Symbol("sidepane")
    const events: string[] = []
    const unsubA = subscribeSelectionQuoteExclusivity(a, () => events.push("dismiss-a"))
    const unsubB = subscribeSelectionQuoteExclusivity(b, () => events.push("dismiss-b"))

    claimActiveSelectionQuoteOverlay(a)
    expect(events).toEqual(["dismiss-b"])

    claimActiveSelectionQuoteOverlay(b)
    expect(events).toEqual(["dismiss-b", "dismiss-a"])

    unsubA()
    unsubB()
    claimActiveSelectionQuoteOverlay(a)
    expect(events).toEqual(["dismiss-b", "dismiss-a"])
  })
})

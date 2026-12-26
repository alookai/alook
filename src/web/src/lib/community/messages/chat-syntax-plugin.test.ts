import { describe, it, expect } from "vitest"
import { unified } from "unified"
import remarkParse from "remark-parse"
import type { Root, PhrasingContent } from "mdast"
import { chatSyntaxPlugin, chatSyntaxHandlers } from "./chat-syntax-plugin"
import { ALOOK_DOC_GUIDE_CONTENT } from "../../../../../daemon/src/drivers/workspace-guides"
import type { MentionNode, ChannelRefNode, ServerRefNode, InlineQuoteNode } from "./chat-syntax-plugin"

function parse(md: string): Root {
  const processor = unified().use(remarkParse).use(chatSyntaxPlugin)
  return processor.runSync(processor.parse(md)) as Root
}

function paragraphChildren(tree: Root): PhrasingContent[] {
  const para = tree.children[0]
  if (para?.type !== "paragraph") throw new Error("expected a paragraph")
  return para.children
}

describe("Alook doc guide ref examples — tokenizer contract", () => {
  it("turns every emitted copyable example into the intended ref pill", () => {
    const syntaxes = ALOOK_DOC_GUIDE_CONTENT.split("\n")
      .filter((line) => line.startsWith("| /"))
      .map((line) => line.split("|")[1].trim())
    const expected = new Map<string, { type: "channelRef" | "serverRef"; value: string }>([
      ["/<server>/<channel>", { type: "channelRef", value: "/Alook#1234/general" }],
      ["/<server>/<channel>#N", { type: "channelRef", value: "/Alook#1234/general#37" }],
      ["/<server>/<channel>/#N", { type: "channelRef", value: "/Alook#1234/general/#37" }],
      ["/<server>/<channel>/#N#M", { type: "channelRef", value: "/Alook#1234/general/#37#9" }],
      ["/<server>", { type: "serverRef", value: "/Alook#1234" }],
      ["/.dm/<peer>", { type: "channelRef", value: "/.dm/alice#0042" }],
      ["/.dm/<peer>#N", { type: "channelRef", value: "/.dm/alice#0042#37" }],
      ["/.dm/<peer>/#N", { type: "channelRef", value: "/.dm/alice#0042/#37" }],
      ["/.dm/<peer>/#N#M", { type: "channelRef", value: "/.dm/alice#0042/#37#9" }],
      ["/.group/<id>", { type: "channelRef", value: "/.group/ab12cd34" }],
      ["/.group/<id>#N", { type: "channelRef", value: "/.group/ab12cd34#37" }],
      ["/.group/<id>/#N", { type: "channelRef", value: "/.group/ab12cd34/#37" }],
      ["/.group/<id>/#N#M", { type: "channelRef", value: "/.group/ab12cd34/#37#9" }],
    ])

    expect(syntaxes).toHaveLength(13)
    expect([...syntaxes].sort()).toEqual([...expected.keys()].sort())
    for (const syntax of syntaxes) {
      const example = syntax.replaceAll("<server>", "Alook#1234")
        .replaceAll("<channel>", "general").replaceAll("<peer>", "alice#0042")
        .replaceAll("<id>", "ab12cd34")
        .replaceAll("#N", "#37").replaceAll("#M", "#9")
      const children = paragraphChildren(parse(example))
      expect(children, syntax).toHaveLength(1)
      const want = expected.get(syntax)
      expect(want, syntax).toBeDefined()
      expect(children[0], syntax).toMatchObject(want!)
    }
  })
})

describe("chatSyntaxPlugin — mention", () => {
  it.each(["\uD800", "\uD800!tail"])("preserves a mention and unpaired high-surrogate suffix %j", (suffix) => {
    expect(paragraphChildren(parse(`@Alice#0001${suffix}`))).toEqual([
      expect.objectContaining({ type: "mention", value: "@Alice", discriminator: "0001" }),
      expect.objectContaining({ type: "text", value: suffix }),
    ])
  })

  it.each(["x", "é", "𠮷", "𠀀", "𝟙", "_", "-"])("keeps a handle with identifier suffix %s intact", (suffix) => {
    expect(paragraphChildren(parse(`@Alice#0001${suffix}`))).toEqual([
      expect.objectContaining({ type: "text", value: `@Alice#0001${suffix}` }),
    ])
  })

  it.each(["@Alice#0001", "@everyone", "/Alook#1234/general", "/Alook#1234/general#8", "/Alook#1234/general/#8", "/Alook#1234/general/#8#2", "/.dm/Alice#0001", "/Alook#1234"])("preserves literal syntax origin for %s", (syntax) => {
    for (const source of [`\\${syntax}`, `${syntax.startsWith("@") ? "&#64;" : "&#47;"}${syntax.slice(1)}`]) {
      const children = paragraphChildren(parse(source))
      expect(children.every((node) => node.type === "text")).toBe(true)
      expect(children.map((node) => "value" in node ? node.value : "").join("")).toBe(syntax)
    }
  })
  it("keeps a bare at-sign in prose from swallowing a following channel ref", () => {
    const children = paragraphChildren(parse("DM reply disabled auto@delivered /Alook#5620/fix/#213"))
    expect(children.some((child) => child.type === "mention")).toBe(false)
    expect(children.find((child) => child.type === "channelRef")).toMatchObject({ value: "/Alook#5620/fix/#213" })
  })

  it.each(["mail", "reply", "é", "𠮷", "_", "-", "9"])("rejects an identifier prefix before a tagged mention: %s", (prefix) => {
    expect(paragraphChildren(parse(`${prefix}@Alice#0001`)).some((child) => child.type === "mention")).toBe(false)
  })

  it.each(["John Doe", "界", "𠮷🎉", "*[Alice](https://example.com)*"])("retains a legal name after a boundary: %s", (name) => {
    expect(paragraphChildren(parse(`（@${name}#0042）`)).find((child) => child.type === "mention"))
      .toMatchObject({ value: `@${name}`, discriminator: "0042" })
  })

  it("recognizes a canonical handle before HTML-looking name text is split into sibling nodes", () => {
    const children = paragraphChildren(parse("hi @<b>Alice</b>#0042 there"))
    expect(children.map((child) => child.type)).toEqual(["text", "mention", "text"])
    expect(children[1]).toMatchObject({
      type: "mention",
      value: "@<b>Alice</b>",
      everyone: false,
      discriminator: "0042",
    })
  })

  it("treats markdown metacharacters inside a legal member name as literal mention text", () => {
    const children = paragraphChildren(parse("@*[Alice](https://example.com)*#0042"))
    expect(children).toHaveLength(1)
    expect(children[0]).toMatchObject({
      type: "mention",
      value: "@*[Alice](https://example.com)*",
      discriminator: "0042",
    })
  })

  it("keeps an ampersand in a canonical handle", () => {
    expect(paragraphChildren(parse("@A&B#0042"))[0]).toMatchObject({
      type: "mention",
      value: "@A&B",
      discriminator: "0042",
    })
  })

  it("captures an HTML event-handler-shaped legal name as inert mention text", () => {
    expect(paragraphChildren(parse("@<img src=x onerror=alert(1)>#0042"))[0]).toMatchObject({
      type: "mention",
      value: "@<img src=x onerror=alert(1)>",
      discriminator: "0042",
    })
  })

  it("a hand-typed bare @name (no #dddd) is NOT a mention — stays plain text", () => {
    const children = paragraphChildren(parse("hi @Lindsay"))
    expect(children).toHaveLength(1)
    expect(children[0]).toMatchObject({ type: "text", value: "hi @Lindsay" })
  })

  it("splits a @name#0042 handle into a bare mention + discriminator", () => {
    const children = paragraphChildren(parse("hi @Gus#0042"))
    expect(children[1]).toMatchObject({ type: "mention", value: "@Gus", everyone: false, discriminator: "0042" })
  })

  it("wraps a spaced-name handle as a single mention — the #dddd terminator makes this unambiguous", () => {
    const children = paragraphChildren(parse("hey @John Doe#0042 there"))
    const mention = children.find((c): c is MentionNode => c.type === "mention")
    expect(mention).toMatchObject({ value: "@John Doe", everyone: false, discriminator: "0042" })
  })

  it("does not swallow ordinary prose ending in #dddd — the name-run must end in a non-space", () => {
    // No earlier `#`, so a naive non-greedy run would span "bob check issue "
    // and terminate at #0042. The non-space-before-# guard prevents this.
    // `@bob` is not a valid handle (no #dddd), so not a mention. A bare `#0042`
    // is no longer a message ref (message-ref-upgrade.md — refs are full-path
    // now), so the whole thing is plain text.
    const children = paragraphChildren(parse("@bob check issue #0042"))
    expect(children.some((c) => c.type === "mention")).toBe(false)
    expect(children.every((c) => c.type === "text")).toBe(true)
  })

  it("keeps two adjacent handles as two distinct mentions", () => {
    const children = paragraphChildren(parse("@Alice#0001 @Bob#0002"))
    const mentions = children.filter((c): c is MentionNode => c.type === "mention")
    expect(mentions.map((m) => `${m.value}#${m.discriminator}`)).toEqual(["@Alice#0001", "@Bob#0002"])
  })

  it("treats a 5+ digit run as a widened discriminator (variable-width disc), never truncated", () => {
    // Variable-width disc (A): "#00423" is now a valid 5-digit tag, so
    // "@Gus#00423" IS a mention carrying the FULL 5-digit disc — never
    // truncated to a 4-digit "0042". Prose like "issue #12345" is still safe:
    // no "@" prefix + the "#" is space-preceded, so it isn't swallowed.
    const children = paragraphChildren(parse("hi @Gus#00423"))
    const mention = children.find((c) => c.type === "mention")
    expect(mention).toMatchObject({ type: "mention", value: "@Gus", discriminator: "00423" })
  })

  it("flags @everyone", () => {
    const children = paragraphChildren(parse("cc @everyone"))
    expect(children[1]).toMatchObject({ type: "mention", value: "@everyone", everyone: true })
  })

  it("does NOT treat @here as a mention — it was removed, renders as plain text", () => {
    // @here was removed as a broadcast trigger. A literal @here is no longer a
    // mention node; it stays text
    // (incl. historical messages — no legacy rendering).
    const children = paragraphChildren(parse("@here ping"))
    expect(children.some((c) => c.type === "mention")).toBe(false)
    expect(children).toHaveLength(1)
    expect(children[0]).toMatchObject({ type: "text", value: "@here ping" })
  })

  it("does NOT match @everyone inside a longer identifier (trailing boundary guard)", () => {
    const children = paragraphChildren(parse("@everyoneee hey"))
    expect(children.some((c) => c.type === "mention")).toBe(false)
  })

  it("supports CJK and accented Unicode handle names", () => {
    expect(paragraphChildren(parse("hi @界#0001"))[1]).toMatchObject({ value: "@界", discriminator: "0001" })
    expect(paragraphChildren(parse("hi @José#0002"))[1]).toMatchObject({ value: "@José", discriminator: "0002" })
    expect(paragraphChildren(parse("hi @Ünal#0003"))[1]).toMatchObject({ value: "@Ünal", discriminator: "0003" })
  })

  it("a bare unicode @name (no tag) is NOT a mention", () => {
    expect(paragraphChildren(parse("hi @界")).some((c) => c.type === "mention")).toBe(false)
  })

  it("leaves an @handle inside inline code literal", () => {
    const children = paragraphChildren(parse("use `@Lindsay#0001` here"))
    expect(children.map((c) => c.type)).toEqual(["text", "inlineCode", "text"])
  })

  it("leaves an HTML-looking @handle inside inline code literal", () => {
    const children = paragraphChildren(parse("use `@<b>Alice</b>#0042` here"))
    expect(children.map((c) => c.type)).toEqual(["text", "inlineCode", "text"])
    expect(children[1]).toMatchObject({ type: "inlineCode", value: "@<b>Alice</b>#0042" })
  })

  it("leaves a metacharacter handle literal inside an explicit link", () => {
    const link = paragraphChildren(parse("[profile @<b>Alice</b>#0042](https://example.com)"))[0]
    expect(link).toMatchObject({ type: "link", url: "https://example.com" })
    expect("children" in link && link.children.map((child) => child.type)).toEqual(["text", "text"])
    expect("children" in link && link.children.map((child) => "value" in child ? child.value : "").join(""))
      .toBe("profile @<b>Alice</b>#0042")
  })

  it("does not split a member-looking URL path into a mention", () => {
    const children = paragraphChildren(parse("https://example.com/@Alice#0042"))
    expect(children.every((child) => child.type === "text")).toBe(true)
    expect(children.map((child) => "value" in child ? child.value : "").join(""))
      .toBe("https://example.com/@Alice#0042")
  })

  it("leaves an @mention inside a fenced code block literal", () => {
    const tree = parse("```\n@Lindsay\n```")
    expect(tree.children.map((c) => c.type)).toEqual(["code"])
  })
})

describe("chatSyntaxPlugin — channelRef", () => {
  it("wraps /server/channel after prose, a space, or at start-of-string", () => {
    expect(paragraphChildren(parse("see /studio#0042/general"))[1]).toMatchObject({ type: "channelRef", value: "/studio#0042/general" })
    expect(paragraphChildren(parse("/studio#0042/general"))[0]).toMatchObject({ type: "channelRef", value: "/studio#0042/general" })
    const children = paragraphChildren(parse("text/studio#0042/general"))
    expect(children.map((child) => child.type)).toEqual(["text", "channelRef"])
    expect(children[1]).toMatchObject({ type: "channelRef", value: "/studio#0042/general" })
  })

  it("does NOT wrap a 3+-segment docs-style path — trailing /segment fails the terminator boundary", () => {
    expect(paragraphChildren(parse("look at /api/user/123"))).toHaveLength(1)
    expect(paragraphChildren(parse("hit /docs/api/v1 first"))).toHaveLength(1)
  })

  it("does not restart a ref match at the second slash inside a path or URL", () => {
    for (const text of [
      "/api/studio#0042/general",
      "/api/studio#0042/general/#5#42",
      "https://studio#0042/general",
      "//studio#0042/general",
    ]) {
      const children = paragraphChildren(parse(text))
      expect(children.some((child) => child.type === "channelRef"), text).toBe(false)
    }
  })

  it("still starts after non-slash prose and opening brackets", () => {
    expect(paragraphChildren(parse("prefix/studio#0042/general"))[1]).toMatchObject({
      type: "channelRef",
      value: "/studio#0042/general",
    })
    expect(paragraphChildren(parse("see(/studio#0042/general)"))[1]).toMatchObject({
      type: "channelRef",
      value: "/studio#0042/general",
    })
  })

  it("still wraps a 2-segment ref followed by punctuation (period, comma, close-paren)", () => {
    const children = paragraphChildren(parse("see /studio#0042/general."))
    expect(children.map((c) => c.type)).toEqual(["text", "channelRef", "text"])
    expect(children[1]).toMatchObject({ value: "/studio#0042/general" })
    expect(children[2]).toMatchObject({ type: "text", value: "." })
  })

  it("wraps the thread form /studio#0042/general/#42", () => {
    const children = paragraphChildren(parse("see /studio#0042/general/#42"))
    expect(children[1]).toMatchObject({ type: "channelRef", value: "/studio#0042/general/#42" })
  })

  it("wraps the thread-reply form /studio#0042/general/#5#42 as a single channelRef node", () => {
    const children = paragraphChildren(parse("see /studio#0042/general/#5#42 done"))
    const refs = children.filter((c): c is ChannelRefNode => c.type === "channelRef")
    expect(refs).toHaveLength(1)
    expect(refs[0]).toMatchObject({ type: "channelRef", value: "/studio#0042/general/#5#42" })
  })

  it("wraps the channel-message form /studio#0042/general#42 (seq glued to the channel)", () => {
    // message-ref-upgrade.md: `/server/channel#N` is a channel-MESSAGE ref. The
    // 2nd segment stops at `#` (REF_SEG excludes `#`), so `#42` falls into the
    // suffix group — the whole span is ONE channelRef (rendered as a pill with a
    // trailing `#42` cursor, resolved.seq = 42).
    const children = paragraphChildren(parse("see /studio#0042/general#42 done"))
    const refs = children.filter((c): c is ChannelRefNode => c.type === "channelRef")
    expect(refs).toHaveLength(1)
    expect(refs[0]).toMatchObject({ type: "channelRef", value: "/studio#0042/general#42" })
  })

  it("wraps a thread-message ref attached to prose while a bare #N stays plain text", () => {
    const children = paragraphChildren(parse("text/studio#0042/general/#5#42"))
    expect(children.map((child) => child.type)).toEqual(["text", "channelRef"])
    expect(children[1]).toMatchObject({ type: "channelRef", value: "/studio#0042/general/#5#42" })
  })

  it("wraps refs inside ASCII and full-width brackets without consuming the brackets", () => {
    const ascii = paragraphChildren(parse("see(/studio#0042/general#42)"))
    expect(ascii.map((child) => child.type)).toEqual(["text", "channelRef", "text"])
    expect(ascii[1]).toMatchObject({ value: "/studio#0042/general#42" })
    expect(ascii[2]).toMatchObject({ type: "text", value: ")" })

    const cjk = paragraphChildren(parse("（/Gus#5994/界/#722#17)"))
    expect(cjk.map((child) => child.type)).toEqual(["text", "channelRef", "text"])
    expect(cjk[0]).toMatchObject({ type: "text", value: "（" })
    expect(cjk[1]).toMatchObject({ value: "/Gus#5994/界/#722#17" })
    expect(cjk[2]).toMatchObject({ type: "text", value: ")" })
  })

  it("wraps each ref when adjacent refs are separated only by punctuation", () => {
    const children = paragraphChildren(parse("see(/studio#0042/general#42)、（/Gus#5994/界/#722#17)"))
    const refs = children.filter((child) => child.type === "channelRef")
    expect(refs).toHaveLength(2)
    expect(refs[0]).toMatchObject({ value: "/studio#0042/general#42" })
    expect(refs[1]).toMatchObject({ value: "/Gus#5994/界/#722#17" })
  })

  it("keeps a full-width comma after a thread-message ref outside the pill", () => {
    const children = paragraphChildren(parse("See Cecilia at /Gus#5994/界/#722#114，"))
    expect(children.map((child) => child.type)).toEqual(["text", "channelRef", "text"])
    expect(children[1]).toMatchObject({ value: "/Gus#5994/界/#722#114" })
    expect(children[2]).toMatchObject({ type: "text", value: "，" })
  })

  it("terminates refs at common ASCII, smart, CJK, and full-width closing punctuation", () => {
    const terminators = [
      ".", ",", ";", ":", "!", "?", ")", "]", "}", '"', "'", "—", "’", "”", "…",
      "、", "。", "〉", "》", "」", "』", "】", "〕", "〗", "〙", "〛",
      "！", "＂", "＇", "）", "，", "．", "：", "；", "？", "］", "｝",
    ]

    for (const terminator of terminators) {
      const children = paragraphChildren(parse(`/Gus#5994/界/#722#114${terminator}`))
      expect(children.map((child) => child.type), terminator).toEqual(["channelRef", "text"])
      expect(children[0], terminator).toMatchObject({ value: "/Gus#5994/界/#722#114" })
      expect(children[1], terminator).toMatchObject({ type: "text", value: terminator })
    }
  })

  it("keeps hyphens and underscores inside valid ref segments", () => {
    const children = paragraphChildren(parse("see /Gus-Team#5994/front_end-v2 now"))
    expect(children[1]).toMatchObject({
      type: "channelRef",
      value: "/Gus-Team#5994/front_end-v2",
    })
  })

  it("recognizes both refs when common punctuation is their only separator", () => {
    for (const separator of [",", "，", "。", "）", "”"]) {
      const children = paragraphChildren(parse(`/studio#0042/general#42${separator}/Gus#5994/界/#722#17`))
      expect(children.filter((child) => child.type === "channelRef"), separator).toHaveLength(2)
    }
  })

  it("leaves a channel-ref-shaped path inside inline code literal", () => {
    const children = paragraphChildren(parse("`/studio#0042/general`"))
    expect(children.map((c) => c.type)).toEqual(["inlineCode"])
  })

  it("does not double-match a community invite URL — the 3-segment /community/invite/<token> path never satisfies the 2-segment terminator boundary", () => {
    const bare = paragraphChildren(parse("join /community/invite/abc123XYZ"))
    expect(bare).toHaveLength(1)
    expect(bare[0]).toMatchObject({ type: "text", value: "join /community/invite/abc123XYZ" })

    const full = paragraphChildren(parse("join https://alook.ai/community/invite/xY9k2vW7aQ"))
    expect(full.some((c) => c.type === "channelRef")).toBe(false)
  })

  it("wraps a ref with a Chinese channel name — slugify preserves CJK, the charset must match it", () => {
    // The ref grammar requires: names are slugified display names, not
    // nanoid ids; slugify keeps CJK/emoji, so an ASCII-only charset dropped the pill.
    expect(paragraphChildren(parse("see /Gus#0042/界"))[1]).toMatchObject({ type: "channelRef", value: "/Gus#0042/界" })
    expect(paragraphChildren(parse("/Gus#0042/界"))[0]).toMatchObject({ type: "channelRef", value: "/Gus#0042/界" })
  })

  it("wraps a ref with an emoji in its Unicode server name", () => {
    const children = paragraphChildren(parse("go /界-🎉#0042/general now"))
    expect(children.find((c) => c.type === "channelRef")).toMatchObject({ value: "/界-🎉#0042/general" })
  })

  it("wraps a ref with accented-Latin name (café)", () => {
    expect(paragraphChildren(parse("see /studio#0042/café done"))[1]).toMatchObject({ type: "channelRef", value: "/studio#0042/café" })
  })

  it("wraps a thread ref with a Unicode channel name", () => {
    expect(paragraphChildren(parse("see /Gus#0042/界/#42"))[1]).toMatchObject({ type: "channelRef", value: "/Gus#0042/界/#42" })
  })

  it("still terminates a Unicode ref at a trailing ASCII period — the period is not swallowed", () => {
    // Regression guard for the Unicode charset: the segment class must stay
    // disjoint from the terminator punctuation, else a greedy match eats the `.`.
    const children = paragraphChildren(parse("see /Gus#0042/界."))
    expect(children.map((c) => c.type)).toEqual(["text", "channelRef", "text"])
    expect(children[1]).toMatchObject({ value: "/Gus#0042/界" })
    expect(children[2]).toMatchObject({ type: "text", value: "." })
  })

  it("terminates a Unicode ref at a trailing FULL-WIDTH period 。 — the most common CJK sentence ender", () => {
    // Full-width sentence punctuation must stay outside the channel target.
    const children = paragraphChildren(parse("See /Gus#0042/界。"))
    expect(children.map((c) => c.type)).toEqual(["text", "channelRef", "text"])
    expect(children[1]).toMatchObject({ value: "/Gus#0042/界" })
    expect(children[2]).toMatchObject({ type: "text", value: "。" })
  })

  it("terminates at other full-width CJK terminators (！？ etc.)", () => {
    expect(paragraphChildren(parse("Use /Gus#0042/界！"))[1]).toMatchObject({ value: "/Gus#0042/界" })
    expect(paragraphChildren(parse("Is /Gus#0042/界？OK"))[1]).toMatchObject({ value: "/Gus#0042/界" })
  })

  it("terminates refs before opening brackets, quotes, and dashes without swallowing following prose", () => {
    const cases: Array<[string, string, string]> = [
      ["/studio#0042/general(note)", "/studio#0042/general", "(note)"],
      ["/studio#0042/general[note]", "/studio#0042/general", "[note]"],
      ["/studio#0042/general{note}", "/studio#0042/general", "{note}"],
      ["/studio#0042/general（说明）", "/studio#0042/general", "（说明）"], // cjk-fixture
      ["/studio#0042/general【注】", "/studio#0042/general", "【注】"], // cjk-fixture
      ["/studio#0042/general「引」", "/studio#0042/general", "「引」"], // cjk-fixture
      ["/studio#0042/general“quote”", "/studio#0042/general", "“quote”"],
      ["/studio#0042/general–note", "/studio#0042/general", "–note"],
      ["/studio#0042/general—note", "/studio#0042/general", "—note"],
      ["/studio#0042/general―note", "/studio#0042/general", "―note"],
    ]
    for (const [input, expectedRef, expectedTail] of cases) {
      const children = paragraphChildren(parse(input))
      expect(children.map((c) => c.type), input).toEqual(["channelRef", "text"])
      expect(children[0], input).toMatchObject({ value: expectedRef })
      expect(children[1], input).toMatchObject({ type: "text", value: expectedTail })
    }
  })

  it("does not match 3-segment paths or malformed hash suffixes as channel refs", () => {
    for (const input of [
      "/studio#0042/general/extra",
      "/studio#0042/general#abc",
      "/studio#0042/general#12#34",
      "/studio#0042/general/#12#34/extra",
    ]) {
      const children = paragraphChildren(parse(input))
      expect(children.some((c) => c.type === "channelRef"), input).toBe(false)
    }
  })
})

describe("chatSyntaxPlugin — serverRef", () => {
  it("wraps a bare /server preceded by a space or at start-of-string", () => {
    expect(paragraphChildren(parse("check /studio#0042"))[1]).toMatchObject({ type: "serverRef", value: "/studio#0042" })
    expect(paragraphChildren(parse("/studio#0042"))[0]).toMatchObject({ type: "serverRef", value: "/studio#0042" })
  })

  it("does not double-match the first segment of a /server/channel ref", () => {
    const children = paragraphChildren(parse("see /studio#0042/general"))
    expect(children.map((c) => c.type)).toEqual(["text", "channelRef"])
    expect(children.some((c) => c.type === "serverRef")).toBe(false)
  })

  it("leaves text/studio#0042 (no leading space) untouched", () => {
    const children = paragraphChildren(parse("text/studio#0042"))
    expect(children).toHaveLength(1)
    expect(children[0]).toMatchObject({ type: "text", value: "text/studio#0042" })
  })

  it("still wraps a bare ref followed by punctuation", () => {
    const children = paragraphChildren(parse("see /studio#0042."))
    expect(children.map((c) => c.type)).toEqual(["text", "serverRef", "text"])
    expect(children[1]).toMatchObject({ value: "/studio#0042" })
  })

  it("leaves a server-ref-shaped path inside inline code literal", () => {
    const children = paragraphChildren(parse("`/studio#0042`"))
    expect(children.map((c) => c.type)).toEqual(["inlineCode"])
  })

  it("does not match the invite URL's first segment", () => {
    const bare = paragraphChildren(parse("join /community/invite/abc123XYZ"))
    expect(bare).toHaveLength(1)
    expect(bare.some((c) => c.type === "serverRef")).toBe(false)
  })

  it("wraps a bare Unicode /server ref (Chinese, emoji)", () => {
    expect(paragraphChildren(parse("check /界#0042"))[1]).toMatchObject({ type: "serverRef", value: "/界#0042" })
    expect(paragraphChildren(parse("check /界-🎉#0042 here"))[1]).toMatchObject({ type: "serverRef", value: "/界-🎉#0042" })
  })

  it("terminates a Unicode /server ref at trailing punctuation (ASCII + full-width)", () => {
    const ascii = paragraphChildren(parse("check /界#0042."))
    expect(ascii.map((c) => c.type)).toEqual(["text", "serverRef", "text"])
    expect(ascii[1]).toMatchObject({ value: "/界#0042" })

    const cjk = paragraphChildren(parse("Go /界#0042。"))
    expect(cjk.map((c) => c.type)).toEqual(["text", "serverRef", "text"])
    expect(cjk[1]).toMatchObject({ value: "/界#0042" })
    expect(cjk[2]).toMatchObject({ type: "text", value: "。" })
  })

  it("wraps bare /server refs inside opening brackets, quotes, and punctuation delimiters", () => {
    const cases: Array<[string, string[]]> = [
      ["(/studio#0042)", ["/studio#0042"]],
      ["see(/studio#0042)", ["/studio#0042"]],
      ["[/studio#0042]", ["/studio#0042"]],
      ["（/studio#0042）", ["/studio#0042"]],
      ["【/studio#0042】", ["/studio#0042"]],
      ["“/studio#0042”", ["/studio#0042"]],
      ['"/studio#0042"', ["/studio#0042"]],
      ["/studio#0042(note)", ["/studio#0042"]],
      ["/studio#0042（说明）", ["/studio#0042"]], // cjk-fixture
      ["/A#0001，/B#0002", ["/A#0001", "/B#0002"]],
    ]
    for (const [input, expected] of cases) {
      const refs = paragraphChildren(parse(input))
        .filter((c): c is ServerRefNode => c.type === "serverRef")
        .map((c) => c.value)
      expect(refs, input).toEqual(expected)
    }
  })

  it("rejects URL, path, and hash-suffix forms for serverRef", () => {
    for (const input of [
      "/api/studio#0042",
      "//studio#0042",
      "https://studio#0042",
      "http:/studio#0042",
      "./studio#0042",
      "../studio#0042",
      "example.com/studio#0042",
      "#/studio#0042",
      "?/studio#0042",
      "/studio#0042#99",
    ]) {
      const children = paragraphChildren(parse(input))
      expect(children.some((c) => c.type === "serverRef"), input).toBe(false)
    }
  })
})

describe("chatSyntaxPlugin — message ref (full-path only; bare #N deprecated)", () => {
  // message-ref-upgrade.md: a message ref is ALWAYS the full path
  // `/server/channel#N` (channel message) or `/server/channel/#N#M` (thread
  // message), matched by CHANNEL_REF_RE as a channelRef. A bare `#N` is no
  // longer a ref — it renders as plain text (the deprecation).

  it("a bare #N renders as plain text (no ref node)", () => {
    for (const text of ["see #123", "#42 was fixed", "Fixed in #123.", "See #10 and #20"]) {
      const children = paragraphChildren(parse(text))
      expect(children.every((c) => c.type === "text")).toBe(true)
    }
  })

  it("a glued word#N renders as plain text (the old issue#42 pill is gone)", () => {
    const children = paragraphChildren(parse("issue#42 in GitHub"))
    expect(children.every((c) => c.type === "text")).toBe(true)
  })

  it("a channel-message ref /server/channel#N is a channelRef carrying the seq", () => {
    const children = paragraphChildren(parse("see /studio#0042/general#42 done"))
    const ref = children.find((c): c is ChannelRefNode => c.type === "channelRef")
    expect(ref).toMatchObject({ type: "channelRef", value: "/studio#0042/general#42" })
  })

  it("a thread-message ref /server/channel/#N#M stays a single channelRef", () => {
    const children = paragraphChildren(parse("see /studio#0042/general/#5#42 done"))
    const refs = children.filter((c): c is ChannelRefNode => c.type === "channelRef")
    expect(refs).toHaveLength(1)
    expect(refs[0]).toMatchObject({ value: "/studio#0042/general/#5#42" })
  })

  it("a valid @name#0042 handle is still a mention, never split (mention pass runs first)", () => {
    const children = paragraphChildren(parse("@Alice#0042"))
    expect(children[0]).toMatchObject({ type: "mention", value: "@Alice", discriminator: "0042" })
  })

  it("an INVALID @name#42 (2-digit, not a mention) is now plain text (no bare-#N ref)", () => {
    const children = paragraphChildren(parse("@Alice#42"))
    expect(children.some((c) => c.type === "mention")).toBe(false)
    expect(children.every((c) => c.type === "text")).toBe(true)
  })

  it("a numeric URL fragment is now plain text (no bare-#N pill — the fragile GitHub#42 case is gone)", () => {
    // The old no-leading-space MESSAGE_REF_RE turned `github.com/foo/bar#42`
    // into a pill; with full-path-only refs it's plain text. `foo/bar` is not a
    // prefix-anchored `/seg/seg` path (no leading `/`), so it isn't a channelRef
    // either. This is the disambiguation win Gus asked for.
    const children = paragraphChildren(parse("see github.com/foo/bar#42"))
    expect(children.every((c) => c.type === "text")).toBe(true)
    expect(children.some((c) => c.type === "channelRef")).toBe(false)
  })

  it("a bare #N inside inline code stays code (unchanged)", () => {
    const children = paragraphChildren(parse("`#42`"))
    expect(children.map((c) => c.type)).toEqual(["inlineCode"])
  })
})

describe("chatSyntaxPlugin — mixed", () => {
  it("handles a mix of mention, channelRef, and unrelated formatting in one message", () => {
    const children = paragraphChildren(parse("Here's the **setup**: `pnpm install` ping @Gus#0042 in /studio#0042/dev"))
    const types = children.map((c) => c.type)
    expect(types).toContain("strong")
    expect(types).toContain("inlineCode")
    const mention = children.find((c): c is MentionNode => c.type === "mention")
    expect(mention).toMatchObject({ value: "@Gus", discriminator: "0042" })
    const channelRef = children.find((c): c is ChannelRefNode => c.type === "channelRef")
    expect(channelRef).toMatchObject({ value: "/studio#0042/dev" })
  })

  it("handles a mention and a bare serverRef together", () => {
    const children = paragraphChildren(parse("ping @Gus#0042, see /studio#0042 for context"))
    const mention = children.find((c): c is MentionNode => c.type === "mention")
    expect(mention).toMatchObject({ value: "@Gus", discriminator: "0042" })
    const serverRef = children.find((c): c is ServerRefNode => c.type === "serverRef")
    expect(serverRef).toMatchObject({ value: "/studio#0042" })
  })

  it("handles mention, a full-path message ref, and a channel ref together", () => {
    const children = paragraphChildren(parse("@Alice#0001 check /studio#0042/general#42 in /studio#0042/dev"))
    const mention = children.find((c): c is MentionNode => c.type === "mention")
    expect(mention).toMatchObject({ value: "@Alice", discriminator: "0001" })
    const refs = children.filter((c): c is ChannelRefNode => c.type === "channelRef")
    // Two channelRefs: the message ref (with seq) and the plain channel ref.
    expect(refs.map((r) => r.value)).toEqual(["/studio#0042/general#42", "/studio#0042/dev"])
  })

  it("parses inline quotes alongside mentions and channel refs and emits camelCase hast attributes", () => {
    const raw = '[[> /studio#0042/general#42 "quoted @everyone snippet"]]'
    const children = paragraphChildren(parse(`@Alice#0001 check ${raw} in /studio#0042/dev`))
    const mention = children.find((c): c is MentionNode => c.type === "mention")
    const quote = children.find((c): c is InlineQuoteNode => c.type === "inlineQuote")
    const ref = children.find((c): c is ChannelRefNode => c.type === "channelRef")
    expect(mention).toMatchObject({ value: "@Alice", discriminator: "0001" })
    expect(quote).toMatchObject({
      type: "inlineQuote",
      sourceRef: "/studio#0042/general#42",
      value: "quoted @everyone snippet",
      raw,
    })
    expect(ref).toMatchObject({ value: "/studio#0042/dev" })

    const hastEl = chatSyntaxHandlers.inlineQuote!({} as never, quote as never, undefined)
    expect(hastEl).toEqual({
      type: "element",
      tagName: "inlinequote",
      properties: {
        dataCanonicalText: raw,
        dataSourceRef: "/studio#0042/general#42",
      },
      children: [{ type: "text", value: "quoted @everyone snippet" }],
    })
  })
})

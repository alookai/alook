import { describe, expect, it } from "vitest"
import { CHANNEL_REF_RE, SERVER_REF_RE, extractChannelRefsFromText } from "./channel-ref-syntax"

function matchAll(re: RegExp, input: string): string[] {
  return [...input.matchAll(new RegExp(re.source, re.flags))].map((m) => m[0])
}

describe("extractChannelRefsFromText", () => {
  it("extracts channel and thread refs while skipping inline code and fenced code blocks", () => {
    const content = [
      "Check /Alook#5620/fix/#381#12, (/Studio#0042/general)，and /Alook#5620/fix。",
      "Ignore `/Alook#5620/fix/#999` and ``/Alook#5620/fix/#998``.",
      "```ts",
      "const ignored = '/Alook#5620/fix/#997'",
      "```",
      "Also ignore https://example.com/Alook#5620/fix/#996",
    ].join("\n")
    expect(extractChannelRefsFromText(content)).toEqual([
      "/Alook#5620/fix/#381#12",
      "/Studio#0042/general",
      "/Alook#5620/fix",
    ])
  })

  it("terminates refs before opening brackets, quotes, and typographic dashes without swallowing prose", () => {
    const samples: Array<[string, string[]]> = [
      ["/Studio#0042/general(note)", ["/Studio#0042/general"]],
      ["/Studio#0042/general[note]", ["/Studio#0042/general"]],
      ["/Studio#0042/general{note}", ["/Studio#0042/general"]],
      ["/Studio#0042/general（说明）", ["/Studio#0042/general"]], // cjk-fixture
      ["/Studio#0042/general【注】", ["/Studio#0042/general"]], // cjk-fixture
      ["/Studio#0042/general「引」", ["/Studio#0042/general"]], // cjk-fixture
      ["/Studio#0042/general『引』", ["/Studio#0042/general"]], // cjk-fixture
      ["/Studio#0042/general《书》", ["/Studio#0042/general"]], // cjk-fixture
      ["/Studio#0042/general“quote”", ["/Studio#0042/general"]],
      ["/Studio#0042/general‘quote’", ["/Studio#0042/general"]],
      ["/Studio#0042/general–note", ["/Studio#0042/general"]],
      ["/Studio#0042/general—note", ["/Studio#0042/general"]],
      ["/Studio#0042/general―note", ["/Studio#0042/general"]],
      ["/Studio#0042/general(/Other#1234/dev)", ["/Studio#0042/general", "/Other#1234/dev"]],
      ["/.dm/alice#0042(note) and /.group/ab12cd34（群）", ["/.dm/alice#0042", "/.group/ab12cd34"]], // cjk-fixture
      ["/Gus-Team#5994/front_end-v2(ok) /界-🎉#0042/设计【草稿】", ["/Gus-Team#5994/front_end-v2", "/界-🎉#0042/设计"]], // cjk-fixture
    ]
    for (const [input, expected] of samples) {
      expect(extractChannelRefsFromText(input), input).toEqual(expected)
    }
  })

  it("does not allow slash or hash to terminate channel refs prematurely", () => {
    const rejected = [
      "/studio#0042/general/extra",
      "/studio#0042/general#abc",
      "/studio#0042/general#12#34",
      "/studio#0042/general/#12#34/extra",
      "/studio#0042/general/#12#34#56",
      "/.dm/alice#0042/extra",
      "/.group/ab12cd34/extra",
    ]
    for (const input of rejected) {
      expect(matchAll(CHANNEL_REF_RE, input), input).toEqual([])
    }
  })

  it("returns empty array fast when text has no slash", () => {
    expect(extractChannelRefsFromText("plain message without refs")).toEqual([])
  })

  it("handles precheck fast-path, work/dm/group refs, tilde fences, and repeated calls without lastIndex drift", () => {
    expect(extractChannelRefsFromText("paths like /usr/local/bin and a/b/c have no refs")).toEqual([])
    const input = [
      "See /.work/ab12cd34#3, /.dm/alice#0042, and /.group/12ab34cd#9.",
      "~~~",
      "/.work/deadbeef#1",
      "~~~",
      "Ignore https://example.com/.work/cafebabe#2",
    ].join("\n")
    const expected = ["/.work/ab12cd34#3", "/.dm/alice#0042", "/.group/12ab34cd#9"]
    expect(extractChannelRefsFromText(input)).toEqual(expected)
    expect(extractChannelRefsFromText(input)).toEqual(expected)
    expect(CHANNEL_REF_RE.lastIndex).toBe(0)
  })

  it("strips fenced and inline code in linear time without backtracking on long unmatched backtick runs", () => {
    const unmatched = `${"`".repeat(1_000)}${"x".repeat(8_000)} /Alook#5620/general#42`
    expect(extractChannelRefsFromText(unmatched)).toEqual(["/Alook#5620/general#42"])

    const tildeProse = "latency ~50ms and ~/home/dir check /Alook#5620/general#42"
    expect(extractChannelRefsFromText(tildeProse)).toEqual(["/Alook#5620/general#42"])

    const unclosedFence = "prefix /Alook#5620/a#1\n```\n/Alook#5620/ignored#2"
    expect(extractChannelRefsFromText(unclosedFence)).toEqual(["/Alook#5620/a#1"])

    const crlfFence = "```ts\r\nconst x = 1\r\n```\r\nCheck /Alook#5620/general#42"
    expect(extractChannelRefsFromText(crlfFence)).toEqual(["/Alook#5620/general#42"])

    const bareCrTrailing = "```ts\n``` \rtrailing\n/Alook#5620/ignored#9\n```\nCheck /Alook#5620/ok#7"
    expect(extractChannelRefsFromText(bareCrTrailing)).toEqual(["/Alook#5620/ok#7"])

    const strayBacktickBeforeFence = [
      "It's a `typo",
      "```",
      "const x = `template`;",
      "// see /Alook#5620/secret#1234",
      "```",
    ].join("\n")
    expect(extractChannelRefsFromText(strayBacktickBeforeFence)).toEqual([])
  })
})

describe("SERVER_REF_RE", () => {
  it("matches server refs inside brackets, quotes, and punctuation delimiters", () => {
    const samples: Array<[string, string[]]> = [
      ["/studio#0042", ["/studio#0042"]],
      ["(/studio#0042)", ["/studio#0042"]],
      ["see(/studio#0042)", ["/studio#0042"]],
      ["[/studio#0042]", ["/studio#0042"]],
      ["{/studio#0042}", ["/studio#0042"]],
      ["（/studio#0042）", ["/studio#0042"]],
      ["【/studio#0042】", ["/studio#0042"]],
      ["「/studio#0042」", ["/studio#0042"]],
      ['"/studio#0042"', ["/studio#0042"]],
      ["“/studio#0042”", ["/studio#0042"]],
      ["/studio#0042(note)", ["/studio#0042"]],
      ["/studio#0042（说明）", ["/studio#0042"]], // cjk-fixture
      ["/studio#0042【注】", ["/studio#0042"]], // cjk-fixture
      ["/studio#0042–note", ["/studio#0042"]],
      ["/A#0001,/B#0002", ["/A#0001", "/B#0002"]],
      ["/A#0001，/B#0002", ["/A#0001", "/B#0002"]],
      ["服务器：/界-🎉#0042", ["/界-🎉#0042"]], // cjk-fixture
    ]
    for (const [input, expected] of samples) {
      expect(matchAll(SERVER_REF_RE, input), input).toEqual(expected)
    }
  })

  it("rejects channel refs, malformed hash suffixes, URLs, paths, and prose prefixes", () => {
    const rejected = [
      "/studio#0042/general",
      "/studio#0042#99",
      "text/studio#0042",
      "/api/studio#0042",
      "//studio#0042",
      "https://studio#0042",
      "http:/studio#0042",
      "file:/studio#0042",
      "C:/studio#0042",
      "./studio#0042",
      "../studio#0042",
      "example.com/studio#0042",
      "https://example.com/studio#0042",
      "#/studio#0042",
      "?/studio#0042",
      "\\/studio#0042",
    ]
    for (const input of rejected) {
      expect(matchAll(SERVER_REF_RE, input), input).toEqual([])
    }
  })
})

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  collectCssFiles,
  extractCssDataTestIdPrefixSelectors,
  extractTestIdRegistryEntries,
  findCssTestIdPrefixCollisions,
  formatCollisionReport,
} from "./css-testid-prefix-collision-contract"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const TESTIDS_PATH = resolve(REPO_ROOT, "src/web/src/lib/community/testids.ts")
const PUBLIC_TESTIDS_PATH = resolve(REPO_ROOT, "src/web/src/lib/public-testids.ts")
const CSS_SCAN_ROOTS = [
  "src/web/src",
  "src/web/blog/src",
  "src/storybook",
] as const

describe("CSS data-testid prefix-collision contract", () => {
  it("flags colliding channel-row, forum-post, and multi-entry prefixes across quote styles while ignoring comments", () => {
    const registry = extractTestIdRegistryEntries(`
      export const tid = {
        channelRow: (id: string) => \`community-channel-row-\${id}\`,
        channelRowReadOnly: (id: string) => \`community-channel-row-read-only-\${id}\`,
        channelRowBotNone: (id: string) => \`community-channel-row-bot-none-\${id}\`,
        channelRowFollowingBots: (id: string) => \`community-channel-row-following-bots-\${id}\`,
        dmRow: (id: string) => \`community-dm-row-\${id}\`,
        forumThreadCard: (id: string) => \`community-forum-post-\${id}\`,
        forumThreadTagBtn: (id: string) => \`community-forum-post-tag-btn-\${id}\`,
        forumPostList: "community-forum-post-list",
        reactionAdd: (id: string) => \`community-reaction-add-\${id}\`,
        reactionChip: (id: string, e: string) => \`community-reaction-chip-\${id}-\${e}\`,
      } as const
    `)

    const css = `
      /* [data-testid^="community-channel-row-"] inside comment must be ignored */
      .theme [data-testid^="community-channel-row-"] { border-radius: 10px; }
      .theme [data-testid^='community-forum-post-'] { border-radius: 14px; }
      .theme [data-testid^=community-reaction-] { opacity: 0.9; }
      .theme [
        DATA-TESTID ^= "COMMUNITY-CHANNEL-ROW-" i
      ] { opacity: 0.8; }
      .theme [data-testid^="community-dm-row-"] { border-radius: 10px; }
      .theme [data-slot="community-channel-row"] { border-radius: 10px; }
    `

    const selectors = extractCssDataTestIdPrefixSelectors(css, "sample.module.css")
    expect(selectors.map((s) => s.prefix)).toEqual([
      "community-channel-row-",
      "community-forum-post-",
      "community-reaction-",
      "COMMUNITY-CHANNEL-ROW-",
      "community-dm-row-",
    ])

    const collisions = findCssTestIdPrefixCollisions([{ file: "sample.module.css", content: css }], registry)
    expect(collisions.map((c) => c.prefix)).toEqual([
      "community-channel-row-",
      "community-forum-post-",
      "community-reaction-",
      "COMMUNITY-CHANNEL-ROW-",
    ])
    expect(collisions[0]!.matchedEntries.map((e) => e.key)).toEqual([
      "channelRow",
      "channelRowReadOnly",
      "channelRowBotNone",
      "channelRowFollowingBots",
    ])
    expect(collisions[1]!.matchedEntries.map((e) => e.key)).toEqual([
      "forumThreadCard",
      "forumThreadTagBtn",
      "forumPostList",
    ])
    expect(collisions[2]!.matchedEntries.map((e) => e.key)).toEqual([
      "reactionAdd",
      "reactionChip",
    ])
    expect(formatCollisionReport(collisions)).toContain("use an explicit data-slot attribute instead")
  })

  it("extracts every canonical testid entry from testids.ts and enforces zero CSS prefix collisions repo-wide", () => {
    const registryEntries = [
      ...extractTestIdRegistryEntries(readFileSync(PUBLIC_TESTIDS_PATH, "utf8"), "public-testids.ts", "publicTid"),
      ...extractTestIdRegistryEntries(readFileSync(TESTIDS_PATH, "utf8")),
    ]
    expect(registryEntries.length).toBeGreaterThan(200)
    expect(registryEntries.some((entry) => entry.key === "landingSectionCta")).toBe(true)
    expect(registryEntries.some((entry) => entry.key === "alookLogo")).toBe(true)
    expect(registryEntries.some((entry) => entry.key === "channelRow")).toBe(true)
    expect(registryEntries.some((entry) => entry.key === "channelRowReadOnly")).toBe(true)
    expect(registryEntries.some((entry) => entry.key === "forumThreadCard")).toBe(true)
    expect(registryEntries.some((entry) => entry.key === "forumPostList")).toBe(true)

    const stylesheets = collectCssFiles(REPO_ROOT, CSS_SCAN_ROOTS)
    expect(stylesheets.length).toBeGreaterThan(10)

    const collisions = findCssTestIdPrefixCollisions(stylesheets, registryEntries)
    expect(collisions, formatCollisionReport(collisions)).toEqual([])
  })
})

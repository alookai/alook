import { afterEach, describe, expect, it } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { railMoveAnnouncement, railStateFromData, railTopLevel } from "./server-rail-model"

afterEach(() => {
  setLocale("en", { reload: false })
})
import {
  RAIL_END_DROP_ACTIVE_HEIGHT,
  RAIL_FOLDER_DRAWER_OFFSET,
  RAIL_ICON_SIZE,
  RAIL_ITEM_GAP,
  RAIL_ITEM_PITCH,
  RAIL_MEGA_FOLDER_THRESHOLD,
  RAIL_VIEWPORT_PADDING_Y,
  buildPinnedRailIndices,
  computeRailAutoScrollTop,
  estimateRailEntryHeight,
  formatRailFocusEntity,
  isRailMegaFolder,
  parseRailFocusEntity,
  railLayoutMeasureKey,
  resolveRailEntityEntryIndex,
  resolveRailEntityLayout,
} from "./server-rail-layout"

function makeFixture(count: number, folderSpecs: Array<{ id: string; start: number; size: number; open?: boolean }> = []) {
  const serverIds = Array.from({ length: count }, (_, index) => `s${index}`)
  const folders = folderSpecs.map((spec, index) => ({
    id: spec.id,
    name: `Folder ${index}`,
    servers: serverIds.slice(spec.start, spec.start + spec.size).map((id) => ({ id, name: id, initial: "S" })),
  }))
  const expanded = folderSpecs.filter((spec) => spec.open).map((spec) => spec.id)
  const state = railStateFromData(serverIds, folders, expanded)
  const entries = railTopLevel(state)
  return { serverIds, folders, state, entries }
}

describe("server-rail-layout", () => {
  it("computes exact deterministic heights for standalone, collapsed, open, and end-drop-active entries", () => {
    const { state, entries } = makeFixture(6, [
      { id: "f-closed", start: 1, size: 2, open: false },
      { id: "f-open", start: 3, size: 2, open: true },
    ])

    expect(estimateRailEntryHeight({ kind: "server", id: "s0" }, state)).toBe(RAIL_ICON_SIZE)
    expect(estimateRailEntryHeight({ kind: "folder", id: "f-closed" }, state)).toBe(RAIL_ICON_SIZE)
    // Open folder with 2 children: 4 + 40 + 8 + 40 + 8 + 40 + 8 = 148px
    expect(estimateRailEntryHeight({ kind: "folder", id: "f-open" }, state)).toBe(148)
    expect(
      estimateRailEntryHeight({ kind: "folder", id: "f-open" }, state, { activeEndDropFolderId: "f-open" }),
    ).toBe(148 + RAIL_END_DROP_ACTIVE_HEIGHT)
    // Dragging an open folder collapses its visual height to 40px
    expect(
      estimateRailEntryHeight({ kind: "folder", id: "f-open" }, state, { draggingFolderId: "f-open" }),
    ).toBe(RAIL_ICON_SIZE)
    // keepOpenFolderIds preserves expanded height during normal-folder collapse transition
    expect(
      estimateRailEntryHeight({ kind: "folder", id: "f-closed" }, state, {
        keepOpenFolderIds: new Set(["f-closed"]),
      }),
    ).toBe(148)
    expect(entries).toHaveLength(4)
  })

  it("identifies mega-folders strictly above threshold", () => {
    expect(isRailMegaFolder(RAIL_MEGA_FOLDER_THRESHOLD)).toBe(false)
    expect(isRailMegaFolder(RAIL_MEGA_FOLDER_THRESHOLD + 1)).toBe(true)
  })

  it("resolves exact top/bottom coordinates for standalone servers, collapsed folders, and expanded folder children", () => {
    const serverIds = Array.from({ length: 10 }, (_, index) => `s${index}`)
    const folders = [
      { id: "f-closed", name: "Closed", servers: ["s1", "s2"].map((id) => ({ id, name: id, initial: "S" })) },
      { id: "f-open", name: "Open", servers: ["s3", "s4", "s5"].map((id) => ({ id, name: id, initial: "S" })) },
    ]
    const topOrder = [
      { kind: "server" as const, id: "s0" },
      { kind: "folder" as const, id: "f-closed" },
      { kind: "folder" as const, id: "f-open" },
      ...serverIds.slice(6).map((id) => ({ kind: "server" as const, id })),
    ]
    const state = railStateFromData(serverIds, folders, ["f-open"], topOrder)
    const entries = railTopLevel(state)
    // entries order: s0 (0..40), f-closed (48..88), f-open (96..288), s6..s9
    expect(resolveRailEntityEntryIndex(entries, state, { kind: "server", id: "s0" })).toBe(0)
    expect(resolveRailEntityEntryIndex(entries, state, { kind: "server", id: "s2" })).toBe(1)
    expect(resolveRailEntityEntryIndex(entries, state, { kind: "server", id: "s4" })).toBe(2)

    expect(resolveRailEntityLayout(entries, state, { kind: "server", id: "s0" })).toEqual({
      entryIndex: 0,
      top: 0,
      bottom: RAIL_ICON_SIZE,
    })
    // Collapsed folder child targets the collapsed folder header without auto-expanding
    expect(resolveRailEntityLayout(entries, state, { kind: "server", id: "s2" })).toEqual({
      entryIndex: 1,
      top: RAIL_ITEM_PITCH,
      bottom: RAIL_ITEM_PITCH + RAIL_ICON_SIZE,
    })
    // Open folder starts at 2 * 48 = 96; child index 1 starts at 96 + 52 + 48 = 196
    const openFolderStart = 2 * RAIL_ITEM_PITCH
    expect(resolveRailEntityLayout(entries, state, { kind: "server", id: "s4" })).toEqual({
      entryIndex: 2,
      top: openFolderStart + RAIL_FOLDER_DRAWER_OFFSET + RAIL_ITEM_PITCH,
      bottom: openFolderStart + RAIL_FOLDER_DRAWER_OFFSET + RAIL_ITEM_PITCH + RAIL_ICON_SIZE,
      childIndex: 1,
    })
    // Scroll coordinate of child 0 in ScrollAreaViewport includes py-2 (8px): folderStart + 60px
    const child0 = resolveRailEntityLayout(entries, state, { kind: "server", id: "s3" })!
    expect(child0.top + RAIL_VIEWPORT_PADDING_Y).toBe(openFolderStart + 60)
  })

  it("computes auto-scroll targets with py-2 breathing room and no-ops for visible items", () => {
    // Already visible inside [0 + 8, 500 - 8]
    expect(computeRailAutoScrollTop({
      itemTop: 48,
      itemBottom: 88,
      scrollTop: 0,
      clientHeight: 500,
    })).toBeNull()

    // Slightly below viewport -> aligns bottom with 8px padding
    expect(computeRailAutoScrollTop({
      itemTop: 520,
      itemBottom: 560,
      scrollTop: 0,
      clientHeight: 500,
    })).toBe(560 + RAIL_VIEWPORT_PADDING_Y - 500 + RAIL_VIEWPORT_PADDING_Y)

    // Slightly above viewport -> aligns top with 8px padding
    expect(computeRailAutoScrollTop({
      itemTop: 100,
      itemBottom: 140,
      scrollTop: 200,
      clientHeight: 500,
    })).toBe(100)

    // Deep jump (e.g. server #200 at top=9600) -> centers item inside viewport
    const deep = computeRailAutoScrollTop({
      itemTop: 200 * RAIL_ITEM_PITCH,
      itemBottom: 200 * RAIL_ITEM_PITCH + RAIL_ICON_SIZE,
      scrollTop: 0,
      clientHeight: 600,
    })
    expect(deep).toBe(200 * RAIL_ITEM_PITCH + RAIL_VIEWPORT_PADDING_Y - (600 - RAIL_ICON_SIZE) / 2)

    // Zero clientHeight (jsdom) -> no-op
    expect(computeRailAutoScrollTop({
      itemTop: 9600,
      itemBottom: 9640,
      scrollTop: 0,
      clientHeight: 0,
    })).toBeNull()
  })

  it("merges pinned indices in sorted deduplicated order within bounds", () => {
    expect(buildPinnedRailIndices([0, 1, 2, 3], 250, [200, 1, -1, 250, 42, 200])).toEqual([
      0, 1, 2, 3, 42, 200,
    ])
    expect(buildPinnedRailIndices([5, 6], 10, [5, 6])).toEqual([5, 6])
    expect(buildPinnedRailIndices([0], 0, [0])).toEqual([])
  })

  it("round-trips focus entity keys and changes measure key when layout changes", () => {
    expect(parseRailFocusEntity(formatRailFocusEntity({ kind: "server", id: "srv:1" }))).toEqual({
      kind: "server",
      id: "srv:1",
    })
    expect(parseRailFocusEntity(formatRailFocusEntity({ kind: "folder", id: "f-1" }))).toEqual({
      kind: "folder",
      id: "f-1",
    })
    expect(parseRailFocusEntity("invalid")).toBeNull()

    const { state, entries } = makeFixture(4, [{ id: "f1", start: 1, size: 2, open: true }])
    const baseKey = railLayoutMeasureKey(entries, state)
    const endDropKey = railLayoutMeasureKey(entries, state, { activeEndDropFolderId: "f1" })
    const dragKey = railLayoutMeasureKey(entries, state, { draggingFolderId: "f1" })
    expect(endDropKey).not.toBe(baseKey)
    expect(dragKey).not.toBe(baseKey)
    expect(RAIL_ITEM_GAP).toBe(8)
  })

  it("announces rail moves across root, folder, and fallback names in multiple locales", () => {
    const empty = { servers: new Map<string, string>(), folders: new Map<string, string>() }
    const named = {
      servers: new Map([["s1", "Alpha"]]),
      folders: new Map([["f1", "Work"], ["f2", "Fun"]]),
    }

    expect(railMoveAnnouncement({
      operation: "append",
      source: { kind: "folder", id: "f-missing" },
      target: { kind: "root", id: "root" },
    }, empty)).toBe("Server group moved to the end of the server list")

    expect(railMoveAnnouncement({
      operation: "append",
      source: { kind: "server", id: "s1" },
      target: { kind: "folder-content", id: "f-missing" },
    }, named)).toBe("Alpha moved to the end of group")

    expect(railMoveAnnouncement({
      operation: "reorder-before",
      source: { kind: "folder", id: "f1" },
      target: { kind: "folder", id: "f-missing" },
    }, named)).toBe("Work moved before group")

    setLocale("zh-CN", { reload: false })
    expect(railMoveAnnouncement({
      operation: "append",
      source: { kind: "folder", id: "f-missing" },
      target: { kind: "root", id: "root" },
    }, empty)).toBe(m.community_shell_rail_move_append_list({
      source: m.community_shell_rail_group_fallback(),
    }))
    expect(railMoveAnnouncement({
      operation: "append",
      source: { kind: "server", id: "s1" },
      target: { kind: "folder-content", id: "f2" },
    }, named)).toBe(m.community_shell_rail_move_append_target({
      source: "Alpha",
      target: "Fun",
    }))
  })
})

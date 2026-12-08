import { describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { RailFolder, railFolderPropsEqual } from "./rail-folder"

const base = {
  folderId: "folder",
  name: "Group",
  open: false,
  active: false,
  unread: false,
  onToggle: vi.fn(),
  folderServers: [{ id: "server", name: "Server", initial: "S", icon: null }],
}

describe("RailFolder memo boundary", () => {
  it("retracts the expanded folder bar and restores aggregate state only when collapsed", () => {
    const expanded = renderToStaticMarkup(createElement(RailFolder, { ...base, open: true, active: true, unread: true }))
    expect(expanded).toContain("h-0 opacity-0")
    expect(expanded).not.toContain("group-hover:h-5")
    const collapsed = renderToStaticMarkup(createElement(RailFolder, { ...base, active: true, unread: true }))
    expect(collapsed).toContain("h-8")
    expect(collapsed).not.toContain("opacity-0")
  })
  it("renders collapsed mention badge and unread indicator when mentions > 0 and hides both when open or dragging", () => {
    const collapsedMentions = renderToStaticMarkup(createElement(RailFolder, { ...base, unread: false, mentions: 4 }))
    expect(collapsedMentions).toContain("community-rail-folder-unread-badge-folder")
    expect(collapsedMentions).toContain("h-2.5")

    const expandedMentions = renderToStaticMarkup(createElement(RailFolder, { ...base, open: true, unread: false, mentions: 4 }))
    expect(expandedMentions).not.toContain("community-rail-folder-unread-badge-folder")
    expect(expandedMentions).toContain("h-0 opacity-0")

    const draggingMentions = renderToStaticMarkup(createElement(RailFolder, { ...base, dragging: true, unread: false, mentions: 4 }))
    expect(draggingMentions).not.toContain("community-rail-folder-unread-badge-folder")
  })

  it("rerenders for aggregate unread/mentions/open/active but ignores callback identity", () => {
    expect(railFolderPropsEqual(base, { ...base, onToggle: vi.fn() })).toBe(true)
    expect(railFolderPropsEqual(base, { ...base, unread: true })).toBe(false)
    expect(railFolderPropsEqual(base, { ...base, mentions: 2 })).toBe(false)
    expect(railFolderPropsEqual(base, { ...base, open: true })).toBe(false)
    expect(railFolderPropsEqual(base, { ...base, active: true })).toBe(false)
    expect(railFolderPropsEqual(base, { ...base, name: "Team" })).toBe(false)
  })

  it("rerenders only when thumbnail presentation changes", () => {
    expect(railFolderPropsEqual(base, {
      ...base,
      folderServers: base.folderServers.map((server) => ({ ...server })),
    })).toBe(true)
    expect(railFolderPropsEqual(base, {
      ...base,
      folderServers: [{ ...base.folderServers[0]!, icon: "/new.png" }],
    })).toBe(false)
  })


  it("rerenders when the shared drag description changes", () => {
    expect(railFolderPropsEqual(base, { ...base, dragDescriptionId: "rail-help" })).toBe(false)
  })
})

import { describe, expect, it, vi } from "vitest"
import { serverPropsEqual } from "./sortable-server"

const base = {
  server: {
    id: "server",
    name: "Server",
    initial: "S",
    active: false,
    unread: false,
    mentions: 2,
    icon: null,
  },
  onClick: vi.fn(),
}

describe("SortableServer unread memo boundary", () => {
  it("rerenders for changed href and drag qualification while ignoring callbacks", () => {
    expect(serverPropsEqual({ ...base, href: "/c/channels/server/a" }, { ...base, href: "/c/channels/server/b" })).toBe(false)
    expect(serverPropsEqual(base, { ...base, navigationDisabled: true })).toBe(false)
  })

  it("rerenders when official or partner badge status changes", () => {
    const official = { ...base, server: { ...base.server, official: true } }
    const partner = { ...base, server: { ...base.server, badge: "partner" as const } }
    const officialBadge = { ...base, server: { ...base.server, badge: "official" as const } }
    expect(serverPropsEqual(base, official)).toBe(false)
    expect(serverPropsEqual(official, base)).toBe(false)
    expect(serverPropsEqual(official, { ...official, onClick: vi.fn() })).toBe(true)
    expect(serverPropsEqual(base, partner)).toBe(false)
    expect(serverPropsEqual(partner, officialBadge)).toBe(false)
    expect(serverPropsEqual(partner, { ...partner, onClick: vi.fn() })).toBe(true)
  })

  it("rerenders for owned unread changes while ignoring callback identity", () => {
    expect(serverPropsEqual(base, { ...base, onClick: vi.fn() })).toBe(true)
    expect(serverPropsEqual(base, {
      ...base,
      server: { ...base.server, unread: true },
    })).toBe(false)
  })

  it("keeps mention and unread as independent presentation fields", () => {
    expect(serverPropsEqual(base, {
      ...base,
      server: { ...base.server, mentions: 3 },
    })).toBe(false)
    expect(base.server).toMatchObject({ unread: false, mentions: 2 })
  })
})

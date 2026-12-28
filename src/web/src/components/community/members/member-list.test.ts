import resolvedRawInput0 from "./member-list.tsx?raw"
import { describe, it, expect, vi } from "vitest"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  computeDuplicateNames,
  estimateMemberListItemSize,
  hasMemberMenu,
  measureMemberListElement,
  observeMemberListRect,
  scrollMemberListElement,
} from "./member-list"
import type { Member } from "@/lib/community/models/people"

const member = (id: string, name: string, discriminator = "0000"): Member => ({
  id,
  userId: id,
  name,
  discriminator,
  avatar: name[0],
  avatarVersion: 0,
  status: "online",
  sub: "",
  role: "member",
})

describe("computeDuplicateNames", () => {
  it("flags both members when two share a name", () => {
    const members = [member("m1", "Alex", "0001"), member("m2", "Alex", "0002")]
    const dupes = computeDuplicateNames(members)
    expect(dupes.has("alex")).toBe(true)
  })

  it("is case-insensitive — 'Alex' and 'alex' still collide", () => {
    const members = [member("m1", "Alex", "0001"), member("m2", "alex", "0002")]
    const dupes = computeDuplicateNames(members)
    expect(dupes.has("alex")).toBe(true)
  })

  it("leaves a unique name unflagged", () => {
    const members = [member("m1", "Alex", "0001"), member("m2", "Bob", "0002")]
    const dupes = computeDuplicateNames(members)
    expect(dupes.has("alex")).toBe(false)
    expect(dupes.has("bob")).toBe(false)
  })

  it("returns an empty set for an empty roster", () => {
    expect(computeDuplicateNames([]).size).toBe(0)
  })

  it("flags a name shared by three or more members", () => {
    const members = [
      member("m1", "Alex", "0001"),
      member("m2", "Alex", "0002"),
      member("m3", "Alex", "0003"),
    ]
    const dupes = computeDuplicateNames(members)
    expect(dupes.has("alex")).toBe(true)
  })
})

describe("hasMemberMenu", () => {
  it("is false when the viewer can't manage — any role", () => {
    expect(hasMemberMenu(false, "member")).toBe(false)
    expect(hasMemberMenu(false, "admin")).toBe(false)
    expect(hasMemberMenu(false, "owner")).toBe(false)
  })

  it("is false for the owner even when the viewer can manage", () => {
    expect(hasMemberMenu(true, "owner")).toBe(false)
  })

  it("is true when the viewer can manage a non-owner", () => {
    expect(hasMemberMenu(true, "member")).toBe(true)
    expect(hasMemberMenu(true, "admin")).toBe(true)
  })

  it("enforces role hierarchy and excludes self when actor context is provided", () => {
    // Admin cannot manage self, peer admin, or owner — only members.
    expect(hasMemberMenu(true, "admin", { role: "admin", userId: "u_admin" }, "u_admin")).toBe(false)
    expect(hasMemberMenu(true, "admin", { role: "admin", userId: "u_admin" }, "u_admin2")).toBe(false)
    expect(hasMemberMenu(true, "owner", { role: "admin", userId: "u_admin" }, "u_owner")).toBe(false)
    expect(hasMemberMenu(true, "member", { role: "admin", userId: "u_admin" }, "u_mem")).toBe(true)
    // Owner can manage admins and members, but not self/owner.
    expect(hasMemberMenu(true, "owner", { role: "owner", userId: "u_owner" }, "u_owner")).toBe(false)
    expect(hasMemberMenu(true, "admin", { role: "owner", userId: "u_owner" }, "u_admin")).toBe(true)
    expect(hasMemberMenu(true, "member", { role: "owner", userId: "u_owner" }, "u_mem")).toBe(true)
  })
})

describe("member action identity contract", () => {
  it("sends the stable member id, never the display name, to role mutations", () => {
    const source = resolvedRawInput0
    expect(source).toContain("onSetRole?.(mem.id, r)")
    expect(source).not.toContain("onSetRole?.(mem.name, r)")
  })
})

describe("MemberList mount-time forced-reflow avoidance", () => {
  it("measureMemberListElement skips synchronous offsetHeight when entry is undefined and uses ResizeObserver borderBoxSize when present", () => {
    const offsetHeightSpy = vi.fn(() => 52)
    const element = {
      getAttribute: (name: string) => (name === "data-index" ? "1" : null),
      get offsetHeight() {
        return offsetHeightSpy()
      },
    } as unknown as Element
    const instance = {
      options: {
        indexAttribute: "data-index",
        estimateSize: (idx: number) => (idx === 0 ? 32 : 44),
      },
    } as unknown as Parameters<typeof measureMemberListElement>[2]

    // Initial ref attach (entry === undefined): must NOT read offsetHeight
    expect(measureMemberListElement(element, undefined, instance)).toBe(44)
    expect(offsetHeightSpy).not.toHaveBeenCalled()

    // ResizeObserver delivery: uses borderBoxSize without reading offsetHeight
    const entry = {
      borderBoxSize: [{ blockSize: 51.6, inlineSize: 340 }],
    } as unknown as ResizeObserverEntry
    expect(measureMemberListElement(element, entry, instance)).toBe(52)
    expect(offsetHeightSpy).not.toHaveBeenCalled()

    // Zero borderBoxSize falls back to estimateSize without reading offsetHeight
    const zeroEntry = {
      borderBoxSize: [{ blockSize: 0, inlineSize: 340 }],
    } as unknown as ResizeObserverEntry
    expect(measureMemberListElement(element, zeroEntry, instance)).toBe(44)
    expect(offsetHeightSpy).not.toHaveBeenCalled()
  })

  it("observeMemberListRect relies on ResizeObserver without synchronous clientWidth/clientHeight reads on mount", () => {
    const clientReadSpy = vi.fn(() => 380)
    const scrollElement = {
      get clientWidth() { return clientReadSpy() },
      get clientHeight() { return clientReadSpy() },
    } as unknown as Element
    const cb = vi.fn()
    let observerCb: ResizeObserverCallback | null = null
    const disconnect = vi.fn()
    const observe = vi.fn()
    const OriginalResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) { observerCb = callback }
      observe = observe
      unobserve = vi.fn()
      disconnect = disconnect
    } as unknown as typeof ResizeObserver

    try {
      const cleanup = observeMemberListRect(
        { scrollElement, options: { initialRect: { width: 380, height: 720 } } } as unknown as Parameters<typeof observeMemberListRect>[0],
        cb,
      )
      expect(clientReadSpy).not.toHaveBeenCalled()
      expect(observe).toHaveBeenCalledWith(scrollElement, { box: "border-box" })
      expect(cb).not.toHaveBeenCalled()

      observerCb!(
        [{ borderBoxSize: [{ inlineSize: 380.2, blockSize: 640.4 }], contentRect: { width: 380, height: 640 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      )
      expect(cb).toHaveBeenCalledWith({ width: 380, height: 640 })

      observerCb!(
        [{ contentRect: { width: 360.4, height: 600.2 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      )
      expect(cb).toHaveBeenCalledWith({ width: 360, height: 600 })

      cleanup?.()
      expect(disconnect).toHaveBeenCalledOnce()

      // Fallback when ResizeObserver is unavailable
      // @ts-expect-error testing non-RO environment
      globalThis.ResizeObserver = undefined
      const fallbackCb = vi.fn()
      observeMemberListRect(
        { scrollElement, options: { initialRect: { width: 380, height: 720 } } } as unknown as Parameters<typeof observeMemberListRect>[0],
        fallbackCb,
      )
      expect(fallbackCb).toHaveBeenCalledWith({ width: 380, height: 720 })
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver
    }
  })

  it("scrollMemberListElement skips no-op mount scrollTo(0) while delegating real scrolls", () => {
    const scrollTo = vi.fn()
    const scrollElement = { scrollTo } as unknown as Element
    const mkInstance = (scrollOffset: number | null) =>
      ({ scrollElement, scrollOffset, options: { horizontal: false } }) as unknown as Parameters<typeof scrollMemberListElement>[2]

    scrollMemberListElement(0, {}, mkInstance(null))
    scrollMemberListElement(0, {}, mkInstance(0))
    expect(scrollTo).not.toHaveBeenCalled()

    scrollMemberListElement(0, {}, mkInstance(240))
    expect(scrollTo).toHaveBeenCalledTimes(1)

    scrollMemberListElement(120, {}, mkInstance(0))
    expect(scrollTo).toHaveBeenCalledTimes(2)
  })

  it("estimateMemberListItemSize avoids Frame-1 overlap for single-line and secondary-text member rows", () => {
    expect(estimateMemberListItemSize(undefined)).toBe(48)
    expect(
      estimateMemberListItemSize({
        kind: "header",
        label: "Admin",
        count: 1,
        key: "header:Admin",
        first: true,
      }),
    ).toBe(28)
    expect(
      estimateMemberListItemSize({
        kind: "header",
        label: "Online",
        count: 2,
        key: "header:Online",
        first: false,
      }),
    ).toBe(44)
    expect(estimateMemberListItemSize({ kind: "row", key: "row:m1", member: member("m1", "Alex") })).toBe(48)
    expect(
      estimateMemberListItemSize({
        kind: "row",
        key: "row:m2",
        member: { ...member("m2", "Bob"), sub: "In a meeting" },
      }),
    ).toBe(52)
    expect(
      estimateMemberListItemSize({
        kind: "row",
        key: "row:m3",
        member: { ...member("m3", "Cara"), statusEmoji: "🎯", statusText: "Focusing" },
      }),
    ).toBe(52)
  })

  it("keeps Technostalgia category-header styling wired to member-list-group-header", () => {
    const dir = path.dirname(fileURLToPath(import.meta.url))
    const css = fs.readFileSync(
      path.resolve(dir, "../../brand/technostalgia-community.css"),
      "utf8",
    )
    const matches = css.match(/\[data-slot="member-list-group-header"\]/g) ?? []
    expect(matches.length).toBeGreaterThanOrEqual(2)
    expect(css).not.toContain('h3[class~="mb-2"][class~="px-1"][class~="text-xs"]')
  })
})

import React, { useMemo } from "react"
import { describe, expect, it, vi } from "vitest"
import { renderCommunity } from "@/test/community-owner-harness"
import { CommunityRouteContext, type CommunityNavigationController } from "@/contexts/community/route-frame"
import { MobilePageBackContext } from "@/contexts/community/mobile-page-back"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import { MobilePage } from "./mobile-page"

vi.mock("@/lib/theme/theme-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/theme/theme-scope")>()),
  useThemeScope: () => ({ packId: "festive-lights", mode: "dark", source: "server" }),
}))

vi.mock("@/lib/theme/pack-decorations", () => ({
  useThemePackDecorations: (packId: string | null | undefined) => (
    packId
      ? {
          mainBackdrop: ({ mode }: { mode: string }) => (
            <div data-testid="mock-festive-lights-backdrop" data-mode={mode} />
          ),
        }
      : null
  ),
}))

function renderMobilePage(opts: { breakpoint: "mobile" | "desktop"; active?: boolean }) {
  const navigation: CommunityNavigationController = {
    publishedHref: "/c/channels/srv/ch",
    navigationPending: false,
    pendingHref: null,
    captureIntent: () => () => true,
    replace: vi.fn(),
    push: vi.fn(),
    pushImmediate: vi.fn(),
    resolveAndPush: vi.fn(async () => true),
    cancelPendingNavigation: vi.fn(),
  }
  const frame = { ...normalizeCommunityHref(navigation.publishedHref), revision: 0 }
  function Wrapper() {
    const registry = useMemo(() => ({ register: () => () => {} }), [])
    return (
      <CommunityRouteContext value={{ breakpoint: opts.breakpoint, navigation, frame, ownerDeleteRouteScope: undefined }}>
        <MobilePageBackContext value={registry}>
          <MobilePage parentPath="/c/channels/srv" active={opts.active ?? true}>
            <div data-testid="opaque-channel-surface" />
          </MobilePage>
        </MobilePageBackContext>
      </CommunityRouteContext>
    )
  }
  return renderCommunity(<Wrapper />)
}

describe("MobilePage theme MainBackdrop placement", () => {
  it("renders MainBackdrop AFTER children on active mobile pages so opaque channel surfaces cannot cover fairy lights", () => {
    const { container } = renderMobilePage({ breakpoint: "mobile", active: true })
    const surface = container.querySelector('[data-testid="opaque-channel-surface"]')
    const backdrop = container.querySelector('[data-slot="community-main-backdrop"]')
    expect(surface).not.toBeNull()
    expect(backdrop).not.toBeNull()
    expect(container.querySelectorAll('[data-testid="mock-festive-lights-backdrop"]')).toHaveLength(1)
    // Paint order regression guard: backdrop must follow the channel surface sibling.
    expect(Boolean(surface!.compareDocumentPosition(backdrop!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
  })

  it("omits MainBackdrop on desktop and inactive mobile pages to prevent duplicate SVG gradient IDs", () => {
    const desktop = renderMobilePage({ breakpoint: "desktop", active: true })
    expect(desktop.container.querySelector('[data-slot="community-main-backdrop"]')).toBeNull()

    const inactive = renderMobilePage({ breakpoint: "mobile", active: false })
    expect(inactive.container.querySelector('[data-slot="community-main-backdrop"]')).toBeNull()
  })
})

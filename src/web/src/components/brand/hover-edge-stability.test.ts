import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const webSrc = resolve(import.meta.dirname, "../..")

function readCss(relPath: string): string {
  return readFileSync(resolve(webSrc, relPath), "utf8")
}

describe("hover-edge stability CSS contracts", () => {
  it("lifts inner surfaces instead of moving interactive hit-boxes in card modules", () => {
    const artifactCss = readCss("components/community/messages/media/open-artifact-card.module.css")
    expect(artifactCss).toMatch(/\.card:hover:not\(:disabled\)\s+\.surface\s*\{[^}]*translateY\(-1px\)/)
    expect(artifactCss).not.toMatch(/\.card:hover(?::not\(:disabled\))?\s*\{[^}]*translateY\(/)

    const billingCss = readCss("components/community/billing/billing-plan.module.css")
    expect(billingCss).toMatch(/\.offerSlot:hover\s+\.studio/)
    expect(billingCss).toMatch(/\.offerSlot:hover\s+\.house/)
    expect(billingCss).not.toMatch(/\.studio:hover\s*\{[^}]*translateY\(/)
    expect(billingCss).not.toMatch(/\.house:hover\s*\{[^}]*translateY\(/)

    const pricingCss = readCss("app/pricing/pricing.module.css")
    expect(pricingCss).toMatch(/\.freePlan:hover\s+\.freeCard[\s\S]*?\{[^}]*translateY\(-4px\)/)
    expect(pricingCss).not.toMatch(/\.freePlan:hover\s*\{[^}]*translateY\(/)
    expect(pricingCss).toMatch(/\.housePlan:hover::after\s*\{[^}]*bottom:\s*-5px/)
  })

  it("provides stationary bottom hit-aprons for self-translating hover targets", () => {
    const technostalgiaCss = readCss("components/brand/technostalgia-community.css")
    expect(technostalgiaCss).toMatch(/\.alook-tn\s+\[data-shell\]\s*\{[^}]*overflow:\s*visible\s*!important/)
    expect(technostalgiaCss).toMatch(/\.alook-tn\s+\[data-shell\]:hover::after\s*\{[^}]*bottom:\s*-2px/)
    expect(technostalgiaCss).toMatch(/data-slot="message-header-identity"[^\n]*:hover::before\s*\{[^}]*bottom:\s*-2px/)
    const keycapHoverApron = technostalgiaCss.match(/\.alook-tn\s+:where\(([^)]+)\):where\(:not\([^)]+\)\):hover::after\s*\{([^}]*)\}/)
    expect(keycapHoverApron).not.toBeNull()
    expect(keycapHoverApron![1]).toContain("[data-channel-header-icon]")
    expect(keycapHoverApron![1]).toContain('[data-slot="empty-state-icon"]')
    expect(keycapHoverApron![2]).toMatch(/bottom:\s*-2px/)
    expect(keycapHoverApron![2]).toMatch(/height:\s*3px/)

    const galleryCss = readCss("components/home/landing-feature-gallery.module.css")
    expect(galleryCss).toMatch(/\.runtimeBadgeLink:hover::after\s*\{[^}]*bottom:\s*-2px/)

    const landingCss = readCss("components/home/landing-page.module.css")
    expect(landingCss).toMatch(/\.closingAction:hover::after\s*\{[^}]*bottom:\s*-3px/)
    expect(landingCss).toMatch(/\.footerSocials\s+a:hover::after\s*\{[^}]*bottom:\s*-3px/)
  })

  it("unifies object-icon keycaps with fine-pointer hover, light/dark :active, disabled/skeleton guards, and shell anti-double-travel", () => {
    const communityCss = readCss("components/brand/technostalgia-community.css")

    // Standalone empty-state-icon must never require an [data-slot="empty-state"] ancestor for :active
    expect(communityCss).not.toMatch(/\[data-slot="empty-state"\]\s+\[data-slot="empty-state-icon"\]:active/)

    const standardKeycaps = [
      '[data-slot="empty-state-icon"]',
      '[data-slot="message-list-hero-icon"]',
      '[class~="size-12"][class~="rounded-full"][class~="bg-muted/60"]',
      '[class~="size-10"][class~="rounded-xl"][class~="bg-secondary"]',
      '[class~="size-14"][class~="rounded-full"][class~="bg-muted"]',
      '[data-slot="work-empty-icon"]',
      '[data-slot="work-turn-avatar"]',
      '[data-slot="work-live-avatar"]',
    ]

    // Unified Light :active (standard 2.5px var(--tn-key-depth)) + disabled/skeleton exclusions
    const stdActiveMatch = communityCss.match(/\.alook-tn\s+:where\(([\s\S]*?)\):where\(:not\(:disabled,\s*\[aria-disabled="true"\],\s*\[data-disabled\],\s*\[data-slot="skeleton"\]\)\):active\s*\{([^}]*)\}/)
    expect(stdActiveMatch).not.toBeNull()
    for (const sel of standardKeycaps) {
      expect(stdActiveMatch![1]).toContain(sel)
    }
    expect(stdActiveMatch![2]).toContain("translate: none;")
    expect(stdActiveMatch![2]).toContain("transform: translateY(var(--tn-key-depth));")

    // Compact [data-channel-header-icon] :active (1.5px) + disabled/skeleton exclusions
    expect(communityCss).toMatch(
      /\.alook-tn\s+:where\(\[data-channel-header-icon\]\):where\(:not\(:disabled,\s*\[aria-disabled="true"\],\s*\[data-disabled\],\s*\[data-slot="skeleton"\]\)\):active\s*\{[^}]*transform:\s*translateY\(1\.5px\)/,
    )

    // Unified Dark :active shadow collapse covering both standard and compact tiers
    const darkActiveMatch = communityCss.match(/:is\(\.alook-tn\[data-tn-mode="dark"\][^\n]*\)\s+:where\(([^)]+)\):where\(:not\(:disabled,\s*\[aria-disabled="true"\],\s*\[data-disabled\],\s*\[data-slot="skeleton"\]\)\):active\s*\{([^}]*)\}/)
    expect(darkActiveMatch).not.toBeNull()
    for (const sel of [...standardKeycaps, "[data-channel-header-icon]"]) {
      expect(darkActiveMatch![1]).toContain(sel)
    }
    expect(darkActiveMatch![2]).toContain("inset 0 1.5px 4px rgb(0 0 0 / 70%)")

    // [data-shell]:active excludes active inner object keycaps so pressing card icons never double-travels (+4px)
    const shellActiveRules = [...communityCss.matchAll(/\[data-shell\]:active:not\(:has\(([^)]+)\)\)/g)]
    expect(shellActiveRules.length).toBe(2)
    for (const [, excluded] of shellActiveRules) {
      expect(excluded).toContain('[data-slot="empty-state-icon"]:active')
      expect(excluded).toContain('[class~="size-10"][class~="rounded-xl"][class~="bg-secondary"]:active')
      expect(excluded).toContain('[data-slot="work-empty-icon"]:active')
      expect(excluded).toContain('[data-slot="work-turn-avatar"]:active')
      expect(excluded).toContain('[data-slot="work-live-avatar"]:active')
    }

    // Reduced motion keeps :is(...) specificity (not :where) so it beats (0,2,0) base rules like [data-shell] & switch-thumb
    const reducedMotionMatch = communityCss.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.alook-tn\s+:is\(([^)]+)\)\s*\{\s*transition:\s*none;/)
    expect(reducedMotionMatch).not.toBeNull()
    for (const sel of ['[data-slot="switch-thumb"]', '[data-slot="radio-group-item"]', '[data-slot="checkbox"]', "[data-shell]", '[data-slot="empty-state-icon"]', "[data-channel-header-icon]"]) {
      expect(reducedMotionMatch![1]).toContain(sel)
    }

    // ComposerSendButton inner fill + glyph press travel and Dark :active recessed shadow
    expect(communityCss).toMatch(
      /community-composer-send[^\n]*:active\s*>\s*\[data-slot="composer-send-fill"\]\s*\{[^}]*transform:\s*translateY\(1\.5px\)\s*scale\(0\.96\)/,
    )
    expect(communityCss).toMatch(
      /community-composer-send[^\n]*:active\s*>\s*\.community-composer-send-glyph\s*\{[^}]*transform:\s*translateY\(1\.5px\)/,
    )
    expect(communityCss).toMatch(
      /\[data-tn-mode="dark"\][^\n]*community-composer-send[^\n]*:active\s*>\s*\[data-slot="composer-send-fill"\][\s\S]*?inset 0 2px 5px rgb\(0 0 0 \/ 68%\)/,
    )
  })

  it("preserves Shipmas hero tilt & shadow collapse and equips <kbd> / QuickSwitcher keycaps with :active press", () => {
    const shipmasCss = readCss("components/brand/shipmas.module.css")
    expect(shipmasCss).toMatch(
      /\.theme\s+:is\(\[data-channel-header-icon\][^\n]*\[data-slot="message-list-hero-icon"\][^\n]*\):hover::after\s*\{[^}]*inset-inline:\s*-3px;[^}]*bottom:\s*-4px;[^}]*height:\s*5px;/,
    )
    expect(shipmasCss).toMatch(
      /\.theme\s+\[data-slot="message-list-hero-icon"\]:not\(\[data-slot="skeleton"\]\):hover\s*\{[^}]*transform:\s*rotate\(-2\.5deg\)\s*translateY\(-1px\)/,
    )
    expect(shipmasCss).toMatch(
      /\.theme\s+\[data-slot="message-list-hero-icon"\]:not\(\[data-slot="skeleton"\]\):active\s*\{[^}]*transform:\s*rotate\(-2\.5deg\)\s*translate\(2px,\s*2px\)[^}]*box-shadow:\s*0 0 0 var\(--shipmas-vermilion\)\s*!important/,
    )
    expect(shipmasCss).toMatch(
      /\.theme\s+\[data-channel-header-icon\]:not\(\[data-slot="skeleton"\],\s*:disabled,\s*\[aria-disabled="true"\],\s*\[data-disabled\]\):active\s*\{[^}]*transform:\s*translate\(2px,\s*2px\)[^}]*box-shadow:\s*0 0 0 var\(--shipmas-vermilion\)\s*!important/,
    )
    expect(shipmasCss).toMatch(
      /\.theme\s+\[data-slot="dialog-close"\]\[data-slot="dialog-close"\]:not\(:disabled,\s*\[aria-disabled="true"\],\s*\[data-disabled\]\):active\s*\{[^}]*transform:\s*translate\(2px,\s*2px\)[^}]*box-shadow:\s*0 0 0 var\(--shipmas-vermilion\)/,
    )

    const baseCss = readCss("components/brand/technostalgia.css")
    expect(baseCss).toMatch(
      /\[data-variant="default"\]:not\(\[data-slot="badge"\],\s*:disabled,\s*\[aria-disabled="true"\],\s*\[data-disabled\]\):active/,
    )
    // Baseline button press & transition rules must exclude object-icon keycaps so <button data-slot="work-empty-icon"> never loses to 1px / box-shadow transition
    const baselineActive = baseCss.match(/\.alook-tn\s+:is\(button,[^\n]+?\):not\(([^)]+)\):active\s*\{\s*transform:\s*translateY\(1px\);/)
    expect(baselineActive).not.toBeNull()
    const baselineTransition = baseCss.match(/\.alook-tn\s+:is\(button,[^\n]+?\):not\(([^)]+)\)\s*\{\s*transition-property:/)
    expect(baselineTransition).not.toBeNull()
    for (const sel of ['[data-slot="work-empty-icon"]', '[data-slot="empty-state-icon"]', "[data-channel-header-icon]"]) {
      expect(baselineActive![1]).toContain(sel)
      expect(baselineTransition![1]).toContain(sel)
    }
    expect(baselineActive![1]).toContain('[data-slot="server-rail-home"]')
    expect(baseCss).toMatch(
      /\.alook-tn\s+\[data-slot="kbd"\]:active\s*\{[^}]*transform:\s*translateY\(2px\)[^}]*box-shadow:\s*0 0 0 var\(--tn-plastic-side\)/,
    )

    const communityCss = readCss("components/brand/technostalgia-community.css")
    expect(communityCss).toMatch(/\[data-slot="server-rail-home"\][^\n]*>\s*div::after\s*\{[\s\S]*?pointer-events:\s*none/)
    expect(communityCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\[data-slot="server-rail-home"\][^\n]*>\s*div\s*\{\s*transition:\s*none;/)

    const quickSwitcherCss = readCss("components/community/shell/quick-switcher-dialog.module.css")
    expect(quickSwitcherCss).toMatch(/\.keycap:hover::after\s*\{[^}]*bottom:\s*-2px/)
    expect(quickSwitcherCss).toMatch(/\.keycap:active\s*\{[^}]*transform:\s*translateY\(2px\)/)
    expect(quickSwitcherCss).toMatch(/:global\(\.dark\)\s+\.keycap:active\s*\{[^}]*0 0 0 rgb\(78 106 210 \/ 48%\)/)
  })
})

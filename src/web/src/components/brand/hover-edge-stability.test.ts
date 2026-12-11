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
    expect(technostalgiaCss).toMatch(/data-channel-header-icon[^\n]*:hover::after\s*\{[^}]*bottom:\s*-2px/)
    expect(technostalgiaCss).toMatch(/data-slot="message-header-identity"[^\n]*:hover::before\s*\{[^}]*bottom:\s*-2px/)
    expect(technostalgiaCss).toMatch(/\.alook-tn\s+\[data-slot="empty-state-icon"\]:hover::after\s*\{[^}]*bottom:\s*-2px/)

    const galleryCss = readCss("components/home/landing-feature-gallery.module.css")
    expect(galleryCss).toMatch(/\.runtimeBadgeLink:hover::after\s*\{[^}]*bottom:\s*-2px/)

    const landingCss = readCss("components/home/landing-page.module.css")
    expect(landingCss).toMatch(/\.closingAction:hover::after\s*\{[^}]*bottom:\s*-3px/)
    expect(landingCss).toMatch(/\.footerSocials\s+a:hover::after\s*\{[^}]*bottom:\s*-3px/)
  })
})

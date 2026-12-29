import rawContractInput0 from "../../app/privacy/page.tsx?raw"
import rawContractInput1 from "../community/settings/user-settings.tsx?raw"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import PrivacyPage, { metadata } from "@/app/privacy/page"

import {
  PRIVACY_POLICY,
  PrivacyPolicyContent,
} from "./privacy-policy-content"

describe("shared Privacy policy", () => {
  it("preserves the shared policy and identifies the implementation date", () => {
    const html = renderToStaticMarkup(createElement(PrivacyPolicyContent))

    expect(html).toContain(`data-privacy-policy="${PRIVACY_POLICY.lastUpdated}"`)
    expect(html).toContain(`Last updated: ${PRIVACY_POLICY.lastUpdated}`)
    expect(PRIVACY_POLICY.lastUpdated).toBe("November 24, 2026")
    expect(html).toContain("Interpretation and Definitions")
    expect(html).toContain("Collecting and Using Your Personal Data")
    expect(html).toContain("Your Data Rights")
    expect(html).toContain("support@alook.ai")
    expect(html).not.toContain("durable background job")
    expect(html).toContain("even without analytics cookies")
    expect(html).toContain("mandatory, redacted client error and crash diagnostics")
    expect(html).toContain("not linked to user accounts or advertising")
    expect(html).toContain("ad click identifiers and a registration conversion signal")
    expect(html).toContain("180 days")
    expect(html).toContain("optional analytics and Google Ads conversion measurement by default")
    expect(html).toContain("Google Analytics still receives signals without analytics cookies")
    expect(html).not.toContain("keeps Google Tag Manager and")
    expect(html).not.toContain("collected only after")
  })

  it("places analytics preferences after the policy content only when enabled", () => {
    const html = renderToStaticMarkup(createElement(PrivacyPolicyContent, { showAnalyticsChoices: true }))

    expect(html.indexOf("Measurement choices")).toBeGreaterThan(html.indexOf("Contact Us"))
    expect(html).toContain('<div class="mt-12"><section id="analytics-choices"')
    expect(html).toContain("using the preference control on the")
    expect(html).toContain('href="/privacy#analytics-choices"')
    expect(html).toContain("Choose Only necessary to prevent optional analytics cookies and turn off Google Ads conversion measurement")
    expect(renderToStaticMarkup(createElement(PrivacyPolicyContent))).not.toContain("Measurement choices")
  })

  it("is the body source for both public and Settings entry points", () => {
    const publicPage = rawContractInput0
    const userSettings = rawContractInput1

    for (const source of [publicPage, userSettings]) {
      expect(source).toContain("PrivacyPolicyContent")
      expect(source).not.toContain("iframe")
    }
    expect(publicPage).toContain("PRIVACY_POLICY.title")
    expect(renderToStaticMarkup(createElement(PrivacyPage))).toContain(PRIVACY_POLICY.title)
    expect(metadata.openGraph).toMatchObject({
      type: "website",
      url: "https://alook.ai/privacy",
      title: `${PRIVACY_POLICY.title} — Alook`,
      images: expect.any(Array),
    })
  })
})

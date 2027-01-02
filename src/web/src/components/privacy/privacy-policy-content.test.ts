import { legal_privacy_short_description } from "#paraglide/messages/legal_privacy_short_description"
import { legal_privacy_title } from "#paraglide/messages/legal_privacy_title"
import { setLocale } from "#paraglide/runtime"
import rawContractInput0 from "../../app/privacy/page.tsx?raw"
import rawContractInput1 from "../community/settings/user-settings.tsx?raw"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it } from "vitest"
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
    expect(PRIVACY_POLICY.lastUpdated).toBe("December 30, 2026")
    expect(html).toContain("Interpretation and Definitions")
    expect(html).toContain("MEMODB PTE. LTD. (operating Alook)")
    expect(html).toContain("Collecting and Using Your Personal Data")
    expect(html).toContain("Your Data Rights")
    expect(html).toContain("support@alook.ai")
    expect(html).toContain("security@alook.ai")
    expect(html).toContain('href="/dpa"')
    expect(html).toContain("run directly on Your own device under Your own accounts and API keys")
    expect(html).not.toContain("We share data with third-party AI model providers")
    expect(html).not.toContain("including processing and delivering AI agent tasks on your behalf")
    expect(html).not.toContain("Agent workspaces are isolated per user.")
    expect(html).toContain("Google Analytics (loaded via Google Tag Manager) and Ahrefs Web Analytics")
    expect(html).not.toMatch(/hotjar/i)
    expect(html).toContain("Legal Bases for Processing (GDPR Art. 6)")
    expect(html).toContain("only cookieless consent-mode aggregate signals remain")
    expect(html).toContain("Apple Push Notification service (APNs) or Google Firebase Cloud Messaging (FCM)")
    expect(html).toContain("redacted subscription purchase events")
    expect(html).toContain("Delete your Alook account")
    expect(html).not.toContain("Delete your Alook AI account")
    expect(html).toContain("Commission Implementing Decision (EU) 2021/914")
    expect(html).toContain("lodge a complaint with Your local supervisory authority")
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
    expect(html).toContain("Google Workspace and Gmail API Data")
    expect(html).toContain("Google API Services User Data Policy")
    expect(html).toContain(
      "https://developers.google.com/terms/api-services-user-data-policy"
        + "#additional_requirements_for_specific_api_scopes",
    )
    expect(html).toContain("Limited Use requirements")
    expect(html).toContain("train generalized AI or machine learning models")
    expect(html).toContain("stored encrypted exclusively on Your own device")
    expect(html).toContain("Full email bodies stay on Your machine")
    expect(html).toContain("bounded trigger delivery metadata, truncated send-approval previews")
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

  it("evaluates PRIVACY_POLICY fields dynamically without freezing on initial locale", () => {
    setLocale("zh-CN")
    expect(PRIVACY_POLICY.title).toBe(legal_privacy_title())
    expect(PRIVACY_POLICY.description).toBe(legal_privacy_short_description())
    expect(PRIVACY_POLICY.title).not.toBe("Privacy Policy")
    const zhHtml = renderToStaticMarkup(createElement(PrivacyPolicyContent))
    expect(zhHtml).not.toContain("</a>.")
    expect(zhHtml).toContain("</a>。") // cjk-fixture

    setLocale("ko")
    const koHtml = renderToStaticMarkup(createElement(PrivacyPolicyContent))
    expect(koHtml).not.toContain("을(를)") // cjk-fixture
    expect(koHtml).toContain("</a>을 ") // cjk-fixture
  })

  afterEach(() => {
    setLocale("en")
  })
})

import { legal_dpa_a3_cf_location } from "#paraglide/messages/legal_dpa_a3_cf_location"
import { legal_dpa_heading } from "#paraglide/messages/legal_dpa_heading"
import { legal_dpa_title } from "#paraglide/messages/legal_dpa_title"
import { setLocale } from "#paraglide/runtime"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import DpaLayout from "@/app/dpa/layout"
import DpaPage, { metadata } from "@/app/dpa/page"
import { AUTHORIZED_SUB_PROCESSORS, DATA_PROCESSING_ADDENDUM } from "@/lib/dpa"
import { DpaContent } from "./dpa-content"
import { DpaRichText } from "./dpa-annexes"

describe("Alook Data Processing Addendum (DPA)", () => {
  it("renders mandatory legal clauses, entity metadata, SCCs, annexes, and sub-processors", () => {
    const body = renderToStaticMarkup(createElement(DpaContent))
    const page = renderToStaticMarkup(createElement(DpaPage))

    expect(page).toContain(body)
    expect(page).toContain(DATA_PROCESSING_ADDENDUM.heading)
    expect(body).toContain(`data-dpa-version="${DATA_PROCESSING_ADDENDUM.version}"`)
    expect(body).toContain(`data-dpa-updated="${DATA_PROCESSING_ADDENDUM.lastUpdated}"`)
    expect(body).toContain("December 30, 2026")
    expect(body).toContain("MEMODB PTE. LTD.")
    expect(body).toContain("202539757K")
    expect(body).toContain("101 Thomson Road, #28-03A, United Square, Singapore 307591")
    expect(body).toContain('href="mailto:security@alook.ai"')
    expect(body).toContain("Jianbai Ye")
    expect(body).toContain("Director")

    // Core legal frameworks and clauses
    expect(body).toContain("Commission Implementing Decision (EU) 2021/914 of 4 June 2021")
    expect(body).toContain("Module Two (Transfer controller to processor)")
    expect(body).toContain("laws of Ireland")
    expect(body).toContain("courts of Ireland")
    expect(body).toContain("UK Addendum")
    expect(body).toContain("Swiss FADP")
    expect(body).toContain("48 hours")
    expect(body).toContain("30 days")
    expect(body).toContain("14 days")
    expect(body).toContain("does not sell Customer Personal Data")
    expect(body).toContain("train artificial intelligence or machine learning models")

    // Annexes I-III, Sub-processors, and Execution Block
    expect(body).toContain("Annex I — Details of Processing and Data Transfer")
    expect(body).toContain("Annex II — Technical and Organizational Security Measures (TOMs)")
    expect(body).toContain("Annex III — List of Authorized Sub-processors")
    expect(body).toContain("Cloudflare, Inc.")
    expect(body).toContain("Resend, Inc.")
    expect(body).toContain("Stripe, Inc.")
    expect(body).toContain("Stripe Payments Europe, Ltd.")
    expect(body).toContain("Execution Block (Optional — For Customers Requiring a Countersigned Copy)")
    expect(body).toContain("[Event / Server Name]")
    expect(body).toContain("[YYYY-MM-DD or N/A]")
  })

  it("includes required jump anchors and enforces zero divider lines", () => {
    const body = renderToStaticMarkup(createElement(DpaContent))

    for (const anchor of ["sub-processors", "annex-i", "annex-ii", "annex-iii", "execution"]) {
      expect(body).toContain(`id="${anchor}"`)
      expect(body).toContain(`href="#${anchor}"`)
    }

    expect(body).not.toMatch(/hotjar/i)
    expect(body).not.toContain("___________________________")
    expect(body).toContain('aria-label="Signature line"')
    expect(body).not.toMatch(/<hr\b/i)
    expect(body).not.toMatch(/\bborder(?:-[tb])?\b/)
    expect(body).not.toMatch(/\bdivide-[xy]\b/)
    expect(body).not.toContain('data-slot="separator"')
  })

  it("wraps /dpa in PublicLayout with a single main landmark, simple footer, and canonical metadata", () => {
    const framed = renderToStaticMarkup(DpaLayout({ children: createElement(DpaPage) }))
    expect(framed.match(/<main\b/g)).toHaveLength(1)
    expect(framed).toContain("<article")
    expect(framed).toContain("<nav")
    expect(framed).toContain("<footer")
    expect(framed).toContain("MEMODB PTE. LTD.")
    expect(framed).toContain(DATA_PROCESSING_ADDENDUM.heading)
    expect(metadata.alternates).toMatchObject({ canonical: "https://alook.ai/dpa" })
    expect(metadata.openGraph).toMatchObject({
      type: "website",
      url: "https://alook.ai/dpa",
      title: `${DATA_PROCESSING_ADDENDUM.title} — Alook`,
      images: expect.any(Array),
    })
  })

  it("uses descriptive anchor text on every link with zero bare HTTP(S) URLs (Lighthouse link-text SEO)", () => {
    const framed = renderToStaticMarkup(DpaLayout({ children: createElement(DpaPage) }))
    const anchors = [...framed.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].map(([, href, inner]) => ({
      href,
      text: inner.replace(/<[^>]+>/g, "").trim(),
    }))

    expect(anchors.length).toBeGreaterThan(0)
    const bareUrlAnchors = anchors.filter(({ text }) => /^https?:\/\//i.test(text))
    expect(bareUrlAnchors).toEqual([])
    expect(anchors).toEqual(expect.arrayContaining([
      { href: "/terms", text: "Terms of Service" },
      { href: "/privacy", text: "Privacy Policy" },
      { href: "/dpa", text: "Data Processing Addendum" },
      {
        href: "https://eur-lex.europa.eu/eli/dec_impl/2021/914/oj",
        text: "EU SCCs Decision 2021/914",
      },
    ]))
  })

  it("supports zh-CN full-width colons, Chinese definition leads, annex links, and max-w-prose meta alignment", () => {
    const body = renderToStaticMarkup(createElement(DpaContent))
    expect(body).toContain("max-w-prose rounded-xl bg-muted/40")

    const defHtml = renderToStaticMarkup(
      createElement(DpaRichText, {
        lead: "def",
        text: "\u300c\u5ba2\u6237\u4e2a\u4eba\u6570\u636e\u300d\u6307 Alook \u5904\u7406\u7684\u6570\u636e\uff0c\u8be6\u89c1\u9644\u4ef6\u4e00\u3002",
      }),
    )
    expect(defHtml).toContain("<strong>\u300c\u5ba2\u6237\u4e2a\u4eba\u6570\u636e\u300d</strong>")
    expect(defHtml).toContain('href="#annex-i"')
    expect(defHtml).toContain("<strong>\u9644\u4ef6\u4e00</strong>")

    setLocale("zh-CN", { reload: false })
    try {
      expect(DATA_PROCESSING_ADDENDUM.title).toBe(legal_dpa_title())
      expect(DATA_PROCESSING_ADDENDUM.heading).toBe(legal_dpa_heading())
      expect(AUTHORIZED_SUB_PROCESSORS[0]!.location).toBe(legal_dpa_a3_cf_location())
      const zhBody = renderToStaticMarkup(createElement(DpaContent))
      expect(zhBody).toContain("\u540d\u79f0\uff1a")
      expect(zhBody).toContain("\u89d2\u8272\uff1a")
      expect(zhBody).toContain("\u90ae\u7bb1\uff1a")
      expect(zhBody).not.toContain("\u59d3\u540d:")
      expect(zhBody).not.toContain("\u540d\u79f0:")
      expect(zhBody).not.toContain("\u89d2\u8272:")
      expect(zhBody).not.toContain("\u90ae\u7bb1:")
    } finally {
      setLocale("en", { reload: false })
    }

    const colonHtml = renderToStaticMarkup(
      createElement(DpaRichText, {
        lead: "colon",
        text: "\u8d26\u6237\u4fe1\u606f\uff1a\u8be6\u89c1\u9644\u4ef6\u4e8c\u4e0e\u9644\u4ef6\u4e09\u3002",
      }),
    )
    expect(colonHtml).toContain("<strong>\u8d26\u6237\u4fe1\u606f\uff1a</strong>")
    expect(colonHtml).toContain('href="#annex-ii"')
    expect(colonHtml).toContain('href="#annex-iii"')
  })

  it("renders inline annex links, 9/9 s2 bolded definitions, and token-scaled UEN across ja, ko, and zh-TW", () => {
    const enBody = renderToStaticMarkup(createElement(DpaContent))
    expect(enBody).toContain('class="font-mono text-sm"')

    try {
      setLocale("ja", { reload: false })
      const jaBody = renderToStaticMarkup(createElement(DpaContent))
      const jaAnnexLinks = (jaBody.match(/href="#annex-(?:i|ii|iii)"/g) ?? []).length
      expect(jaAnnexLinks).toBeGreaterThanOrEqual(15)
      // cjk-fixture: ja s2 definition lead bolding
      expect(jaBody).toContain("<strong>「適用データ保護法」</strong>")

      setLocale("ko", { reload: false })
      const koBody = renderToStaticMarkup(createElement(DpaContent))
      const koAnnexLinks = (koBody.match(/href="#annex-(?:i|ii|iii)"/g) ?? []).length
      expect(koAnnexLinks).toBeGreaterThanOrEqual(16)
      // cjk-fixture: ko s2 definition lead bolding
      expect(koBody).toContain("<strong>&quot;관련 개인정보 보호법&quot;</strong>")

      setLocale("zh-TW", { reload: false })
      const twBody = renderToStaticMarkup(createElement(DpaContent))
      expect(twBody).toContain("<strong>「適用資料保護法」</strong>係指") // cjk-fixture
      expect(twBody).not.toContain("<strong>「適用資料保護法」係</strong>") // cjk-fixture
    } finally {
      setLocale("en", { reload: false })
    }

    const endSentence = renderToStaticMarkup(
      createElement(DpaRichText, { text: "See Annex I. Also Annex II. Exclude Annex I.A." }),
    )
    expect(endSentence).toContain('href="#annex-i"')
    expect(endSentence).toContain('href="#annex-ii"')
    expect(endSentence).toContain("Exclude Annex I.A.")
  })
})

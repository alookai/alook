import { legal_terms_last_updated } from "#paraglide/messages/legal_terms_last_updated"
import { legal_terms_title } from "#paraglide/messages/legal_terms_title"
import { setLocale } from "#paraglide/runtime"
import rawContractInput0 from "../community/settings/user-settings.tsx?raw"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import TermsPage, { metadata } from "@/app/terms/page"
import { TERMS_OF_SERVICE } from "@/lib/terms"
import { TermsContent } from "./terms-content"


describe("Terms of Service", () => {
  it("renders public terms with the shared body, company, limited rights and independent privacy link", () => {
    const body = renderToStaticMarkup(createElement(TermsContent))
    const page = renderToStaticMarkup(createElement(TermsPage))
    expect(page).toContain(body)
    expect(body).toContain(`data-terms-version="${TERMS_OF_SERVICE.version}"`)
    expect(body).toContain("MEMODB PTE. LTD.")
    expect(body).toContain('href="mailto:support@alook.ai"')
    expect(body).toContain("You keep your rights")
    expect(body).toContain("does not give")
    expect(body).toContain("use it to train models")
    expect(body).toContain("retroactively")
    expect(body).toContain('href="/privacy"')
    expect(body).toContain("does not enable optional analytics")
    expect(body).not.toContain("governing law")
    expect(body).not.toContain("report button")
  })

  it("uses the same content in its own Settings tab and keeps public sharing metadata canonical", () => {
    const settings = rawContractInput0
    expect(settings).toMatch(/\{\s*value: "terms",\s*label: legal_terms_title\(\),/)
    expect(settings).toContain('<SettingsShellPanel value="terms">')
    expect(settings).toContain("<TermsContent />")
    expect(settings).toContain("<PrivacyPolicyContent />")
    expect(metadata.alternates).toMatchObject({ canonical: "https://alook.ai/terms" })
    expect(metadata.openGraph).toMatchObject({ url: "https://alook.ai/terms", title: `${TERMS_OF_SERVICE.title} — Alook` })
  })

  it("evaluates TERMS_OF_SERVICE fields dynamically without freezing on initial locale", () => {
    setLocale("zh-CN")
    expect(TERMS_OF_SERVICE.title).toBe(legal_terms_title())
    expect(TERMS_OF_SERVICE.lastUpdated).toBe(legal_terms_last_updated())
    expect(TERMS_OF_SERVICE.title).not.toBe("Terms of Service")
  })

  afterEach(() => {
    setLocale("en")
  })
})

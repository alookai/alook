import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/components/privacy/privacy-policy-content", () => ({ PRIVACY_POLICY: { title: "Privacy Policy" }, PrivacyPolicyContent: () => null }))
vi.mock("@/components/dpa/dpa-content", () => ({ DpaContent: () => null }))

import { metadata as contact } from "@/app/contact/page"
import { metadata as dpa } from "@/app/dpa/page"
import { metadata as privacy } from "@/app/privacy/page"

const SITE = "https://alook.ai"

describe("audit warning repairs", () => {
  it.each([
    [contact, "/contact"],
    [privacy, "/privacy"],
    [dpa, "/dpa"],
  ] as const)("aligns a public page's complete sharing data with its canonical", (metadata, path) => {
    expect(metadata.alternates?.canonical).toBe(SITE + path)
    expect(metadata.openGraph).toMatchObject({ type: "website", url: SITE + path, description: metadata.description, images: expect.any(Array) })
    expect(metadata.twitter).toMatchObject({ card: "summary_large_image", description: metadata.description, images: expect.any(Array) })
    expect(metadata.description!.length).toBeGreaterThanOrEqual(100)
  })

  it("permanently redirects retired /templates routes to /usecases", () => {
    const redirects = readFileSync(path.resolve(import.meta.dirname, "../../../public/_redirects"), "utf8")
    expect(redirects).toContain("/templates /usecases 301")
    expect(redirects).toContain("/templates/* /usecases 301")
  })
})

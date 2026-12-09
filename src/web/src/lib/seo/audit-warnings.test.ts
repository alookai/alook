import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/session", () => ({ getSession: () => { throw new Error("Public documents must not wait for an account session") } }))
vi.mock("@/components/privacy/privacy-policy-content", () => ({ PRIVACY_POLICY: { title: "Privacy Policy" }, PrivacyPolicyContent: () => null }))
vi.mock("@serwist/turbopack", () => ({ withSerwist: <T,>(config: T) => config }))
vi.mock("@opennextjs/cloudflare", () => ({ initOpenNextCloudflareForDev: () => {} }))

import { metadata as contact } from "@/app/contact/page"
import { metadata as privacy } from "@/app/privacy/page"
import nextConfig from "../../../next.config"

const SITE = "https://alook.ai"

describe("audit warning repairs", () => {
  it.each([[contact, "/contact"], [privacy, "/privacy"]] as const)("aligns a public page's complete sharing data with its canonical", (metadata, path) => {
    expect(metadata.alternates?.canonical).toBe(SITE + path)
    expect(metadata.openGraph).toMatchObject({ type: "website", url: SITE + path, description: metadata.description, images: expect.any(Array) })
    expect(metadata.twitter).toMatchObject({ card: "summary_large_image", description: metadata.description, images: expect.any(Array) })
    expect(metadata.description!.length).toBeGreaterThanOrEqual(100)
  })

  it("permanently redirects retired /templates routes to /usecases", async () => {
    const redirects = await nextConfig.redirects?.()
    expect(redirects).toEqual(expect.arrayContaining([
      { source: "/templates", destination: "/usecases", statusCode: 301 },
      { source: "/templates/:path*", destination: "/usecases", statusCode: 301 },
    ]))
  })
})

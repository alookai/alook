import { describe, expect, it } from "vitest"
import { BRAND_DESCRIPTION, BRAND_TITLE } from "../brand-copy"
import {
  SITE_OG_IMAGE_URL,
  SITE_URL,
  siteMetadata,
  siteStructuredData,
  siteViewport,
} from "./site-metadata"

describe("canonical site metadata", () => {
  it("keeps the shared main and Blog shell defaults in one contract", () => {
    expect(SITE_URL).toBe("https://teams.ameyacloud.workers.dev")
    expect(SITE_OG_IMAGE_URL).toMatch(/^\/social\/readme-card-[a-f0-9]{12}\.png$/)
    expect(siteMetadata.metadataBase).toEqual(new URL(SITE_URL))
    expect(siteMetadata.title).toMatchObject({ default: BRAND_TITLE, template: "%s — AmeyaTeams" })
    expect(siteMetadata.description).toBe(BRAND_DESCRIPTION)
    expect(siteMetadata.alternates).toMatchObject({
      canonical: SITE_URL,
      types: { "text/markdown": "/llms.txt" },
    })
    expect(siteStructuredData.find((entry) => entry["@type"] === "WebApplication")).not.toHaveProperty("slogan")
    expect(siteStructuredData.find((entry) => entry["@type"] === "Organization")).toHaveProperty("slogan")
    expect(siteViewport).toMatchObject({ width: "device-width", maximumScale: 1 })
    expect(siteStructuredData.map((entry) => entry["@type"])).toEqual([
      "WebApplication",
      "Organization",
    ])
  })
})

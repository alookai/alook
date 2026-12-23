import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"
import { extractPngIcon, makeReadmeBadge } from "../../generate-readme-badges.mjs"

describe("generate-readme-badges", () => {
  it("the checked-in Alook Join badge matches its favicon source", async () => {
    const favicon = await readFile(new URL("../../../src/web/src/app/favicon.ico", import.meta.url))
    const checkedInBadge = await readFile(
      new URL("../../../assets/readme/alook-join.svg", import.meta.url),
      "utf8",
    )
    const generatedBadge = makeReadmeBadge(favicon)
    const embeddedLogo = generatedBadge.match(/data:image\/png;base64,([^"]+)/)?.[1]

    expect(generatedBadge).toBe(checkedInBadge)
    expect(generatedBadge).toMatch(/width="89" height="20"/)
    expect(generatedBadge).toMatch(/aria-label="Alook: Join"/)
    expect(embeddedLogo).toBeTruthy()
    expect(Buffer.from(embeddedLogo!, "base64")).toEqual(extractPngIcon(favicon))
  })
})

import { describe, expect, it } from "vitest"
import { parseRef } from "./cli-contract"
import { isLocalClonesRef, isLocalRef } from "./local-clones-ref"
import { LOCAL_CLONES_CHANNEL, LOCAL_SERVER } from "./ref-constants"

const LOCAL_REF_PREFIX_RE = /^\/+\.local(?:\/|#|$)/i

function referenceIsLocalRef(rawRef: string): boolean {
  const trimmed = rawRef.trim()
  if (LOCAL_REF_PREFIX_RE.test(trimmed)) return true
  try {
    return parseRef(trimmed).server === LOCAL_SERVER
  } catch {
    return false
  }
}

function referenceIsLocalClonesRef(rawRef: string): boolean {
  try {
    const parsed = parseRef(rawRef.trim())
    return parsed.server === LOCAL_SERVER && parsed.channel === LOCAL_CLONES_CHANNEL
  } catch {
    return false
  }
}

describe("zero-dependency local-clones-ref parity with parseRef", () => {
  const cases = [
    "/.local/clones",
    "  /.local/clones  ",
    "/.local/clones#1",
    "/.local/clones#0",
    "/.local/clones#",
    "/.local/clones#abc",
    "/.local/clones/#1",
    "/.local/clones/#1#2",
    "/.local/clones/##5",
    "/.local/clones/#5#",
    "/.local/clones/#1#2#3",
    "/.local/clones/#abc",
    "/.local/clones/extra",
    "/.local/clones/#1/extra",
    "/.local/other",
    "/.local",
    "/.local#1",
    "//.local/clones",
    "/.LOCAL/clones",
    "/.dm/alice#1234",
    "/.group/grp_1",
    "/Server#1234/clones",
    "clones",
    "",
  ]

  it("matches parseRef-based isLocalRef and isLocalClonesRef across all edge cases", () => {
    for (const sample of cases) {
      expect(isLocalRef(sample), `isLocalRef(${JSON.stringify(sample)})`).toBe(referenceIsLocalRef(sample))
      expect(isLocalClonesRef(sample), `isLocalClonesRef(${JSON.stringify(sample)})`).toBe(referenceIsLocalClonesRef(sample))
    }
  })
})

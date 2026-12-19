import { describe, expect, it } from "vitest"
import { parseAuditLogPayload } from "./bot-lifecycle"

describe("parseAuditLogPayload", () => {
  it("returns null for Object.prototype property names instead of throwing", () => {
    for (const kind of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
      expect(parseAuditLogPayload(kind, "{}")).toBeNull()
    }
  })

  it("returns null for unknown kinds, invalid JSON, or schema mismatches", () => {
    expect(parseAuditLogPayload("unknown_kind", "{}")).toBeNull()
    expect(parseAuditLogPayload("text", "{not-json")).toBeNull()
    expect(parseAuditLogPayload("text", JSON.stringify({ text: "" }))).toBeNull()
  })

  it("parses valid payloads for known kinds", () => {
    const payload = { text: "hello", truncated: false, chars: 5 }
    expect(parseAuditLogPayload("text", JSON.stringify(payload))).toEqual(payload)

    const memPayload = {
      memoryChanged: true,
      addedLines: 2,
      removedLines: 0,
      piiFiltered: true,
      experiences: [{ path: "experiences/ci.md", op: "modified" }],
    }
    expect(parseAuditLogPayload("memory_updated", JSON.stringify(memPayload))).toEqual(memPayload)
    expect(parseAuditLogPayload("memory_updated", JSON.stringify({ memoryChanged: "yes" }))).toBeNull()
  })
})

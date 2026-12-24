import { describe, expect, it } from "vitest"
import { assertNever } from "./assert-never"

describe("assertNever", () => {
  it("throws a descriptive error with or without context when reached at runtime", () => {
    expect(() => assertNever("unexpected" as never)).toThrow(
      "Unexpected exhaustive value (unexpected)",
    )
    expect(() => assertNever("bogus" as never, "schedule.outcome")).toThrow(
      "Unexpected exhaustive value (schedule.outcome: bogus)",
    )
  })
})

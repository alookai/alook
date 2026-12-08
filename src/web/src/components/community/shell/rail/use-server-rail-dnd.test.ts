import { describe, expect, it } from "vitest"
import type { RailState } from "@/lib/community/navigation/server-rail-model"
import { railInstructionAt } from "./use-server-rail-dnd"

const railState: RailState = {
  serverIds: ["s1", "s2", "s3", "s4", "sf1", "sf2"],
  folderIds: ["f1"],
  folders: { f1: ["sf1", "sf2"] },
  expanded: ["f1"],
  topOrder: [
    { kind: "server", id: "s1" },
    { kind: "server", id: "s2" },
    { kind: "server", id: "s3" },
    { kind: "server", id: "s4" },
    { kind: "folder", id: "f1" },
  ],
}

describe("railInstructionAt", () => {
  it("resolves top-level combine and reorder zones deterministically without prior state", () => {
    expect(railInstructionAt(railState, { kind: "server", id: "s1" }, { kind: "server", id: "s3" }, 0.1)?.operation)
      .toBe("reorder-before")
    expect(railInstructionAt(railState, { kind: "server", id: "s1" }, { kind: "server", id: "s3" }, 0.5)?.operation)
      .toBe("combine")
    expect(railInstructionAt(railState, { kind: "server", id: "s1" }, { kind: "server", id: "s3" }, 0.9)?.operation)
      .toBe("reorder-after")
  })

  it("applies boundary deadband hysteresis when previousOperation is provided", () => {
    // Near 0.25 boundary between reorder-before and combine
    expect(railInstructionAt(railState, { kind: "server", id: "s1" }, { kind: "server", id: "s3" }, 0.28, "reorder-before")?.operation)
      .toBe("reorder-before")
    expect(railInstructionAt(railState, { kind: "server", id: "s1" }, { kind: "server", id: "s3" }, 0.22, "combine")?.operation)
      .toBe("combine")
    expect(railInstructionAt(railState, { kind: "server", id: "s1" }, { kind: "server", id: "s3" }, 0.35, "reorder-before")?.operation)
      .toBe("combine")

    // Near 0.75 boundary between combine and reorder-after
    expect(railInstructionAt(railState, { kind: "server", id: "s1" }, { kind: "server", id: "s3" }, 0.72, "reorder-after")?.operation)
      .toBe("reorder-after")
    expect(railInstructionAt(railState, { kind: "server", id: "s1" }, { kind: "server", id: "s3" }, 0.78, "combine")?.operation)
      .toBe("combine")

    // Near 0.5 midpoint inside a folder
    expect(railInstructionAt(railState, { kind: "server", id: "s1" }, { kind: "server", id: "sf1" }, 0.53, "reorder-before")?.operation)
      .toBe("reorder-before")
    expect(railInstructionAt(railState, { kind: "server", id: "s1" }, { kind: "server", id: "sf1" }, 0.47, "reorder-after")?.operation)
      .toBe("reorder-after")
  })
})

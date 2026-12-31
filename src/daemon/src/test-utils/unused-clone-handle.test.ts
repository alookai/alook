import { describe, expect, it } from "vitest";
import { CLONE_HANDLE_RE, extractMentionTargets } from "../clones/jsonl-log.js";
import { pickUnusedCloneHandle } from "./unused-clone-handle.js";

describe("pickUnusedCloneHandle", () => {
  it("picks #9999 by default matching CLONE_HANDLE_RE and extractMentionTargets", () => {
    const handle = pickUnusedCloneHandle("  @Elwira#8700  ", []);
    expect(handle).toBe("Elwira#8700#9999");
    expect(CLONE_HANDLE_RE.test(handle)).toBe(true);
    const mentions = extractMentionTargets(`ping @${handle} now`);
    expect(mentions.handlesLower.has(handle.toLowerCase())).toBe(true);
  });

  it("skips excluded handles case-insensitively with or without leading @", () => {
    expect(
      pickUnusedCloneHandle("Elwira#8700", ["elwira#8700#9999"]),
    ).toBe("Elwira#8700#9998");
    expect(
      pickUnusedCloneHandle("Elwira#8700", [
        "@ELWIRA#8700#9999",
        "  elwira#8700#9998 ",
      ]),
    ).toBe("Elwira#8700#9997");
    expect(pickUnusedCloneHandle("Elwira#8700")).toBe("Elwira#8700#9999");
  });

  it("throws explicitly when all 10,000 clone handle suffixes are excluded", () => {
    const allExcluded: string[] = [];
    for (let n = 0; n <= 9999; n += 1) {
      allExcluded.push(`Elwira#8700#${String(n).padStart(4, "0")}`);
    }
    expect(() => pickUnusedCloneHandle("Elwira#8700", allExcluded)).toThrow(
      /No unused clone handle suffix available/,
    );
  });
});

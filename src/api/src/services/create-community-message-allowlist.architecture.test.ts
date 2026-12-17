import { describe, it, expect } from "vitest"
import { readdirSync, readFileSync } from "fs"
import { join, relative, sep } from "path"

/**
 * ③ shrink-gate (route/disc trunk — flat-tree deletion). `createCommunityMessage`
 * is the single write funnel; every caller must be an INTENDED door. This test
 * enumerates the actual direct callers across `src/api/src` and asserts the set
 * equals a hand-maintained allowlist — a NEW caller (e.g. a re-added flat verb,
 * or a route that should have folded into the canonical door) fails the test
 * until it's consciously added here.
 *
 * Paths are relative to `src/api`. `src/services/message-create.ts` is excluded
 * because it DEFINES `createCommunityMessage` (and its internal system-message
 * wrapper `postChannelSystemMessage`).
 */
const ALLOWLIST = [
  // First-run onboarding placeholder.
  "src/routes/servers/preferences-and-setup.ts",
  // Canonical owner send door for work_thread channels (generic message doors reject work_thread).
  "src/routes/work/threads-send.ts",
  // Automation invite thread/message creation.
  "src/services/automation-invite.ts",
  // Shared canonical sender used by the Automation message doors.
  "src/services/automation-message.ts",
  // Owner-only third-party bot DM system log mirrored into owner↔bot DM.
  "src/services/bot-dm-system-event.ts",
  // Atomic-by-compensation "message+thread" primitive.
  "src/services/create-channels.ts",
  // Group DM lifecycle system messages (created, invited, renamed, left/kicked/handoff).
  "src/services/group-dm.ts",
  // Shared canonical sender used by the bot message doors.
  "src/services/message-send-bot.ts",
  // Shared canonical sender used by the human message doors.
  "src/services/message-send.ts",
  // Work-thread owner-action audit system receipts emitted inside actor.workThreadId.
  "src/services/work-thread-system-event.ts",
].sort()

function walk(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".next") continue
      walk(full, acc)
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      acc.push(full)
    }
  }
  return acc
}

describe("createCommunityMessage caller allowlist (③ shrink-gate)", () => {
  it("only the intended doors in src/api call createCommunityMessage — no flat-verb / bypass caller", () => {
    const srcRoot = join(__dirname, "..")
    const files = walk(srcRoot)
    const callers: string[] = []
    for (const file of files) {
      const repoRelativePath = `src/${relative(srcRoot, file).split(sep).join("/")}`
      if (repoRelativePath === "src/services/message-create.ts") continue
      const src = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "")
      if (/\bcreateCommunityMessage\(/.test(src)) {
        callers.push(repoRelativePath)
      }
    }
    expect(callers.sort()).toEqual(ALLOWLIST)
  })
})

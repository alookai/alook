import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const COMMUNITY_COMPONENTS_DIR = path.join(SRC_ROOT, "components/community")
const DISMISS_HOOK_PATH = path.join(SRC_ROOT, "hooks/community/use-inbox-outside-dismiss.ts")

/**
 * Non-interactive `document.body` portals that can never receive clicks or block
 * Inbox outside-dismiss (e.g., pointer-events-none drag ghosts).
 */
const NON_INTERACTIVE_BODY_PORTAL_ALLOWLIST = new Set([
  "src/components/community/dnd-drag-preview.tsx",
])

function listProductionFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...listProductionFiles(fullPath))
      continue
    }
    if (!/\.(ts|tsx)$/.test(entry.name)) continue
    if (/\.(test|spec|stories)\.(ts|tsx)$/.test(entry.name)) continue
    results.push(fullPath)
  }
  return results
}

function extractExemptSlots(source: string): Set<string> {
  const blockMatch = source.match(/const PORTALED_CHILD_OVERLAY_CONTENT_SELECTOR = \[([\s\S]*?)\]\.join\(/)
  expect(blockMatch, "PORTALED_CHILD_OVERLAY_CONTENT_SELECTOR must exist in use-inbox-outside-dismiss.ts").not.toBeNull()
  const slots = new Set<string>()
  for (const match of blockMatch![1]!.matchAll(/\[data-slot=['"]([^'"]+)['"]\]/g)) {
    slots.add(match[1]!)
  }
  return slots
}

function extractCreatePortalCalls(source: string): Array<{ nodeArg: string; containerArg: string }> {
  const calls: Array<{ nodeArg: string; containerArg: string }> = []
  const marker = "createPortal("
  let searchFrom = 0
  while (true) {
    const start = source.indexOf(marker, searchFrom)
    if (start === -1) break
    let index = start + marker.length
    let parenDepth = 1
    let braceDepth = 0
    let bracketDepth = 0
    let topLevelComma = -1
    let quote: "'" | '"' | "`" | null = null
    while (index < source.length && parenDepth > 0) {
      const ch = source[index]!
      if (quote) {
        if (ch === "\\") {
          index += 2
          continue
        }
        if (ch === quote) quote = null
      } else {
        if (ch === "'" || ch === '"' || ch === "`") quote = ch
        else if (ch === "(") parenDepth += 1
        else if (ch === ")") parenDepth -= 1
        else if (ch === "{") braceDepth += 1
        else if (ch === "}") braceDepth -= 1
        else if (ch === "[") bracketDepth += 1
        else if (ch === "]") bracketDepth -= 1
        else if (ch === "," && parenDepth === 1 && braceDepth === 0 && bracketDepth === 0 && topLevelComma === -1) {
          topLevelComma = index
        }
      }
      index += 1
    }
    if (parenDepth === 0 && topLevelComma !== -1) {
      calls.push({
        nodeArg: source.slice(start + marker.length, topLevelComma),
        containerArg: source.slice(topLevelComma + 1, index - 1).trim(),
      })
    }
    searchFrom = index
  }
  return calls
}

describe("Inbox portaled overlay outside-dismiss contract", () => {
  it("exempts every interactive document.body createPortal in community components via a registered data-slot", () => {
    const dismissSource = readFileSync(DISMISS_HOOK_PATH, "utf8")
    const exemptSlots = extractExemptSlots(dismissSource)
    expect(exemptSlots.size).toBeGreaterThan(0)

    const violations: string[] = []
    for (const filePath of listProductionFiles(COMMUNITY_COMPONENTS_DIR)) {
      const source = readFileSync(filePath, "utf8")
      if (!source.includes("createPortal(")) continue
      const relPath = `src/${path.relative(SRC_ROOT, filePath).replaceAll("\\", "/")}`
      if (NON_INTERACTIVE_BODY_PORTAL_ALLOWLIST.has(relPath)) continue

      let bodyPortalCount = 0
      for (const { nodeArg, containerArg } of extractCreatePortalCalls(source)) {
        if (!/\bdocument\.body\b/.test(containerArg)) continue
        bodyPortalCount += 1
        const declaredSlots = Array.from(nodeArg.matchAll(/data-slot=["']([^"']+)["']/g)).map((m) => m[1]!)
        const matched = declaredSlots.some((slot) => exemptSlots.has(slot))
        if (!matched) {
          violations.push(
            `${relPath} (portal #${bodyPortalCount}): declares slots [${declaredSlots.join(", ") || "none"}], none registered in PORTALED_CHILD_OVERLAY_CONTENT_SELECTOR`,
          )
        }
      }
    }

    expect(violations).toEqual([])
  })
})

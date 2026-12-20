import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { parseTs, parseTsFixture, SRC_ROOT, walkProductionTs } from "./ts-scan-utils"

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))

interface BannedPhraseRule {
  readonly label: string
  readonly pattern: RegExp
  readonly scopePrefix?: string
}

const GLOBAL_WEB_BANNED_PHRASES: readonly BannedPhraseRule[] = [
  { label: "clones in usage copy", pattern: /\b(?:bots and clones|and its clones|including clones)\b/i },
  { label: "daemon in user-facing copy", pattern: /\b(?:updated daemon|running the alook daemon|through the Alook daemon|into the Alook daemon|Alook[’']s daemon)\b/i },
  { label: "Low CLI quota", pattern: /\b(?:Low CLI quota|CLIs under 5%)\b/i },
  { label: "connector in machine UI", pattern: /\b(?:Connector update available|Updating connectors|Connector update needs attention|Update the connector|Update connector on)\b/i },
  { label: "protocol turn/ack jargon", pattern: /\b(?:Steer active turn|Turn ended before ack|Failed to stop turn|Failed to steer turn|Duplicate delivery conflict)\b/i },
  { label: "legacy connector/nap audit copy", pattern: /\b(?:Stop accepted by connector|the bot napped)\b/i },
  { label: "internal main session label", pattern: /\bWorking in the main session\b/i },
  { label: "webhook backend jargon", pattern: /\b(?:Storm coalescing|Disable coalescing|Payload rules|Filtered · payload)\b/i },
  { label: "quota snapshot jargon", pattern: /\bNo quota snapshot\b/i },
  { label: "CLI barrier on public pages", pattern: /\bno CLI needed to join\b/i },
  { label: "raw alook CLI in audit summary", pattern: /\balook (?:inbox pull|message send|channel history|message property)\b/i, scopePrefix: "lib/community/bots/audit-event-summary.ts" },
  { label: "removed onboarding internals", pattern: /(?:context 0%|~\/\.alook\/agent)/i, scopePrefix: "components/community/onboarding-tiles/" },
]

const DESKTOP_RUST_TARGETS = [
  "src/desktop/src-tauri/src/daemon_pair_guard.rs",
  "src/desktop/src-tauri/src/daemon_commands.rs",
  "src/desktop/src-tauri/src/daemon_local_machines.rs",
  "src/desktop/src-tauri/src/updater.rs",
] as const

const DESKTOP_RUST_BANNED_PHRASES: readonly BannedPhraseRule[] = [
  { label: "Confirm Alook Daemon Pairing", pattern: /\b(?:Confirm Alook Daemon Pairing|Pair Daemon|Pair and start a new daemon)\b/i },
  { label: "raw daemon start error", pattern: /\b(?:The daemon couldn't start|The daemon didn't start|The daemon process exited|Daemon pairing cancelled|A daemon pairing request|A daemon operation is already)\b/i },
  { label: "raw updater error interpolation", pattern: /Alook couldn[’']t (?:check for updates|install the update)[^"]*\{error\}/i },
]

const WEB_SCAN_TARGETS = [
  "components/community",
  "components/home",
  "components/download",
  "hooks/community",
  "lib/community",
  "lib/agents.ts",
] as const

function collectWebTargetFiles(): string[] {
  const files: string[] = []
  for (const target of WEB_SCAN_TARGETS) {
    const full = path.join(SRC_ROOT, target)
    if (!existsSync(full)) throw new Error(`Missing user-concept copy target: ${target}`)
    if (statSync(full).isFile()) {
      files.push(target)
    } else {
      walkProductionTs(full, files)
    }
  }
  return files.sort()
}

function collectAstTextSpans(sf: ts.SourceFile): Array<{ text: string; line: number }> {
  const spans: Array<{ text: string; line: number }> = []
  const push = (node: ts.Node, raw: string): void => {
    const text = raw.replace(/\s+/g, " ").trim()
    if (!text) return
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
    spans.push({ text, line })
  }

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      push(node, node.text)
      return
    }
    if (ts.isTemplateExpression(node)) {
      const combined = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" ")
      push(node, combined)
    } else if (ts.isJsxText(node)) {
      push(node, node.text)
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return spans
}

export function findWebUserConceptViolations(relativeFile: string, sf: ts.SourceFile): string[] {
  const spans = collectAstTextSpans(sf)
  const violations: string[] = []
  for (const span of spans) {
    for (const rule of GLOBAL_WEB_BANNED_PHRASES) {
      if (rule.scopePrefix && !relativeFile.startsWith(rule.scopePrefix)) continue
      if (rule.pattern.test(span.text)) {
        violations.push(`${relativeFile}:${span.line} [${rule.label}] "${span.text.slice(0, 120)}"`)
      }
    }
  }
  return violations
}

function extractRustProductionStringLiterals(source: string): Array<{ text: string; line: number }> {
  const testModIdx = source.search(/#\[cfg\([^)]*test[^)]*\)\]\s*mod\s+tests\b/)
  const prod = testModIdx >= 0 ? source.slice(0, testModIdx) : source
  const out: Array<{ text: string; line: number }> = []
  let line = 1
  let i = 0
  while (i < prod.length) {
    const ch = prod[i]!
    const next = prod[i + 1]
    if (ch === "\n") {
      line += 1
      i += 1
      continue
    }
    if (ch === "/" && next === "/") {
      while (i < prod.length && prod[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < prod.length && !(prod[i] === "*" && prod[i + 1] === "/")) {
        if (prod[i] === "\n") line += 1
        i += 1
      }
      i += 2
      continue
    }
    if (ch === "\"") {
      const startLine = line
      i += 1
      let buf = ""
      while (i < prod.length && prod[i] !== "\"") {
        if (prod[i] === "\\") {
          buf += prod[i]! + (prod[i + 1] ?? "")
          if (prod[i + 1] === "\n") line += 1
          i += 2
          continue
        }
        if (prod[i] === "\n") line += 1
        buf += prod[i]!
        i += 1
      }
      i += 1
      out.push({ text: buf, line: startLine })
      continue
    }
    i += 1
  }
  return out
}

describe("user-concept copy anti-regression contract", () => {
  it("flags leaked internal terms in AST text literals while ignoring comments", () => {
    const sf = parseTsFixture(
      `
        // bots and clones and Low CLI quota in a comment are ignored
        export function Demo() {
          return <p>Connector update available for bots and clones</p>
        }
      `,
      "fixture.tsx",
    )
    const hits = findWebUserConceptViolations("components/community/demo.tsx", sf)
    expect(hits).toHaveLength(2)
    expect(hits.some((h) => h.includes("clones in usage copy"))).toBe(true)
    expect(hits.some((h) => h.includes("connector in machine UI"))).toBe(true)
  })

  it("keeps internal daemon, clone, turn, CLI, and connector jargon out of Web UI and public pages", () => {
    const violations: string[] = []
    for (const rel of collectWebTargetFiles()) {
      violations.push(...findWebUserConceptViolations(rel, parseTs(rel)))
    }
    expect(violations).toEqual([])
  })

  it("keeps daemon pairing jargon and raw updater error interpolation out of Desktop Rust UI dialogs", () => {
    const violations: string[] = []
    for (const rel of DESKTOP_RUST_TARGETS) {
      const full = path.join(REPO_ROOT, rel)
      const source = readFileSync(full, "utf8")
      for (const literal of extractRustProductionStringLiterals(source)) {
        for (const rule of DESKTOP_RUST_BANNED_PHRASES) {
          if (rule.pattern.test(literal.text)) {
            violations.push(`${rel}:${literal.line} [${rule.label}] "${literal.text.slice(0, 120)}"`)
          }
        }
      }
    }
    expect(violations).toEqual([])
  })
})

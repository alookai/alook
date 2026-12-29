import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { parseTsFixture, walkProductionTs } from "./ts-scan-utils"

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))

interface BannedPhraseRule {
  readonly label: string
  readonly pattern: RegExp
  readonly scopePrefix?: string
}

const GLOBAL_USER_FACING_BANNED_PHRASES: readonly BannedPhraseRule[] = [
  { label: "clones in usage copy", pattern: /\b(?:bots and clones|and its clones|including clones)\b/i },
  { label: "daemon in user-facing copy", pattern: /\b(?:updated daemon|running the alook daemon|through the Alook daemon|into the Alook daemon|Alook[’']s daemon)\b/i },
  { label: "Low CLI quota", pattern: /\b(?:Low CLI quota|CLIs under 5%)\b/i },
  { label: "connector in machine UI", pattern: /\b(?:Connector update available|Updating connectors|Connector update needs attention|Update the connector|Update connector on)\b/i },
  { label: "protocol turn/ack jargon", pattern: /\b(?:Steer active turn|Turn ended before ack|Failed to stop turn|Failed to steer turn|Duplicate delivery conflict)\b/i },
  { label: "legacy connector/nap audit copy", pattern: /\b(?:Stop accepted by connector|the bot napped)\b/i },
  { label: "internal main session label", pattern: /\bWorking in the main session\b/i },
  { label: "webhook backend jargon", pattern: /\b(?:Storm coalescing|Disable coalescing|Payload rules|Filtered · payload)\b/i },
  { label: "quota snapshot jargon", pattern: /\bNo quota snapshot\b/i },
  { label: "CLI barrier on public pages", pattern: /\bno (?:IDE or )?CLI needed to join\b/i },
  { label: "inaccurate local privacy filter scrub wording", pattern: /\blocal (?:privacy|PII) filters?\s+scrub\b/i },
  { label: "raw alook CLI in audit summary", pattern: /\balook (?:inbox pull|message send|channel history|message property)\b/i, scopePrefix: "src/web/src/lib/community/bots/audit-event-summary.ts" },
  { label: "removed onboarding internals", pattern: /(?:context 0%|~\/\.alook\/agent)/i, scopePrefix: "src/web/src/components/community/onboarding-tiles/" },
]

const DESKTOP_RUST_TARGETS = [
  "src/desktop/src-tauri/src/daemon_pair_guard.rs",
  "src/desktop/src-tauri/src/daemon_commands.rs",
  "src/desktop/src-tauri/src/daemon_coordinator.rs",
  "src/desktop/src-tauri/src/daemon_local_machines.rs",
  "src/desktop/src-tauri/src/updater.rs",
] as const

const DESKTOP_RUST_BANNED_PHRASES: readonly BannedPhraseRule[] = [
  { label: "Confirm Alook Daemon Pairing", pattern: /\b(?:Confirm Alook Daemon Pairing|Pair Daemon|Pair and start a new daemon)\b/i },
  { label: "raw daemon start error", pattern: /\b(?:The daemon couldn't start|The daemon didn't start|The daemon process exited|Daemon pairing cancelled|A daemon pairing request|A daemon operation is already)\b/i },
  { label: "raw updater error interpolation", pattern: /Alook couldn[’']t (?:check for updates|install the update)[^"]*\{error\}/i },
]

const USER_FACING_TS_TARGETS = [
  "src/shared/src/community",
  "src/web/src/app",
  "src/web/src/components/community",
  "src/web/src/components/home",
  "src/web/src/components/download",
  "src/web/src/hooks/community",
  "src/web/src/lib/community",
  "src/web/src/lib/agents.ts",
] as const

const USER_FACING_JSON_TARGETS = [
  { rel: "src/web/messages/en.json", required: true },
  { rel: "src/web/messages/seo-guides.json", required: false },
] as const

export function findJsonUserConceptViolations(relativeFile: string, rawJson: string): string[] {
  const parsed: unknown = JSON.parse(rawJson)
  const violations: string[] = []
  const visit = (value: unknown, keyPath: string): void => {
    if (typeof value === "string") {
      if (keyPath === "$schema") return
      const normalized = value.replace(/\s+/g, " ").trim()
      if (!normalized) return
      for (const rule of GLOBAL_USER_FACING_BANNED_PHRASES) {
        if (rule.scopePrefix && !relativeFile.startsWith(rule.scopePrefix)) continue
        if (rule.pattern.test(normalized)) {
          violations.push(`${relativeFile}::${keyPath} [${rule.label}] "${normalized.slice(0, 120)}"`)
        }
      }
      return
    }
    if (Array.isArray(value)) {
      value.forEach((item, idx) => visit(item, `${keyPath}[${idx}]`))
      return
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        visit(v, keyPath ? `${keyPath}.${k}` : k)
      }
    }
  }
  visit(parsed, "")
  return violations
}

export function collectUserFacingTsFiles(): string[] {
  const files: string[] = []
  for (const target of USER_FACING_TS_TARGETS) {
    const full = path.join(REPO_ROOT, target)
    if (!existsSync(full)) throw new Error(`Missing user-concept copy target: ${target}`)
    if (statSync(full).isFile()) {
      files.push(target)
    } else {
      walkProductionTs(full, files, REPO_ROOT)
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
    for (const rule of GLOBAL_USER_FACING_BANNED_PHRASES) {
      if (rule.scopePrefix && !relativeFile.startsWith(rule.scopePrefix)) continue
      if (rule.pattern.test(span.text)) {
        violations.push(`${relativeFile}:${span.line} [${rule.label}] "${span.text.slice(0, 120)}"`)
      }
    }
  }
  return violations
}

function isRustIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch)
}

export function extractRustProductionStringLiterals(source: string): Array<{ text: string; line: number }> {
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

    // Line comment
    if (ch === "/" && next === "/") {
      while (i < prod.length && prod[i] !== "\n") i += 1
      continue
    }

    // Nested block comment
    if (ch === "/" && next === "*") {
      let depth = 1
      i += 2
      while (i < prod.length && depth > 0) {
        if (prod[i] === "\n") {
          line += 1
          i += 1
        } else if (prod[i] === "/" && prod[i + 1] === "*") {
          depth += 1
          i += 2
        } else if (prod[i] === "*" && prod[i + 1] === "/") {
          depth -= 1
          i += 2
        } else {
          i += 1
        }
      }
      continue
    }

    // Raw string literals: r"...", r#"..."#, br#"..."#, cr#"..."#
    const prev = i > 0 ? prod[i - 1] : undefined
    if (
      !isRustIdentChar(prev)
      && (ch === "r" || ((ch === "b" || ch === "c") && next === "r"))
    ) {
      const rPos = ch === "r" ? i : i + 1
      let j = rPos + 1
      while (j < prod.length && prod[j] === "#") j += 1
      const hashCount = j - (rPos + 1)
      if (prod[j] === "\"") {
        const startLine = line
        j += 1
        let buf = ""
        while (j < prod.length) {
          if (prod[j] === "\"") {
            let k = 0
            while (k < hashCount && prod[j + 1 + k] === "#") k += 1
            if (k === hashCount) {
              j += 1 + hashCount
              break
            }
          }
          if (prod[j] === "\n") line += 1
          buf += prod[j]!
          j += 1
        }
        out.push({ text: buf, line: startLine })
        i = j
        continue
      }
    }

    // Char / byte char literals (e.g. '"', '\'', '\u{22}', b'"') without breaking lifetimes ('a, 'static)
    if (ch === "'") {
      if (next === "\\") {
        let j = i + 2
        if (j < prod.length) j += 1 // skip escaped char
        while (j < prod.length && prod[j] !== "'" && prod[j] !== "\n") j += 1
        if (prod[j] === "'") {
          i = j + 1
          continue
        }
      } else if (next !== undefined && next !== "'" && next !== "\n" && prod[i + 2] === "'") {
        i += 3
        continue
      }
      i += 1
      continue
    }

    // Standard / byte / C string literals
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
    const hits = findWebUserConceptViolations("src/web/src/components/community/demo.tsx", sf)
    expect(hits).toHaveLength(2)
    expect(hits.some((h) => h.includes("clones in usage copy"))).toBe(true)
    expect(hits.some((h) => h.includes("connector in machine UI"))).toBe(true)
  })

  it("scans expected files across src/shared/src/community and src/web/src/app", () => {
    const files = collectUserFacingTsFiles()
    expect(files).toContain("src/shared/src/community/bot-error-card.ts")
    expect(files).toContain("src/shared/src/community/bot-memory-update.ts")
    expect(files).toContain("src/web/src/app/download/page.tsx")
    expect(files).toContain("src/web/src/lib/agents.ts")
  })

  it("lexes Rust char literals, lifetimes, and raw strings accurately without quote desync", () => {
    const literals = extractRustProductionStringLiterals(`
      fn sample<'a>(input: &'a str) -> (&'a str, &'static str, &'static str) {
        let quote_char = '"';
        let escaped_quote = '\\'';
        let byte_quote = b'"';
        let after_char = "Confirm Alook Daemon Pairing";
        let raw_plain = r"plain raw string";
        let raw_hash = r#"raw with "inner quotes" and Pair Daemon"#;
        let raw_double = r##"raw with "# inside"##;
        let raw_bytes = br#"byte raw "text""#;
        /* nested /* comment with "fake string" */ still comment */
        (after_char, raw_plain, raw_hash)
      }
      #[cfg(test)]
      mod tests {
        const IGNORED: &str = "Confirm Alook Daemon Pairing";
      }
    `)
    expect(literals.map((entry) => entry.text)).toEqual([
      "Confirm Alook Daemon Pairing",
      "plain raw string",
      "raw with \"inner quotes\" and Pair Daemon",
      "raw with \"# inside",
      "byte raw \"text\"",
    ])
  })

  it("flags leaked internal terms in messages JSON catalogs while passing clean user-facing copy", () => {
    const badJson = JSON.stringify({
      $schema: "https://inlang.com/schema/inlang-message-format",
      bad_connector: "Connector update available for bots and clones",
      bad_scrub: "Local privacy filters scrub passwords",
    })
    const hits = findJsonUserConceptViolations("src/web/messages/en.json", badJson)
    expect(hits).toHaveLength(3)
    expect(hits.some((h) => h.includes("clones in usage copy"))).toBe(true)
    expect(hits.some((h) => h.includes("connector in machine UI"))).toBe(true)
    expect(hits.some((h) => h.includes("inaccurate local privacy filter scrub wording"))).toBe(true)

    const cleanJson = JSON.stringify({
      $schema: "https://inlang.com/schema/inlang-message-format",
      good_copy: "Local privacy filters block passwords before replies leave your computer.",
    })
    expect(findJsonUserConceptViolations("src/web/messages/en.json", cleanJson)).toEqual([])
  })

  it("keeps internal daemon, clone, turn, CLI, and connector jargon out of Web UI, shared community, public pages, and messages JSON", () => {
    const violations: string[] = []
    for (const rel of collectUserFacingTsFiles()) {
      const full = path.join(REPO_ROOT, rel)
      const sf = parseTsFixture(readFileSync(full, "utf8"), full)
      violations.push(...findWebUserConceptViolations(rel, sf))
    }
    for (const target of USER_FACING_JSON_TARGETS) {
      const full = path.join(REPO_ROOT, target.rel)
      if (!existsSync(full)) {
        if (target.required) throw new Error(`Missing required user-concept JSON catalog: ${target.rel}`)
        continue
      }
      violations.push(...findJsonUserConceptViolations(target.rel, readFileSync(full, "utf8")))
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

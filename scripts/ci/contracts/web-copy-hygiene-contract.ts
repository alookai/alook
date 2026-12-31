import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import {
  TEST_FILE_RE,
  compareCodePoint,
  lineOf,
  scriptKindFor,
  unwrap,
  walkRepoFiles,
} from "./ast-scan-helpers"

export interface HardcodedCopyRatchet {
  schemaVersion: number
  policy: string
  maxHardcodedByFile: Record<string, number>
}

export interface HardcodedCopyCounts {
  base: number
  blindSpot: number
  total: number
}

export interface WebCopyHygieneReport {
  scannedTsxCount: number
  scannedMessageKeyCount: number
  usedMessageKeyCount: number
  hardcodedCountsByFile: Record<string, number>
  baseHardcodedCountsByFile: Record<string, number>
  blindSpotHardcodedCountsByFile: Record<string, number>
  violations: string[]
}

const PARAGLIDE_MESSAGES_SPECIFIER = "#paraglide/messages"
const PARAGLIDE_MESSAGE_MODULE_PREFIX = "#paraglide/messages/"
const ENGLISH_HOMOGRAPH_ALLOWLIST: ReadonlySet<string> = new Set([
  // Genuine English homographs whose zh-CN translations must remain distinct:
  "common_action_share", // verb "Share" vs tools_cost_usage_col_share (percentage share)
  "tools_cost_usage_col_share",
  "common_label_name", // entity "Name" vs legal_privacy_personal_item_name (person full name)
  "legal_privacy_personal_item_name",
  "common_label_new", // NewDivider unread-message marker vs community_social_friends_new_tab (new friends tab)
  "community_social_friends_new_tab",
  "community_bots_activity_scheduled", // scheduled jobs vs pricing_action_scheduled (plan change)
  "pricing_action_scheduled",
  "community_machines_accounts_agents_aria", // aria label vs pricing_limit_agents_suffix (unit)
  "pricing_limit_agents_suffix",
])
const EXPECTED_SCHEMA_URL = "https://inlang.com/schema/inlang-message-format"
const MESSAGE_KEY_RE =
  /^(?:brand|common|nav|errors|seo|auth|home|pricing|download|security|contact|legal|agents|campaign|changelog|tools|community_(?:shell|messages|channels|bots|settings|machines|social|pages|schedule|billing|onboarding|members))_[a-z0-9]+(?:_[a-z0-9]+)*$/
const ACTION_KEY_RE = /_(?:btn|action|cta)_(?!.*(?:prompt|help|named))/
const MAX_ACTION_LABEL_CHARS = 28
const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/
const PLACEHOLDER_RE = /\{([^}]*)\}/g
const VALID_PLACEHOLDER_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/
const CHINESE_GLOSSARY_LOCALES = new Set(["zh-CN", "zh-TW"])
const INLINE_CODE_SPAN_RE = /`[^`]*`/g
const URL_SPAN_RE =
  /https?:\/\/[^\s)\]}\u300D\u300B\uFF09\u3011\uFF0C\u3002\uFF1B\uFF1A\u3001]+/gi
const PATH_REF_RE =
  /(?:^|[\s(\uFF08\u3010\u300C])\/(?:\.[a-z0-9_-]+|[a-z0-9._-]+)\/[a-z0-9._#/-]*/gi
const CLI_FLAG_RE = /(?:^|[\s(\uFF08\u3010\u300C])--?[a-z0-9][a-z0-9-]*/g
const LOWERCASE_CLI_CMD_RE =
  /\b(?:npx|alook)\s+[@a-z][a-z0-9_./@-]*(?:\s+(?:--?[a-z0-9-]+|[@a-z0-9_./-]+))*/g
const CHINESE_GLOSSARY_TECH_PHRASE_RE = /\bMCP\s+Servers?\b/gi
const CHINESE_GLOSSARY_FORBIDDEN_RE =
  /(?<![A-Za-z_])(?:machines?|servers?|(?:sub-?)?threads?|dms?)(?![A-Za-z_])/gi

const BANNED_MESSAGE_JARGON: ReadonlyArray<{ label: string; pattern: RegExp; allowInTools?: boolean }> = [
  { label: "user-facing Ref: trace tag", pattern: /\bRef:\s*/ },
  {
    label: "internal trace/request ID jargon",
    pattern: /\b(?:traceId|requestId|daemon_pid|userId|channelId|serverId)\b/,
  },
  { label: "internal Cloudflare/runtime jargon", pattern: /\b(?:Durable Object|workerd)\b/i },
  { label: "internal storage jargon", pattern: /\b(?:IndexedDB|SQLite)\b/i, allowInTools: true },
  { label: "internal JSON-RPC jargon", pattern: /\bJSON-RPC\b/i, allowInTools: true },
]

const SKIPPED_JSX_TAGS = new Set(["svg", "code", "pre", "script", "style", "kbd"])
const BASE_COPY_JSX_ATTRS = new Set(["placeholder", "title", "aria-label", "alt", "label", "description"])
const EXTENDED_COPY_JSX_ATTRS = new Set([
  ...BASE_COPY_JSX_ATTRS,
  "confirmLabel", "cancelLabel", "loadingLabel", "loadingText", "tooltip",
  "emptyLabel", "emptyTitle", "emptyDescription", "heading", "subline", "ctaLabel",
  "primaryCtaLabel", "webCtaLabel",
])
const UI_CONFIG_OBJ_PROPS = new Set([
  "label", "title", "description", "placeholder", "ariaLabel", "hint",
  "confirmLabel", "cancelLabel", "heading", "subline", "ctaLabel",
])
const NON_UI_CALLEE_RE =
  /^(?:createPreloadableLazy|preloadableLazy|lazyLoad|Error|TypeError|RangeError|console\.\w+|track[A-Z]\w*|capture[A-Z]\w*|report[A-Z]\w*|log[A-Z]\w*|toastApiError)$/
const CLI_OR_CODE_RE = /^(?:npx|npm|pnpm|yarn|bun|curl|brew|git|ssh|cd|ls|cat|alook)\s+/
const CSS_FUNC_RE =
  /^(?:rgba?|hsla?|oklch|oklab|color-mix|clamp|calc|var|linear-gradient|radial-gradient|cubic-bezier)\(/i
const MIME_TYPE_RE = /^[a-z0-9_/-]+\/[a-z0-9_.+-]+$/i
const PROPER_NOUN_ALLOWLIST = new Set([
  "Alook", "GitHub", "Discord", "X", "macOS", "Windows", "Linux", "iOS", "Android",
  "Claude Code", "Codex", "Cursor", "OpenCode", "OpenRouter", "Ollama", "Pi", "Qoder",
  "Antigravity", "Copilot", "GitHub Copilot", "Grok", "Grok Build", "Google",
  "ChatGPT", "OpenAI", "Anthropic", "Gemini",
  "MCP", "JSON", "JSONC", "JSONL", "TOML", "YAML",
  "MDX", "HTML", "CSS", "SQL", "CLI", "SDK", "API", "URL", "HTTP", "HTTPS", "SSH",
  "OAuth", "Stripe", "Linear", "Sentry", "Vercel", "Slack", "Telegram", "WeChat",
  "Feishu", "Lark", "TestFlight", "App Store", "Google Play", "APK", "ARM64", "x64",
  "MB", "KB", "KiB", "GB", "ms", "UTC", "OK",
  "Cobalt", "Terracotta", "Matcha", "Amber", "Slate", "Plum",
  "Technostalgia", "Clean Warm", "Studio", "Forest", "Terminal", "Nordic", "Festive Lights",
])

const SEO_GUIDE_SPECIFIER_RE =
  /(?:^|\/)seo-guides(?:\.json)?$|^@\/lib\/seo\/seo-guides$|^@\/lib\/compare(?:-workspace-pages)?$|^@\/lib\/tools\/[^/]+-guide$/
const ALLOWED_SEO_GUIDE_IMPORTERS = [
  "src/web/src/app/compare/",
  "src/web/src/app/tools/",
  "src/web/src/components/compare/",
  "src/web/src/components/tools/",
  "src/web/src/components/agents/agent-detail-view.tsx",
  "src/web/src/lib/seo/",
  "src/web/src/lib/compare",
  "src/web/src/lib/tools/",
] as const

const RATCHET_ROOTS = ["src/web/src/app", "src/web/src/components"] as const
const RATCHET_EXCLUDED_PREFIXES = [
  "src/web/src/app/demo/",
  "src/web/src/app/brand-visual/",
] as const

function isProductionWebFile(relPath: string, fileName: string, exts: RegExp): boolean {
  if (!exts.test(fileName) || fileName.endsWith(".d.ts")) return false
  if (TEST_FILE_RE.test(fileName) || /\.stories\.tsx?$/.test(fileName)) return false
  return !relPath.includes("/test/") && !relPath.includes("/__tests__/") && !relPath.includes("/test-runtime/")
}

export function isRatchetedCopyTsxFile(relPath: string, fileName: string): boolean {
  if (!isProductionWebFile(relPath, fileName, /\.tsx$/)) return false
  if (RATCHET_EXCLUDED_PREFIXES.some((prefix) => relPath.startsWith(prefix))) return false
  return true
}

function isNaturalLanguageCopy(raw: string): boolean {
  const trimmed = raw.replace(/\s+/g, " ").trim()
  if (trimmed.length < 2) return false
  if (!/[A-Za-z]{2,}/.test(trimmed)) return false
  if (PROPER_NOUN_ALLOWLIST.has(trimmed)) return false
  if (/^(?:https?:\/\/|mailto:|\/[a-z0-9/_.-]*$|#[a-z0-9_-]+$)/i.test(trimmed)) return false
  if (/^[a-z0-9._:/#-]+$/.test(trimmed) && !trimmed.includes(" ")) return false
  if (/^[A-Z0-9_./:-]{2,6}$/.test(trimmed) && !trimmed.includes(" ")) return false
  if (CLI_OR_CODE_RE.test(trimmed)) return false
  if (CSS_FUNC_RE.test(trimmed)) return false
  if (MIME_TYPE_RE.test(trimmed)) return false
  return true
}

function isNonUiCall(node: ts.Node, sf: ts.SourceFile): boolean {
  if (ts.isThrowStatement(node)) return true
  if (ts.isNewExpression(node)) {
    return /Error$/.test(node.expression.getText(sf))
  }
  if (ts.isCallExpression(node)) {
    return NON_UI_CALLEE_RE.test(node.expression.getText(sf))
  }
  return false
}

function countExprNaturalLanguageStrings(node: ts.Node): number {
  const expr = unwrap(node)
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return isNaturalLanguageCopy(expr.text) ? 1 : 0
  }
  if (ts.isTemplateExpression(expr)) {
    const joined = [expr.head.text, ...expr.templateSpans.map((span) => span.literal.text)].join(" ")
    return isNaturalLanguageCopy(joined) ? 1 : 0
  }
  if (ts.isConditionalExpression(expr)) {
    return countExprNaturalLanguageStrings(expr.whenTrue) + countExprNaturalLanguageStrings(expr.whenFalse)
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      return countExprNaturalLanguageStrings(expr.left) + countExprNaturalLanguageStrings(expr.right)
    }
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return countExprNaturalLanguageStrings(expr.right)
    }
    if (op === ts.SyntaxKind.PlusToken) {
      return countExprNaturalLanguageStrings(expr.left) + countExprNaturalLanguageStrings(expr.right)
    }
  }
  return 0
}

function hasTranslateNo(opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement, sf: ts.SourceFile): boolean {
  for (const prop of opening.attributes.properties) {
    if (!ts.isJsxAttribute(prop) || prop.name.getText(sf) !== "translate" || !prop.initializer) continue
    if (ts.isStringLiteral(prop.initializer)) return prop.initializer.text === "no"
    if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
      const inner = unwrap(prop.initializer.expression)
      return ts.isStringLiteral(inner) && inner.text === "no"
    }
  }
  return false
}

export function scanHardcodedCopyInSource(file: string, source: string): HardcodedCopyCounts {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let base = 0
  let blindSpot = 0

  function checkAttrs(attrs: ts.JsxAttributes, skipHere: boolean, inPropExpr: boolean): void {
    for (const prop of attrs.properties) {
      if (!ts.isJsxAttribute(prop) || !prop.initializer) continue
      const name = prop.name.getText(sf)
      if (ts.isStringLiteral(prop.initializer)) {
        if (!skipHere && EXTENDED_COPY_JSX_ATTRS.has(name) && isNaturalLanguageCopy(prop.initializer.text)) {
          if (!inPropExpr && BASE_COPY_JSX_ATTRS.has(name)) {
            base += 1
          } else {
            blindSpot += 1
          }
        }
      } else if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
        if (!skipHere && EXTENDED_COPY_JSX_ATTRS.has(name)) {
          blindSpot += countExprNaturalLanguageStrings(prop.initializer.expression)
        }
        visit(prop.initializer.expression, skipHere, true)
      }
    }
  }

  function visit(node: ts.Node, skip: boolean, inPropExpr: boolean): void {
    if (isNonUiCall(node, sf)) return
    if (ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf).toLowerCase()
      const skipHere = skip || SKIPPED_JSX_TAGS.has(tag) || hasTranslateNo(node, sf)
      checkAttrs(node.attributes, skipHere, inPropExpr)
      return
    }
    if (ts.isJsxElement(node)) {
      const tag = node.openingElement.tagName.getText(sf).toLowerCase()
      const skipHere = skip || SKIPPED_JSX_TAGS.has(tag) || hasTranslateNo(node.openingElement, sf)
      checkAttrs(node.openingElement.attributes, skipHere, inPropExpr)
      for (const child of node.children) {
        if (ts.isJsxText(child)) {
          if (!skipHere && isNaturalLanguageCopy(child.text)) {
            if (inPropExpr) blindSpot += 1
            else base += 1
          }
        } else if (ts.isJsxExpression(child) && child.expression) {
          if (!skipHere) {
            blindSpot += countExprNaturalLanguageStrings(child.expression)
          }
          visit(child.expression, skipHere, inPropExpr)
        } else {
          visit(child, skipHere, inPropExpr)
        }
      }
      return
    }
    if (!skip && ts.isPropertyAssignment(node)) {
      const propName =
        ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : ""
      if (UI_CONFIG_OBJ_PROPS.has(propName)) {
        blindSpot += countExprNaturalLanguageStrings(node.initializer)
      }
    }
    ts.forEachChild(node, (child) => visit(child, skip, inPropExpr))
  }

  visit(sf, false, false)
  return { base, blindSpot, total: base + blindSpot }
}

export function countHardcodedCopyInSource(file: string, source: string): number {
  return scanHardcodedCopyInSource(file, source).total
}

function extractMessageStrings(value: unknown, key: string, violations: string[]): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) {
    const out: string[] = []
    for (const item of value) {
      if (item && typeof item === "object" && "match" in item && item.match && typeof item.match === "object") {
        for (const variantText of Object.values(item.match as Record<string, unknown>)) {
          if (typeof variantText === "string") out.push(variantText)
          else violations.push(`messages/en.json key "${key}" has non-string variant match value.`)
        }
      } else {
        violations.push(`messages/en.json key "${key}" has malformed variant entry.`)
      }
    }
    return out
  }
  violations.push(`messages/en.json key "${key}" must map to a string or variant array.`)
  return []
}

function extractPlaceholders(text: string): Set<string> {
  const names = new Set<string>()
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    const name = match[1] ?? ""
    if (VALID_PLACEHOLDER_NAME_RE.test(name)) {
      names.add(name)
    }
  }
  return names
}

function validatePlaceholders(
  key: string,
  text: string,
  violations: string[],
  catalogLabel = "messages/en.json",
): void {
  let depth = 0
  for (const ch of text) {
    if (ch === "{") depth += 1
    else if (ch === "}") {
      depth -= 1
      if (depth < 0) {
        violations.push(`${catalogLabel} key "${key}" has unbalanced closing brace "}".`)
        return
      }
    }
  }
  if (depth !== 0) {
    violations.push(`${catalogLabel} key "${key}" has unbalanced opening brace "{".`)
    return
  }
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    const name = match[1] ?? ""
    if (!VALID_PLACEHOLDER_NAME_RE.test(name)) {
      violations.push(`${catalogLabel} key "${key}" has invalid placeholder "{${name}}".`)
    }
  }
}

export function findChineseGlossaryViolations(
  locale: string,
  key: string,
  text: string,
): string[] {
  if (!CHINESE_GLOSSARY_LOCALES.has(locale)) return []
  const sanitized = text
    .replace(PLACEHOLDER_RE, " ")
    .replace(INLINE_CODE_SPAN_RE, " ")
    .replace(URL_SPAN_RE, " ")
    .replace(PATH_REF_RE, " ")
    .replace(CLI_FLAG_RE, " ")
    .replace(LOWERCASE_CLI_CMD_RE, " ")
    .replace(CHINESE_GLOSSARY_TECH_PHRASE_RE, " ")
  const seen = new Set<string>()
  const violations: string[] = []
  for (const match of sanitized.matchAll(CHINESE_GLOSSARY_FORBIDDEN_RE)) {
    const term = match[0]
    const dedupeKey = term.toLowerCase()
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    violations.push(
      `messages/${locale}.json key "${key}" uses unlocalized English product term "${term}"; `
      + `localize per ${locale} glossary (keep "MCP Server", CLI commands, and {param} intact).`,
    )
  }
  return violations
}

export function validateLocaleParityCatalog(
  locale: string,
  rawLocaleJson: string,
  baseRecord: Readonly<Record<string, unknown>>,
): { keys: string[]; violations: string[] } {
  const catalogLabel = `messages/${locale}.json`
  const violations: string[] = []
  let parsed: unknown
  try {
    parsed = JSON.parse(rawLocaleJson)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return { keys: [], violations: [`${catalogLabel} is not valid JSON: ${msg}`] }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { keys: [], violations: [`${catalogLabel} must be a top-level JSON object.`] }
  }
  const record = parsed as Record<string, unknown>
  if (record.$schema !== EXPECTED_SCHEMA_URL) {
    violations.push(`${catalogLabel} must set "$schema": "${EXPECTED_SCHEMA_URL}".`)
  }
  const keys = Object.keys(record).filter((k) => k !== "$schema")
  const sorted = [...keys].sort(compareCodePoint)
  if (keys.some((k, idx) => k !== sorted[idx])) {
    violations.push(`${catalogLabel} keys must remain sorted lexicographically.`)
  }

  const baseKeys = Object.keys(baseRecord).filter((k) => k !== "$schema")
  const baseKeySet = new Set(baseKeys)
  const localeKeySet = new Set(keys)

  for (const baseKey of baseKeys) {
    if (!localeKeySet.has(baseKey)) {
      violations.push(
        `${catalogLabel} is missing key "${baseKey}" required by messages/en.json (100% parity).`,
      )
    }
  }
  for (const key of keys) {
    if (!baseKeySet.has(key)) {
      violations.push(
        `${catalogLabel} has orphan key "${key}" not present in messages/en.json.`,
      )
      continue
    }
    const baseTexts = extractMessageStrings(baseRecord[key], key, [])
    const localeTexts = extractMessageStrings(record[key], key, violations)
    for (const text of localeTexts) {
      if (text.trim().length === 0) {
        violations.push(`${catalogLabel} key "${key}" must not be empty or whitespace-only.`)
      }
      validatePlaceholders(key, text, violations, catalogLabel)
      const isToolsKey = key.startsWith("tools_")
      for (const rule of BANNED_MESSAGE_JARGON) {
        if (rule.allowInTools && isToolsKey) continue
        if (rule.pattern.test(text)) {
          violations.push(
            `${catalogLabel} key "${key}" violates anti-jargon rule (${rule.label}).`,
          )
        }
      }
      violations.push(...findChineseGlossaryViolations(locale, key, text))
    }
    const expectedParams = new Set<string>()
    for (const text of baseTexts) {
      for (const name of extractPlaceholders(text)) expectedParams.add(name)
    }
    const actualParams = new Set<string>()
    for (const text of localeTexts) {
      for (const name of extractPlaceholders(text)) actualParams.add(name)
    }
    const missingParams = [...expectedParams].filter((p) => !actualParams.has(p)).sort()
    const extraParams = [...actualParams].filter((p) => !expectedParams.has(p)).sort()
    if (missingParams.length > 0 || extraParams.length > 0) {
      const detail = [
        missingParams.length > 0 ? `missing {${missingParams.join("}, {")}}` : "",
        extraParams.length > 0 ? `extra {${extraParams.join("}, {")}}` : "",
      ].filter(Boolean).join("; ")
      violations.push(`${catalogLabel} key "${key}" placeholder mismatch vs en.json (${detail}).`)
    }
  }

  return { keys, violations }
}

export function validateMessagesCatalog(
  rawJson: string,
  options?: { duplicateAllowlist?: ReadonlySet<string> },
): { keys: string[]; violations: string[] } {
  const violations: string[] = []
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (error) {
    return {
      keys: [],
      violations: [`messages/en.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`],
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { keys: [], violations: ["messages/en.json must be a top-level JSON object."] }
  }
  const record = parsed as Record<string, unknown>
  if (record.$schema !== EXPECTED_SCHEMA_URL) {
    violations.push(`messages/en.json must set "$schema": "${EXPECTED_SCHEMA_URL}".`)
  }
  const keys = Object.keys(record).filter((k) => k !== "$schema")
  const sorted = [...keys].sort(compareCodePoint)
  if (keys.some((k, idx) => k !== sorted[idx])) {
    violations.push("messages/en.json keys must remain sorted lexicographically.")
  }

  const seenValues = new Map<string, string>()
  const dupAllow = options?.duplicateAllowlist ?? new Set<string>()

  for (const key of keys) {
    if (!MESSAGE_KEY_RE.test(key)) {
      violations.push(`messages/en.json key "${key}" violates namespace/snake_case schema.`)
    }
    const texts = extractMessageStrings(record[key], key, violations)
    for (const text of texts) {
      if (text.trim().length === 0) {
        violations.push(`messages/en.json key "${key}" must not be empty or whitespace-only.`)
      }
      if (CJK_RE.test(text)) {
        violations.push(`messages/en.json key "${key}" contains CJK/Han characters; base en.json must stay English.`)
      }
      validatePlaceholders(key, text, violations)
      const isToolsKey = key.startsWith("tools_")
      for (const rule of BANNED_MESSAGE_JARGON) {
        if (rule.allowInTools && isToolsKey) continue
        if (rule.pattern.test(text)) {
          violations.push(`messages/en.json key "${key}" violates anti-jargon rule (${rule.label}).`)
        }
      }
      if (ACTION_KEY_RE.test(key) && text.length > MAX_ACTION_LABEL_CHARS) {
        violations.push(
          `messages/en.json action key "${key}" is ${text.length} chars (max ${MAX_ACTION_LABEL_CHARS}): keep action labels concise.`,
        )
      }
    }
    if (typeof record[key] === "string" && !dupAllow.has(key)) {
      const normalized = (record[key] as string).trim()
      const existing = seenValues.get(normalized)
      if (existing) {
        violations.push(
          `messages/en.json duplicate value between "${existing}" and "${key}" (${JSON.stringify(normalized)}): deduplicate into common_*.`,
        )
      } else {
        seenValues.set(normalized, key)
      }
    }
  }

  return { keys, violations }
}

export function scanParaglideUsageAndIsolationInSource(
  file: string,
  source: string,
): { usedKeys: Set<string>; violations: string[] } {
  const usedKeys = new Set<string>()
  const violations: string[] = []
  const mentionsParaglide = source.includes(PARAGLIDE_MESSAGES_SPECIFIER)
  const mentionsSeoGuide =
    source.includes("seo-guides")
    || source.includes("lib/compare")
    || source.includes("-guide")

  if (!mentionsParaglide && !mentionsSeoGuide) {
    return { usedKeys, violations }
  }

  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const firstStmt = sf.statements[0]
  const isUseClient = Boolean(
    firstStmt
    && ts.isExpressionStatement(firstStmt)
    && ts.isStringLiteral(firstStmt.expression)
    && firstStmt.expression.text === "use client",
  )

  const namespaceLocals = new Set<string>()

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const spec = stmt.moduleSpecifier.text
    const clause = stmt.importClause
    const isTypeOnly = Boolean(
      clause?.phaseModifier === ts.SyntaxKind.TypeKeyword
      || (clause
        && !clause.name
        && clause.namedBindings
        && ts.isNamedImports(clause.namedBindings)
        && clause.namedBindings.elements.length > 0
        && clause.namedBindings.elements.every((el) => el.isTypeOnly)),
    )

    if (SEO_GUIDE_SPECIFIER_RE.test(spec) && !isTypeOnly) {
      if (isUseClient) {
        violations.push(
          `${file}:${lineOf(sf, stmt)} imports SEO guide "${spec}" in a "use client" module; keep seo-guides server-only.`,
        )
      }
      if (!ALLOWED_SEO_GUIDE_IMPORTERS.some((prefix) => file.startsWith(prefix))) {
        violations.push(
          `${file}:${lineOf(sf, stmt)} imports SEO guide "${spec}" outside approved /compare, /tools, or server SEO modules.`,
        )
      }
    }

    const isBarrelImport = spec === PARAGLIDE_MESSAGES_SPECIFIER
    const isDirectMessageImport = spec.startsWith(PARAGLIDE_MESSAGE_MODULE_PREFIX)
    if ((!isBarrelImport && !isDirectMessageImport) || isTypeOnly || !clause?.namedBindings) continue
    if (isDirectMessageImport) {
      const moduleKey = spec.slice(PARAGLIDE_MESSAGE_MODULE_PREFIX.length)
      if (!ts.isNamedImports(clause.namedBindings)) {
        violations.push(
          `${file}:${lineOf(sf, stmt)} must use named import \`import { ${moduleKey} } from "${spec}"\`.`,
        )
        continue
      }
      for (const el of clause.namedBindings.elements) {
        if (el.isTypeOnly) continue
        const importedName = el.propertyName ? el.propertyName.text : el.name.text
        if (importedName !== moduleKey) {
          violations.push(
            `${file}:${lineOf(sf, el)} imports "${importedName}" from "${spec}"; expected "${moduleKey}".`,
          )
        } else {
          usedKeys.add(importedName)
        }
      }
      continue
    }
    if (ts.isNamespaceImport(clause.namedBindings)) {
      namespaceLocals.add(clause.namedBindings.name.text)
    } else if (ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        if (el.isTypeOnly) continue
        const importedName = el.propertyName ? el.propertyName.text : el.name.text
        if (importedName === "m") {
          violations.push(
            `${file}:${lineOf(sf, el)} uses forbidden \`import { m } from "${PARAGLIDE_MESSAGES_SPECIFIER}"\` (defeats Turbopack tree-shaking); use \`import * as m\` or named key imports.`,
          )
        } else {
          usedKeys.add(importedName)
        }
      }
    }
  }

  if (namespaceLocals.size > 0) {
    const visit = (node: ts.Node): void => {
      if (
        ts.isPropertyAccessExpression(node)
        && ts.isIdentifier(node.expression)
        && namespaceLocals.has(node.expression.text)
      ) {
        usedKeys.add(node.name.text)
      } else if (
        ts.isElementAccessExpression(node)
        && ts.isIdentifier(node.expression)
        && namespaceLocals.has(node.expression.text)
      ) {
        violations.push(
          `${file}:${lineOf(sf, node)} uses dynamic message lookup \`${node.getText(sf)}\`; use static \`${node.expression.text}.<key>()\` for tree-shaking.`,
        )
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }

  return { usedKeys, violations }
}

function validateRatchetMap(
  countsByFile: Readonly<Record<string, number>>,
  ratchetMap: Readonly<Record<string, number>>,
  label: string,
): string[] {
  const violations: string[] = []
  const ratchetKeys = Object.keys(ratchetMap)
  const sortedRatchetKeys = [...ratchetKeys].sort(compareCodePoint)
  if (ratchetKeys.some((key, idx) => key !== sortedRatchetKeys[idx])) {
    violations.push(`${label} keys must remain sorted lexicographically.`)
  }

  for (const [file, allowed] of Object.entries(ratchetMap)) {
    if (!Number.isInteger(allowed) || allowed <= 0) {
      violations.push(
        `Invalid ${label} cap for "${file}": expected integer > 0, received ${String(allowed)}.`,
      )
      continue
    }
    if (!(file in countsByFile)) {
      violations.push(`Stale ${label} entry "${file}": file no longer exists in guarded roots.`)
      continue
    }
    const actual = countsByFile[file]!
    if (actual === 0) {
      violations.push(
        `Stale ${label} entry "${file}": file now has 0 hardcoded strings; `
        + "remove it from web-hardcoded-copy-ratchet.json.",
      )
    } else if (actual > allowed) {
      violations.push(
        `Hardcoded copy grew in "${file}": actual=${actual}, allowed=${allowed}. `
        + "Move new copy into src/web/messages/en.json.",
      )
    } else if (actual < allowed) {
      const capLabel = `${label[0]!.toUpperCase()}${label.slice(1)}`
      violations.push(
        `${capLabel} for "${file}" can be tightened: actual=${actual}, allowed=${allowed}; `
        + "lower its cap in web-hardcoded-copy-ratchet.json.",
      )
    }
  }

  for (const [file, actual] of Object.entries(countsByFile).sort(([a], [b]) => compareCodePoint(a, b))) {
    if (actual > 0 && !(file in ratchetMap)) {
      violations.push(
        `Unratcheted file "${file}" has ${actual} hardcoded UI string(s). `
        + "Move copy into src/web/messages/en.json instead of adding to web-hardcoded-copy-ratchet.json.",
      )
    }
  }

  return violations
}

export function validateHardcodedCopyRatchet(
  countsByFile: Readonly<Record<string, number>>,
  ratchet: HardcodedCopyRatchet,
): string[] {
  const violations = validateRatchetMap(
    countsByFile,
    ratchet.maxHardcodedByFile,
    "hardcoded-copy ratchet",
  )
  if ("blindSpotHardcodedByFile" in ratchet) {
    violations.push(
      'Retired "blindSpotHardcodedByFile" field is forbidden in web-hardcoded-copy-ratchet.json; '
      + "all hardcoded UI copy classes are enforced at 0.",
    )
  }
  return violations
}

export function validateWebCopyHygiene(
  rootDir: string,
  ratchet: HardcodedCopyRatchet,
  options?: {
    messagesJsonOverride?: string
    localeCatalogsOverride?: Readonly<Record<string, string>>
    seoGuidesJsonOverride?: string | null
    usageFilesOverride?: ReadonlyArray<{ file: string; source: string }>
    ratchetFilesOverride?: ReadonlyArray<{ file: string; source: string }>
  },
): WebCopyHygieneReport {
  const violations: string[] = []
  const messagesPath = resolve(rootDir, "src/web/messages/en.json")
  const rawMessages = options?.messagesJsonOverride ?? readFileSync(messagesPath, "utf8")
  const catalog = validateMessagesCatalog(rawMessages, {
    duplicateAllowlist: ENGLISH_HOMOGRAPH_ALLOWLIST,
  })
  violations.push(...catalog.violations)

  let baseRecord: Record<string, unknown> | null = null
  try {
    const parsedBase = JSON.parse(rawMessages)
    if (parsedBase && typeof parsedBase === "object" && !Array.isArray(parsedBase)) {
      baseRecord = parsedBase as Record<string, unknown>
    }
  } catch {
    baseRecord = null
  }

  if (baseRecord) {
    if (options?.localeCatalogsOverride) {
      for (const [locale, rawLocaleJson] of Object.entries(options.localeCatalogsOverride)) {
        if (locale === "en") continue
        violations.push(...validateLocaleParityCatalog(locale, rawLocaleJson, baseRecord).violations)
      }
    } else if (!options?.messagesJsonOverride) {
      const settingsPath = resolve(rootDir, "src/web/project.inlang/settings.json")
      if (existsSync(settingsPath)) {
        const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
          baseLocale?: string
          locales?: string[]
        }
        const baseLocale = settings.baseLocale ?? "en"
        const nonBaseLocales = (settings.locales ?? []).filter((loc) => loc !== baseLocale)
        for (const locale of nonBaseLocales) {
          const localePath = resolve(rootDir, `src/web/messages/${locale}.json`)
          if (!existsSync(localePath)) {
            violations.push(
              `Missing locale catalog "src/web/messages/${locale}.json" declared in project.inlang/settings.json.`,
            )
            continue
          }
          const rawLocaleJson = readFileSync(localePath, "utf8")
          violations.push(
            ...validateLocaleParityCatalog(locale, rawLocaleJson, baseRecord).violations,
          )
        }
      }
    }
  }

  const seoGuidesPath = resolve(rootDir, "src/web/messages/seo-guides.json")
  const rawSeoGuides =
    options?.seoGuidesJsonOverride !== undefined
      ? options.seoGuidesJsonOverride
      : existsSync(seoGuidesPath)
        ? readFileSync(seoGuidesPath, "utf8")
        : null
  if (rawSeoGuides !== null) {
    try {
      const parsed = JSON.parse(rawSeoGuides)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        violations.push("messages/seo-guides.json must be a top-level JSON object.")
      }
      if (CJK_RE.test(rawSeoGuides)) {
        violations.push("messages/seo-guides.json contains CJK/Han characters; keep English base copy only.")
      }
    } catch (error) {
      violations.push(
        `messages/seo-guides.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const usageFiles = options?.usageFilesOverride ?? walkRepoFiles(
    rootDir,
    ["src/web/src", "src/web/blog/src"],
    (rel, name) => isProductionWebFile(rel, name, /\.tsx?$/),
  )
  const usedKeys = new Set<string>()
  for (const { file, source } of usageFiles) {
    const scan = scanParaglideUsageAndIsolationInSource(file, source)
    violations.push(...scan.violations)
    for (const key of scan.usedKeys) usedKeys.add(key)
  }

  const catalogSet = new Set(catalog.keys)
  for (const key of catalog.keys) {
    if (!usedKeys.has(key)) {
      violations.push(`Unused message key in src/web/messages/en.json: "${key}". Remove it or wire a production caller.`)
    }
  }
  for (const key of [...usedKeys].sort(compareCodePoint)) {
    if (!catalogSet.has(key)) {
      violations.push(`Missing message key referenced from #paraglide/messages: "${key}" does not exist in src/web/messages/en.json.`)
    }
  }

  const ratchetFiles = options?.ratchetFilesOverride ?? walkRepoFiles(
    rootDir,
    RATCHET_ROOTS,
    isRatchetedCopyTsxFile,
  )
  const hardcodedCountsByFile: Record<string, number> = {}
  const baseHardcodedCountsByFile: Record<string, number> = {}
  const blindSpotHardcodedCountsByFile: Record<string, number> = {}
  for (const { file, source } of ratchetFiles) {
    const counts = scanHardcodedCopyInSource(file, source)
    hardcodedCountsByFile[file] = counts.total
    baseHardcodedCountsByFile[file] = counts.base
    blindSpotHardcodedCountsByFile[file] = counts.blindSpot
  }
  violations.push(...validateHardcodedCopyRatchet(hardcodedCountsByFile, ratchet))

  return {
    scannedTsxCount: ratchetFiles.length,
    scannedMessageKeyCount: catalog.keys.length,
    usedMessageKeyCount: usedKeys.size,
    hardcodedCountsByFile,
    baseHardcodedCountsByFile,
    blindSpotHardcodedCountsByFile,
    violations,
  }
}

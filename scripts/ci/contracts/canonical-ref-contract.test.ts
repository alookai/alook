import { readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { relative, resolve, sep } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const repositoryRoot = resolve(import.meta.dirname, "../../..")
const webDir = resolve(repositoryRoot, "src/web")

const NON_WEB_GUARDED_ROOTS = [
  "src/shared/src",
  "src/api/src",
  "src/daemon/src",
  "src/queue-worker/src",
] as const

const CANONICAL_SHARED_CONTRACT_PATH = "src/shared/src/community/cli-contract.ts"

const SOURCE_EXT_RE = /\.(?:ts|tsx)$/
const TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx)$/
const TEST_DIR_RE = /(?:^|\/)(?:__tests__|test|tests)(?:\/|$)/

const MSG_QUERY_RE = /(?:^|[?&])msg=/
const CUSTOM_PROTOCOL_RE = /(?:alook:\/\/|alook-quote:|msg:\/\/|message:\/\/|#msg:)/i
const RAW_ID_REF_IDENT_RE = /(?:server|channel|message|msg|thread|dm|user|parent|replyTo|sourceMessage)Id$/
const NON_REF_ROUTE_PREFIX_RE = /^\/(?:api|c|blog|auth|_next|images?|avatars?|icons?|downloads?|invite|owner-schedule|ws|oauth|login|logout|signup|settings|share|docs|static|assets|public|well-known|\.?well-known|page-host|rooms?|spaces?|notifications?|hooks?|webhooks?|v\d+)(?:\/|\?|$)/i

function toPosix(path: string): string {
  return path.split(sep).join("/")
}

function isProductionTsSource(path: string): boolean {
  const normalized = toPosix(path)
  return (
    SOURCE_EXT_RE.test(normalized) &&
    !normalized.endsWith(".d.ts") &&
    !TEST_FILE_RE.test(normalized) &&
    !TEST_DIR_RE.test(normalized)
  )
}

function listProductionSources(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .flatMap((entry) => {
      const full = resolve(root, entry.name)
      return entry.isDirectory()
        ? listProductionSources(full)
        : isProductionTsSource(full)
          ? [full]
          : []
    })
    .sort()
}

function unwrapTsExpr(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isParenthesizedExpression(cur)
  ) {
    cur = cur.expression
  }
  return cur
}

function isRawIdRefSegmentTs(expr: ts.Expression): boolean {
  const unwrapped = unwrapTsExpr(expr)
  if (ts.isIdentifier(unwrapped)) {
    return RAW_ID_REF_IDENT_RE.test(unwrapped.text)
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    const prop = unwrapped.name.text
    return prop === "id" || RAW_ID_REF_IDENT_RE.test(prop)
  }
  return false
}

type AstViolation = {
  file: string
  line: number
  kind: string
  detail: string
}

function scanNonWebSourceWithTsAst(sourceText: string, repoRelativePath: string): AstViolation[] {
  const scriptKind = repoRelativePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sourceFile = ts.createSourceFile(repoRelativePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind)
  const violations: AstViolation[] = []

  const report = (node: ts.Node, kind: string, detail: string) => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    violations.push({ file: repoRelativePath, line: line + 1, kind, detail })
  }

  const checkText = (node: ts.Node, text: string) => {
    if (MSG_QUERY_RE.test(text)) {
      report(node, "legacy-msg-query", `Forbidden ?msg=/&msg= query in "${text}"`)
    }
    if (text.includes("/c/messages/")) {
      report(node, "legacy-message-url", `Forbidden /c/messages/ URL construction in "${text}"`)
    }
    if (CUSTOM_PROTOCOL_RE.test(text)) {
      report(node, "custom-message-protocol", `Forbidden custom message link protocol in "${text}"`)
    }
  }

  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      checkText(node, node.text)
    } else if (ts.isTemplateExpression(node)) {
      const headText = node.head.text
      checkText(node.head, headText)
      for (const span of node.templateSpans) {
        checkText(span.literal, span.literal.text)
      }

      const fullStatic = headText + node.templateSpans.map((span) => span.literal.text).join("")
      if (headText.startsWith("/") && !NON_REF_ROUTE_PREFIX_RE.test(headText) && !fullStatic.includes("api/")) {
        const looksLikeRefPath =
          headText === "/" ||
          node.templateSpans.some((span) => span.literal.text.startsWith("/"))
        const hasRawId = node.templateSpans.some((span) => isRawIdRefSegmentTs(span.expression))
        if (looksLikeRefPath && hasRawId) {
          report(
            node,
            "raw-id-in-ref-template",
            `Template literal "${node.getText(sourceFile)}" interpolates raw internal ID into a ref-shaped path`,
          )
        }
      }
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      if (
        (node.name.text === "parseFullMessageRef" || node.name.text === "channelRefFromParsed") &&
        repoRelativePath !== CANONICAL_SHARED_CONTRACT_PATH
      ) {
        report(
          node,
          "duplicate-ref-helper",
          `Duplicate ref helper "${node.name.text}" must live in ${CANONICAL_SHARED_CONTRACT_PATH}`,
        )
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return violations
}

async function createWebCanonicalRefLinter() {
  const requireFromWeb = createRequire(resolve(webDir, "package.json"))
  const { Linter } = requireFromWeb("eslint") as {
    Linter: new (options: { configType: "flat"; cwd: string }) => {
      verify: (
        code: string,
        config: unknown[],
        options: { filename: string },
      ) => Array<{ ruleId: string | null; severity: number; message: string }>
    }
  }
  const { default: webEslintConfig } = (await import("../../../src/web/eslint.config.mjs")) as {
    default: Array<Record<string, unknown>>
  }
  const tsParser = (
    webEslintConfig.find(
      (entry) =>
        entry.name === "next/typescript" &&
        Boolean((entry.languageOptions as { parser?: unknown } | undefined)?.parser),
    )?.languageOptions as { parser?: unknown } | undefined
  )?.parser
  expect(tsParser).toBeDefined()
  const canonicalRefConfig = webEslintConfig.find((entry) => {
    const rules = entry.rules as Record<string, unknown> | undefined
    return Boolean(
      rules &&
        "alook/no-raw-message-id-in-ref-or-url" in rules &&
        "alook/no-dropped-ref-seq" in rules,
    )
  })
  expect(canonicalRefConfig).toBeDefined()

  const linter = new Linter({ configType: "flat", cwd: webDir })
  const lintConfig = [
    {
      files: ["**/*.{ts,tsx}"],
      languageOptions: {
        parser: tsParser,
        parserOptions: { ecmaFeatures: { jsx: true } },
      },
    },
    canonicalRefConfig!,
  ]

  return (relFromWeb: string, code: string, ruleId: string) =>
    linter
      .verify(code, lintConfig, { filename: resolve(webDir, relFromWeb) })
      .filter((msg) => msg.ruleId === ruleId)
}

describe("canonical Alook ref AST guardrails", () => {
  it("enforces alook/no-raw-message-id-in-ref-or-url via @alook/web eslint.config.mjs with zero false positives", async () => {
    const lintRule = await createWebCanonicalRefLinter()
    const rule = "alook/no-raw-message-id-in-ref-or-url"

    // Positive detections (must flag)
    expect(lintRule("src/components/community/sample.tsx", `export const href = "/c/channels/s1/c1?msg=m1"`, rule)).toHaveLength(1)
    expect(lintRule("src/components/community/sample.tsx", `export const href = \`/c/channels/\${s}/\${c}?seq=7&msg=\${id}\``, rule)).toHaveLength(1)
    expect(lintRule("src/components/community/sample.tsx", `export function f(searchParams: URLSearchParams) { return searchParams.get("msg") }`, rule)).toHaveLength(1)
    expect(lintRule("src/components/community/sample.tsx", `export const href = \`/c/messages/\${messageId}\``, rule)).toHaveLength(1)
    expect(lintRule("src/components/community/sample.tsx", `export const p1 = "alook://msg/123"`, rule)).toHaveLength(1)
    expect(lintRule("src/components/community/sample.tsx", `export const p2 = "alook-quote:abc"`, rule)).toHaveLength(1)
    expect(lintRule("src/components/community/sample.tsx", `export const p3 = "msg://abc"`, rule)).toHaveLength(1)
    expect(lintRule("src/components/community/sample.tsx", `export const p4 = "message://abc"`, rule)).toHaveLength(1)
    expect(lintRule("src/components/community/sample.tsx", `export const p5 = "#msg:abc"`, rule)).toHaveLength(1)
    expect(lintRule("src/lib/community/messages/channel-ref-extension.ts", `export const ref = \`/\${serverId}/\${channelId}\``, rule)).toHaveLength(1)
    expect(lintRule("src/components/community/messages/quote-helper.ts", `export const md = \`quoted \${messageId}\``, rule)).toHaveLength(1)
    expect(lintRule("src/components/community/messages/share-helper.ts", `export const md = \`ref \${replyTo.id}\``, rule)).toHaveLength(1)
    expect(lintRule("src/components/community/messages/copy-helper.ts", `export function copy(m: { id: string }) { void navigator.clipboard.writeText(\`link \${m.id}\`) }`, rule)).toHaveLength(1)

    // Negative controls (internal plumbing & allowlisted compat routes must pass with 0 violations)
    expect(lintRule("src/lib/community/fetch.ts", `export const url = \`/api/community/messages/\${messageId}\``, rule)).toHaveLength(0)
    expect(lintRule("src/lib/community/fetch.ts", `export const url = \`/api/community/channels/\${channelId}/messages?anchorSeq=\${seq}\``, rule)).toHaveLength(0)
    expect(lintRule("src/components/community/nav.tsx", `export const url = \`/c/channels/\${serverId}/\${channelId}?seq=\${seq}\``, rule)).toHaveLength(0)
    expect(lintRule("src/components/community/messages/message-route.tsx", `export const href = \`/c/messages/\${messageId}\``, rule)).toHaveLength(0)
    expect(lintRule("src/lib/community/navigation/community-route.ts", `export const href = \`/c/messages/\${messageId}\``, rule)).toHaveLength(0)
    expect(lintRule("src/lib/community/notifications/mobile-system-notification.ts", `export const href = \`/c/messages/\${messageId}\``, rule)).toHaveLength(0)
    expect(
      lintRule(
        "src/components/community/messages/quote-card.tsx",
        `export function Card({ m, communityKeys, tid }: any) { const k = communityKeys.message(m.id); const payload = { messageId: m.id, replyToId: m.replyToId }; return <div key={m.id} data-msg-id={m.id} data-testid={tid.message(m.id)}>{JSON.stringify(payload)}</div> }`,
        rule,
      ),
    ).toHaveLength(0)
    expect(
      lintRule(
        "src/lib/community/messages/channel-ref-extension.ts",
        `export const ref = \`/\${formatHandle(serverName, serverDiscriminator)}/\${cleanLabel}\``,
        rule,
      ),
    ).toHaveLength(0)
    expect(
      lintRule(
        "src/components/community/messages/markdown/message-markdown-blocks.tsx",
        `export function resolveBlockStorageKey(messageId: string) { return \`\${messageId}:code:o1\` }`,
        rule,
      ),
    ).toHaveLength(0)
    expect(
      lintRule(
        "src/lib/community/messages/mention-extension.ts",
        `export function warn(m: { id: string }) { console.warn(\`skipping \${m.id}\`) }`,
        rule,
      ),
    ).toHaveLength(0)
  })

  it("enforces alook/no-dropped-ref-seq via @alook/web eslint.config.mjs with zero false positives", async () => {
    const lintRule = await createWebCanonicalRefLinter()
    const rule = "alook/no-dropped-ref-seq"

    // Positive detections (must flag)
    expect(lintRule("src/components/community/bad-parser.tsx", `import { parseRef } from "@alook/shared"; export const f = (r: string) => parseRef(r)`, rule)).toHaveLength(1)
    expect(lintRule("src/components/community/bad-regex.tsx", `import { CHANNEL_REF_RE } from "@alook/shared"; export const f = (r: string) => CHANNEL_REF_RE.exec(r)`, rule)).toHaveLength(1)
    expect(
      lintRule(
        "src/components/community/messages/bad-pill.tsx",
        `export function BadPill({ refText, ui }: any) {
          const { target, messageSeq } = useChannelRefTarget(refText)
          return <button onClick={() => { ui.navigate(target.server.id, target.channel.id) }} />
        }`,
        rule,
      ),
    ).toHaveLength(1)
    expect(
      lintRule(
        "src/components/community/messages/bad-group-pill.tsx",
        `export function BadGroupPill({ refText, ui }: any) {
          const { target, messageSeq } = useChannelRefTarget(refText)
          return <button onClick={() => { ui.navigatePath(\`/c/me/\${target.channel.id}\`) }} />
        }`,
        rule,
      ),
    ).toHaveLength(1)

    // Negative controls (canonical modules and seq-preserving consumers must pass)
    expect(lintRule("src/lib/community/messages/channel-ref.ts", `import { parseRef } from "@alook/shared"; export const f = (r: string) => parseRef(r)`, rule)).toHaveLength(0)
    expect(lintRule("src/lib/community/server/resolve-ref.server.ts", `import { parseRef } from "@alook/shared"; export const f = (r: string) => parseRef(r)`, rule)).toHaveLength(0)
    expect(
      lintRule(
        "src/components/community/messages/good-pill.tsx",
        `export function GoodPill({ refText, ui, currentChannelId }: any) {
          const { target, messageSeq } = useChannelRefTarget(refText)
          return <button onClick={() => { navigateToChannelRefTarget(target, messageSeq, ui, currentChannelId) }} />
        }`,
        rule,
      ),
    ).toHaveLength(0)
    expect(
      lintRule(
        "src/components/community/messages/good-direct-pill.tsx",
        `export function GoodDirectPill({ refText, ui }: any) {
          const { target, messageSeq } = useChannelRefTarget(refText)
          return <button onClick={() => { ui.navigate(target.server.id, target.channel.id, { seq: messageSeq }) }} />
        }`,
        rule,
      ),
    ).toHaveLength(0)
  })

  it("verifies TypeScript AST scanner catches forbidden ref patterns and allows internal plumbing", () => {
    const bad = scanNonWebSourceWithTsAst(
      [
        `export const a = "/c/channels/s1/c1?msg=m1"`,
        `export const b = \`/c/messages/\${messageId}\``,
        `export const c = "alook-quote:123"`,
        `export const d = \`/\${serverId}/\${channelId}\``,
        `export function channelRefFromParsed() { return "" }`,
      ].join("\n"),
      "src/daemon/src/cli/synthetic-bad.ts",
    )
    expect(bad.map((v) => v.kind)).toEqual([
      "legacy-msg-query",
      "legacy-message-url",
      "custom-message-protocol",
      "raw-id-in-ref-template",
      "duplicate-ref-helper",
    ])

    const good = scanNonWebSourceWithTsAst(
      [
        `export const api = \`/api/community/channels/\${channelId}/messages?anchorSeq=\${seq}\``,
        `export const route = \`/c/channels/\${serverId}/\${channelId}?seq=\${seq}\``,
        `export const ref = \`/\${serverHandle}/\${channelName}#\${seq}\``,
      ].join("\n"),
      "src/daemon/src/cli/synthetic-good.ts",
    )
    expect(good).toEqual([])
  })

  it("enforces zero canonical-ref violations across src/shared/src, src/daemon/src, and src/queue-worker/src", () => {
    const violations: AstViolation[] = []
    for (const rootRel of NON_WEB_GUARDED_ROOTS) {
      const rootAbs = resolve(repositoryRoot, rootRel)
      for (const file of listProductionSources(rootAbs)) {
        const rel = toPosix(relative(repositoryRoot, file))
        const source = readFileSync(file, "utf8")
        violations.push(...scanNonWebSourceWithTsAst(source, rel))
      }
    }
    expect(violations).toEqual([])
  })
})

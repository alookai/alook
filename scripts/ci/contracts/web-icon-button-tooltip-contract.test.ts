import { existsSync, readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { relative, resolve, sep } from "node:path"
import { describe, expect, it } from "vitest"

const repositoryRoot = resolve(import.meta.dirname, "../../..")
const webDir = resolve(repositoryRoot, "src/web")
const webSrcDir = resolve(webDir, "src")
const retiredRatchetPath = resolve(import.meta.dirname, "../fixtures/web-icon-button-tooltip-ratchet.json")
const requireFromWeb = createRequire(resolve(webDir, "package.json"))

const EXCLUDED_PATH_PATTERNS = [
  /\.test\.[^/]+$/,
  /\.spec\.[^/]+$/,
  /\.stories\.[^/]+$/,
  /^src\/test\//,
  /(?:^|\/)test-runtime\//,
  /^src\/components\/ui\/icon-button\.tsx$/,
]

function toPosixPath(path: string) {
  return path.split(sep).join("/")
}

function listGuardedWebSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const fullPath = resolve(dir, entry.name)
      if (entry.isDirectory()) return listGuardedWebSources(fullPath)
      if (!/\.(?:tsx|jsx)$/.test(entry.name)) return []
      const relFromWeb = toPosixPath(relative(webDir, fullPath))
      if (EXCLUDED_PATH_PATTERNS.some((pattern) => pattern.test(relFromWeb))) return []
      return [fullPath]
    })
    .sort()
}

async function scanIconButtonViolations() {
  const { Linter } = requireFromWeb("eslint") as {
    Linter: new (options: { configType: "flat"; cwd: string }) => {
      verify: (
        code: string,
        config: unknown[],
        options: { filename: string },
      ) => Array<{ ruleId: string | null; severity: number; message: string; line: number }>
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
  const iconRuleConfig = webEslintConfig.find(
    (entry) =>
      Boolean(
        entry.rules &&
          typeof entry.rules === "object" &&
          "alook/require-icon-button-tooltip" in entry.rules,
      ),
  )
  expect(iconRuleConfig).toBeDefined()

  const linter = new Linter({ configType: "flat", cwd: webDir })
  const lintConfig = [
    {
      files: ["**/*.{tsx,jsx}"],
      languageOptions: {
        parser: tsParser,
        parserOptions: { ecmaFeatures: { jsx: true } },
      },
    },
    iconRuleConfig!,
  ]

  const violations: string[] = []
  for (const filePath of listGuardedWebSources(webSrcDir)) {
    const code = readFileSync(filePath, "utf8")
    const messages = linter
      .verify(code, lintConfig, { filename: filePath })
      .filter((msg) => msg.ruleId === "alook/require-icon-button-tooltip")
    const repoRel = toPosixPath(relative(repositoryRoot, filePath))
    for (const msg of messages) {
      violations.push(`${repoRel}:${msg.line} ${msg.message}`)
    }
  }

  return violations
}

describe("web icon-button tooltip contract", () => {
  it("keeps the temporary ratchet fixture permanently removed", () => {
    expect(existsSync(retiredRatchetPath)).toBe(false)
  })

  it(
    "enforces strictly zero alook/require-icon-button-tooltip violations across guarded web sources",
    { timeout: 60_000 },
    async () => {
      const violations = await scanIconButtonViolations()
      expect(violations).toEqual([])
    },
  )
})

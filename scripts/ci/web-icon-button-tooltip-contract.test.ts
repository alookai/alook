import { existsSync, readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { relative, resolve, sep } from "node:path"
import { describe, expect, it } from "vitest"

type IconButtonRatchetFixture = {
  schemaVersion: number
  policy: string
  description?: string
  maxViolationsByFile: Record<string, number>
}

const repositoryRoot = resolve(import.meta.dirname, "../..")
const webDir = resolve(repositoryRoot, "src/web")
const webSrcDir = resolve(webDir, "src")
const fixturePath = resolve(import.meta.dirname, "fixtures/web-icon-button-tooltip-ratchet.json")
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

function loadRatchetFixture(): IconButtonRatchetFixture {
  return JSON.parse(readFileSync(fixturePath, "utf8")) as IconButtonRatchetFixture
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
  const tseslint = requireFromWeb("typescript-eslint") as { parser: unknown }
  const { default: webEslintConfig } = (await import("../../src/web/eslint.config.mjs")) as {
    default: Array<Record<string, unknown>>
  }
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
        parser: tseslint.parser,
        parserOptions: { ecmaFeatures: { jsx: true } },
      },
    },
    iconRuleConfig!,
  ]

  const titleViolations: string[] = []
  const unratchetedBareViolations: string[] = []
  for (const filePath of listGuardedWebSources(webSrcDir)) {
    const code = readFileSync(filePath, "utf8")
    const messages = linter
      .verify(code, lintConfig, { filename: filePath })
      .filter((msg) => msg.ruleId === "alook/require-icon-button-tooltip")
    const repoRel = toPosixPath(relative(repositoryRoot, filePath))
    for (const msg of messages) {
      if (msg.message.includes("title=")) {
        titleViolations.push(`${repoRel}:${msg.line} ${msg.message}`)
      } else {
        unratchetedBareViolations.push(`${repoRel}:${msg.line} ${msg.message}`)
      }
    }
  }

  return { titleViolations, unratchetedBareViolations }
}

describe("web icon-button tooltip ratchet contract", () => {
  it("keeps web-icon-button-tooltip-ratchet.json well-formed, sorted, and pointing at existing files", () => {
    const fixture = loadRatchetFixture()
    expect(fixture.schemaVersion).toBe(1)
    expect(fixture.policy).toBe("monotonic_non_increasing")

    const keys = Object.keys(fixture.maxViolationsByFile)
    const sortedKeys = [...keys].sort((left, right) => left.localeCompare(right))
    expect(keys).toEqual(sortedKeys)

    for (const [repoRel, cap] of Object.entries(fixture.maxViolationsByFile)) {
      expect(repoRel.startsWith("src/web/src/"), `unexpected path prefix: ${repoRel}`).toBe(true)
      expect(Number.isInteger(cap) && cap > 0, `expected positive integer cap for ${repoRel}`).toBe(true)
      expect(existsSync(resolve(repositoryRoot, repoRel)), `stale ratchet entry: ${repoRel}`).toBe(true)
    }
  })

  it(
    "enforces zero native title= fallbacks and zero bare icon-button regressions beyond the ratchet",
    { timeout: 60_000 },
    async () => {
      const { titleViolations, unratchetedBareViolations } = await scanIconButtonViolations()
      expect(titleViolations).toEqual([])
      expect(unratchetedBareViolations).toEqual([])
    },
  )
})

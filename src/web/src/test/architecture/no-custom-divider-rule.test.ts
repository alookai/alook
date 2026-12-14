import { createRequire } from "node:module"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const webDir = resolve(import.meta.dirname, "../../..")
const requireFromWeb = createRequire(resolve(webDir, "package.json"))

async function createNoCustomDividerRuleLinter() {
  const { Linter } = requireFromWeb("eslint") as {
    Linter: new (options: { configType: "flat"; cwd: string }) => {
      verify: (
        code: string,
        config: unknown[],
        options: { filename: string },
      ) => Array<{ ruleId: string | null; severity: number; message: string }>
    }
  }
  const { default: webEslintConfig } = (await import("../../../eslint.config.mjs")) as {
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
  const dividerRuleConfig = webEslintConfig.find(
    (entry) =>
      Boolean(
        entry.rules &&
          typeof entry.rules === "object" &&
          "alook/no-custom-divider" in entry.rules,
      ),
  )
  expect(dividerRuleConfig).toBeDefined()

  const linter = new Linter({ configType: "flat", cwd: webDir })
  const lintConfig = [
    {
      files: ["**/*.{tsx,jsx}"],
      languageOptions: {
        parser: tsParser,
        parserOptions: { ecmaFeatures: { jsx: true } },
      },
    },
    dividerRuleConfig!,
  ]

  return (relFromWeb: string, code: string) =>
    linter
      .verify(code, lintConfig, { filename: resolve(webDir, relFromWeb) })
      .filter((msg) => msg.ruleId === "alook/no-custom-divider")
}

describe("alook/no-custom-divider ESLint rule", () => {
  it("flags raw <hr> and childless div/span hairline or single-side border dividers", async () => {
    const lintFile = await createNoCustomDividerRuleLinter()

    const invalidCases: Array<[string, string, string]> = [
      [
        "bare <hr />",
        "src/components/sample.tsx",
        `export function Sample() {
  return <hr />
}`,
      ],
      [
        "styled <hr>",
        "src/components/sample.tsx",
        `export function Sample() {
  return <hr className="my-4 border-border" />
}`,
      ],
      [
        "childless horizontal h-px + bg-border div",
        "src/components/sample.tsx",
        `export function Sample() {
  return <div className="my-2 h-px bg-border" />
}`,
      ],
      [
        "childless horizontal h-[1px] + bg-border/60 span",
        "src/components/sample.tsx",
        `export function Sample() {
  return <span className="block h-[1px] w-full bg-border/60" />
}`,
      ],
      [
        "childless vertical w-px + bg-border/60 span",
        "src/components/sample.tsx",
        `export function Sample() {
  return <span className="mx-1 h-5 w-px bg-border/60" aria-hidden />
}`,
      ],
      [
        "childless single-side border-t div",
        "src/components/sample.tsx",
        `export function Sample() {
  return <div className="my-10 border-t" />
}`,
      ],
      [
        "childless fixed-width single-side border-t div",
        "src/components/sample.tsx",
        `export function Sample() {
  return <div className="my-1 w-6 border-t border-border/50" />
}`,
      ],
      [
        "childless single-side vertical border-l span",
        "src/components/sample.tsx",
        `export function Sample() {
  return <span className="mx-1 h-5 border-l border-border" />
}`,
      ],
      [
        "childless divider with JSX comment only",
        "src/components/sample.tsx",
        `export function Sample() {
  return <div className="my-2 h-px bg-border">{/* divider */}</div>
}`,
      ],
      [
        "childless divider via cn() conditional branch",
        "src/components/sample.tsx",
        `import { cn } from "@/lib/utils"
export function Sample({ subtle }: { subtle: boolean }) {
  return <div className={cn("my-2 h-px", subtle ? "bg-border/50" : "bg-border")} />
}`,
      ],
    ]

    for (const [label, file, code] of invalidCases) {
      const messages = lintFile(file, code)
      expect(messages.length, `expected rule violation for: ${label}`).toBeGreaterThan(0)
    }
  })

  it("allows Separator, IO sentinels, reply elbows, spinners, sized cells, elements with children, and excluded paths", async () => {
    const lintFile = await createNoCustomDividerRuleLinter()

    const validCases: Array<[string, string, string]> = [
      [
        "shadcn <Separator />",
        "src/components/sample.tsx",
        `import { Separator } from "@/components/ui/separator"
export function Sample() {
  return <Separator className="my-2" />
}`,
      ],
      [
        "vertical <Separator orientation='vertical' />",
        "src/components/sample.tsx",
        `import { Separator } from "@/components/ui/separator"
export function Sample() {
  return <Separator orientation="vertical" className="mx-1 h-5 data-vertical:self-auto" />
}`,
      ],
      [
        "IntersectionObserver sentinel (h-px without bg-*)",
        "src/components/sample.tsx",
        `export function Sample({ sentinelRef }: { sentinelRef: React.RefObject<HTMLDivElement | null> }) {
  return <div ref={sentinelRef} aria-hidden="true" className="h-px" />
}`,
      ],
      [
        "reply elbow with orthogonal borders and radius",
        "src/components/sample.tsx",
        `export function Sample() {
  return <div className="h-2 w-4 shrink-0 rounded-tl-md border-l-2 border-t-2 border-border" />
}`,
      ],
      [
        "thread elbow with bottom-left borders and radius",
        "src/components/sample.tsx",
        `export function Sample() {
  return <span aria-hidden="true" className="ml-1 h-3.5 w-3 shrink-0 rounded-bl-md border-b-2 border-l-2 border-border/80" />
}`,
      ],
      [
        "circular spinner with border-2 and border-t-primary",
        "src/components/sample.tsx",
        `export function Sample() {
  return <span className="absolute -inset-0.75 rounded-full border-2 border-primary/30 border-t-primary animate-spin" />
}`,
      ],
      [
        "sized calendar hour grid cell with height class",
        "src/components/sample.tsx",
        `export function Sample() {
  return <div className="h-15 border-b border-border/40" />
}`,
      ],
      [
        "sized calendar hour grid cell with inline style height",
        "src/components/sample.tsx",
        `export function Sample() {
  return <div className="border-b border-border/40 last:border-b-0" style={{ height: 60 }} />
}`,
      ],
      [
        "section wrapper div with children and border-t",
        "src/components/sample.tsx",
        `export function Sample() {
  return <div className="border-t border-border pt-4"><span>Content</span></div>
}`,
      ],
      [
        "header element with border-b",
        "src/components/sample.tsx",
        `export function Sample() {
  return <header className="h-12 border-b border-border" />
}`,
      ],
      [
        "drop-line indicator using h-0.5 (not hairline h-px)",
        "src/components/sample.tsx",
        `export function Sample() {
  return <div className="pointer-events-none absolute inset-x-1 h-0.5 rounded-full bg-primary" />
}`,
      ],
      [
        "src/components/ui/** is excluded",
        "src/components/ui/separator.tsx",
        `export function SeparatorImpl() {
  return <div className="h-px w-full bg-border" />
}`,
      ],
      [
        "test files are excluded",
        "src/components/sample.dom.test.tsx",
        `export function Fixture() {
  return <hr />
}`,
      ],
      [
        "story files are excluded",
        "src/components/sample.stories.tsx",
        `export function Story() {
  return <div className="h-px bg-border" />
}`,
      ],
    ]

    for (const [label, file, code] of validCases) {
      const messages = lintFile(file, code)
      expect(messages, `unexpected rule violation for: ${label}`).toEqual([])
    }
  })
})

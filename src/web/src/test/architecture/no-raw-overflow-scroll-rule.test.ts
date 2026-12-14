import { createRequire } from "node:module"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const webDir = resolve(import.meta.dirname, "../../..")
const requireFromWeb = createRequire(resolve(webDir, "package.json"))

async function createScrollRuleLinter() {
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
  const scrollRuleConfig = webEslintConfig.find(
    (entry) =>
      Boolean(
        entry.rules &&
          typeof entry.rules === "object" &&
          "alook/no-raw-overflow-scroll" in entry.rules,
      ),
  )
  expect(scrollRuleConfig).toBeDefined()

  const linter = new Linter({ configType: "flat", cwd: webDir })
  const lintConfig = [
    {
      files: ["**/*.{ts,tsx}"],
      languageOptions: {
        parser: tsParser,
        parserOptions: { ecmaFeatures: { jsx: true } },
      },
    },
    scrollRuleConfig!,
  ]

  return (relFromWeb: string, code: string) =>
    linter
      .verify(code, lintConfig, { filename: resolve(webDir, relFromWeb) })
      .filter((msg) => msg.ruleId === "alook/no-raw-overflow-scroll")
}

describe("alook/no-raw-overflow-scroll ESLint rule", () => {
  it("forbids raw overflow scroll utilities on plain elements and non-viewport props", async () => {
    const lintFile = await createScrollRuleLinter()

    const invalidCases: Array<[string, string, string]> = [
      [
        "plain vertical overflow-y-auto",
        "src/components/sample.tsx",
        `export function Sample() { return <div className="min-h-0 flex-1 overflow-y-auto" /> }`,
      ],
      [
        "plain overflow-auto",
        "src/app/sample/page.tsx",
        `export function Page() { return <section className="overflow-auto" /> }`,
      ],
      [
        "plain overflow-scroll",
        "src/components/sample.tsx",
        `export function Sample() { return <div className="overflow-scroll" /> }`,
      ],
      [
        "vertical overflow-y-auto with scrollbar-none",
        "src/components/sample.tsx",
        `export function Sample() { return <div className="overflow-y-auto scrollbar-none" /> }`,
      ],
      [
        "horizontal overflow-x-auto without scrollbar-none",
        "src/components/sample.tsx",
        `export function Sample() { return <div className="max-w-full overflow-x-auto" /> }`,
      ],
      [
        "horizontal overflow-x-scroll even with scrollbar-none",
        "src/components/sample.tsx",
        `export function Sample() { return <div className="overflow-x-scroll scrollbar-none" /> }`,
      ],
      [
        "mixed x and y overflow with scrollbar-none",
        "src/components/sample.tsx",
        `export function Sample() { return <div className="overflow-x-auto overflow-y-auto scrollbar-none" /> }`,
      ],
      [
        "responsive vertical sm:overflow-y-auto inside class constant",
        "src/components/sample-classes.ts",
        `export const NAV_CLASS = "flex scrollbar-none sm:overflow-y-auto"`,
      ],
      [
        "cva horizontal overflow-x-auto without scrollbar-none",
        "src/components/ui/sample-tabs.tsx",
        `import { cva } from "class-variance-authority"\nexport const listVariants = cva("inline-flex overflow-x-auto overflow-y-hidden")`,
      ],
      [
        "ternary branch missing scrollbar-none",
        "src/components/sample.tsx",
        `export function Sample({ wide }: { wide: boolean }) { return <div className={wide ? "overflow-x-auto" : "scrollbar-none"} /> }`,
      ],
      [
        "overflow-y-auto on ScrollArea root className instead of viewportClassName",
        "src/components/sample.tsx",
        `export function Sample() { return <ScrollArea className="overflow-y-auto" /> }`,
      ],
      [
        "overflow-y-auto on SheetContent className instead of SheetBody viewportClassName",
        "src/components/sample.tsx",
        `export function Sample() { return <SheetContent className="overflow-y-auto" /> }`,
      ],
      [
        "overflow-y-auto in cn() call on DialogContent",
        "src/components/sample.tsx",
        `export function Sample() { return <DialogContent className={cn("max-h-96", "overflow-y-auto scrollbar-none")} /> }`,
      ],
      [
        "overflow-y-auto in template literal",
        "src/components/sample.tsx",
        `export function Sample({ active }: { active: boolean }) { return <div className={\`flex \${active ? "overflow-y-auto" : ""}\`} /> }`,
      ],
    ]

    for (const [label, file, code] of invalidCases) {
      const messages = lintFile(file, code)
      expect(messages.length, label).toBeGreaterThanOrEqual(1)
      expect(messages[0]?.severity, label).toBe(2)
    }
  })

  it("allows ScrollArea/Sheet viewport props, Textarea, horizontal overflow-x-auto + scrollbar-none rails, and excluded paths", async () => {
    const lintFile = await createScrollRuleLinter()

    const validCases: Array<[string, string, string]> = [
      [
        "ScrollAreaViewport className",
        "src/components/sample.tsx",
        `export function Sample() { return <ScrollAreaViewport className="min-h-0 flex-1 overflow-x-clip overflow-y-auto" /> }`,
      ],
      [
        "ScrollAreaPrimitive.Viewport className",
        "src/components/sample.tsx",
        `export function Sample() { return <ScrollAreaPrimitive.Viewport className="overflow-auto" /> }`,
      ],
      [
        "ScrollArea viewportClassName",
        "src/components/sample.tsx",
        `export function Sample() { return <ScrollArea viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto" /> }`,
      ],
      [
        "SheetBody viewportClassName",
        "src/components/sample.tsx",
        `export function Sample() { return <SheetBody viewportClassName="overflow-x-hidden overflow-y-auto" /> }`,
      ],
      [
        "Textarea className",
        "src/components/sample.tsx",
        `export function Sample() { return <Textarea className="max-h-64 overflow-y-auto scrollbar-none" /> }`,
      ],
      [
        "native textarea className",
        "src/components/sample.tsx",
        `export function Sample() { return <textarea className="overflow-y-auto" /> }`,
      ],
      [
        "horizontal overflow-x-auto + scrollbar-none rail",
        "src/components/sample.tsx",
        `export function Sample() { return <div className="flex flex-nowrap overflow-x-auto overflow-y-hidden scrollbar-none" /> }`,
      ],
      [
        "responsive max-sm:overflow-x-auto + scrollbar-none rail in ternary",
        "src/components/sample.tsx",
        `export function Sample({ sticky }: { sticky: boolean }) { return <div className={sticky ? "flex scrollbar-none max-sm:overflow-x-auto" : "contents"} /> }`,
      ],
      [
        "cn() combining outer scrollbar-none with conditional overflow-x-auto",
        "src/components/sample.tsx",
        `export function Sample({ active }: { active: boolean }) { return <div className={cn("scrollbar-none", active && "overflow-x-auto")} /> }`,
      ],
      [
        "cva horizontal overflow-x-auto + scrollbar-none",
        "src/components/ui/sample-tabs.tsx",
        `import { cva } from "class-variance-authority"\nexport const listVariants = cva("inline-flex overflow-x-auto overflow-y-hidden scrollbar-none")`,
      ],
      [
        "non-scroll overflow utilities",
        "src/components/sample.tsx",
        `export function Sample() { return <div className="overflow-hidden overflow-x-clip overflow-visible" /> }`,
      ],
      [
        "excluded ui/scroll-area.tsx implementation",
        "src/components/ui/scroll-area.tsx",
        `export function Sample() { return <div className="overflow-y-auto" /> }`,
      ],
      [
        "excluded test file",
        "src/components/sample.dom.test.tsx",
        `export function SampleTest() { return <div className="overflow-y-auto" /> }`,
      ],
      [
        "excluded story file",
        "src/components/sample.stories.tsx",
        `export function SampleStory() { return <div className="overflow-y-auto" /> }`,
      ],
      [
        "file outside src/components and src/app",
        "src/hooks/use-sample.ts",
        `export const SAMPLE_CLASS = "overflow-y-auto"`,
      ],
    ]

    for (const [label, file, code] of validCases) {
      expect(lintFile(file, code), label).toEqual([])
    }
  })
})

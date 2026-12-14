import { createRequire } from "node:module"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const webDir = resolve(import.meta.dirname, "../../..")
const requireFromWeb = createRequire(resolve(webDir, "package.json"))

async function createIconButtonRuleLinter() {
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

  return (relFromWeb: string, code: string) =>
    linter
      .verify(code, lintConfig, { filename: resolve(webDir, relFromWeb) })
      .filter((msg) => msg.ruleId === "alook/require-icon-button-tooltip")
}

describe("alook/require-icon-button-tooltip ESLint rule", () => {
  it("flags bare icon-sized Buttons, bare icon-only native buttons, and any native title= fallback", async () => {
    const lintFile = await createIconButtonRuleLinter()

    const invalidCases: Array<[string, string, string]> = [
      [
        "bare <Button size='icon'>",
        "src/components/sample.tsx",
        `import { X } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
export function Sample() {
  return <Button variant="ghost" size="icon" aria-label="Close"><X /></Button>
}`,
      ],
      [
        "bare <Button size='icon-sm'> with dynamic Icon variable",
        "src/components/sample.tsx",
        `import { Moon, Sun } from "lucide-react"
import { Button } from "@/components/ui/button"
export function Sample({ dark }: { dark: boolean }) {
  const Icon = dark ? Moon : Sun
  return <Button variant="ghost" size="icon-sm" aria-label="Theme"><Icon /></Button>
}`,
      ],
      [
        "bare icon-only native <button>",
        "src/components/sample.tsx",
        `import { Copy } from "@/components/icons/lucide"
export function Sample() {
  return <button type="button" aria-label="Copy"><Copy className="size-4" /></button>
}`,
      ],
      [
        "bare icon-only native <button> with sr-only label",
        "src/components/sample.tsx",
        `import { XIcon } from "@/components/icons/lucide"
export function Sample() {
  return <button type="button"><XIcon /><span className="sr-only">Close</span></button>
}`,
      ],
      [
        "native title= on <IconButton>",
        "src/components/sample.tsx",
        `import { X } from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"
export function Sample() {
  return <IconButton tooltip="Close" title="Close"><X /></IconButton>
}`,
      ],
      [
        "native title= on <Button size='icon'>",
        "src/components/sample.tsx",
        `import { X } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
export function Sample() {
  return <Button variant="ghost" size="icon" aria-label="Close" title="Close"><X /></Button>
}`,
      ],
      [
        "native title= on icon-only <button>",
        "src/components/sample.tsx",
        `import { Copy } from "@/components/icons/lucide"
export function Sample() {
  return <button type="button" aria-label="Copy" title="Copy"><Copy /></button>
}`,
      ],
      [
        "native title= even when wrapped in TooltipTrigger",
        "src/components/sample.tsx",
        `import { X } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
export function Sample() {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button size="icon" aria-label="Close" title="Close"><X /></Button>} />
      <TooltipContent>Close</TooltipContent>
    </Tooltip>
  )
}`,
      ],
    ]

    for (const [label, file, code] of invalidCases) {
      const messages = lintFile(file, code)
      expect(messages.length, `expected rule violation for: ${label}`).toBeGreaterThan(0)
    }
  })

  it("allows IconButton, Base UI TooltipTrigger render chains, local JSX refs, and documented exemptions", async () => {
    const lintFile = await createIconButtonRuleLinter()

    const validCases: Array<[string, string, string]> = [
      [
        "IconButton primitive",
        "src/components/sample.tsx",
        `import { Settings } from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"
export function Sample() {
  return <IconButton variant="ghost" size="icon" tooltip="Settings"><Settings /></IconButton>
}`,
      ],
      [
        "TooltipTrigger render={<Button size='icon'>}",
        "src/components/sample.tsx",
        `import { X } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
export function Sample() {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button variant="ghost" size="icon" aria-label="Close"><X /></Button>} />
      <TooltipContent>Close</TooltipContent>
    </Tooltip>
  )
}`,
      ],
      [
        "Composite DropdownMenuTrigger chaining TooltipTrigger render prop",
        "src/components/sample.tsx",
        `import { MoreVertical } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
export function Sample() {
  return (
    <DropdownMenu>
      <Tooltip>
        <DropdownMenuTrigger
          render={<TooltipTrigger render={<Button variant="ghost" size="icon-sm" aria-label="More" />} />}
        >
          <MoreVertical />
        </DropdownMenuTrigger>
        <TooltipContent>More actions</TooltipContent>
      </Tooltip>
    </DropdownMenu>
  )
}`,
      ],
      [
        "TooltipTrigger chaining DialogPrimitive.Close render prop",
        "src/components/sample.tsx",
        `import { Drawer as DialogPrimitive } from "@base-ui/react/drawer"
import { XIcon } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
export function Sample() {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <DialogPrimitive.Close render={<Button variant="ghost" size="icon-sm" />}>
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        }
      />
      <TooltipContent>Close</TooltipContent>
    </Tooltip>
  )
}`,
      ],
      [
        "Local JSX button variable passed to TooltipTrigger",
        "src/components/sample.tsx",
        `import { X } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
export function Sample({ hover }: { hover: boolean }) {
  const closeButton = <Button variant="ghost" size="icon" aria-label="Close"><X /></Button>
  if (!hover) return closeButton
  return (
    <Tooltip>
      <TooltipTrigger render={closeButton} />
      <TooltipContent>Close</TooltipContent>
    </Tooltip>
  )
}`,
      ],
      [
        "sm:hidden mobile-only icon button",
        "src/components/sample.tsx",
        `import { ChevronLeft } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
export function Sample() {
  return <Button variant="ghost" size="icon-sm" className="sm:hidden" aria-label="Back"><ChevronLeft /></Button>
}`,
      ],
      [
        "icon button inside sm:hidden mobile-only header",
        "src/components/sample.tsx",
        `import { ChevronLeft } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
export function Sample() {
  return (
    <header className="flex sm:hidden">
      <Button variant="ghost" size="icon-sm" aria-label="Back"><ChevronLeft /></Button>
    </header>
  )
}`,
      ],
      [
        "button with visible text alongside icon",
        "src/components/sample.tsx",
        `import { Plus } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
export function Sample() {
  return <Button variant="ghost"><Plus />Create</Button>
}`,
      ],
      [
        "avatar/media button",
        "src/components/sample.tsx",
        `import { Avatar } from "@/components/community/community-avatar"
export function Sample() {
  return <button type="button"><Avatar label="A" /></button>
}`,
      ],
      [
        "server icon button",
        "src/components/sample.tsx",
        `import { ServerIcon } from "@/components/community/server-icon"
export function Sample() {
  return <button type="button"><ServerIcon id="s1" name="Alook" initial="A" /></button>
}`,
      ],
      [
        "calendar day button forwarding props",
        "src/components/sample.tsx",
        `import { Button } from "@/components/ui/button"
export function CalendarDay(props: React.ComponentProps<typeof Button>) {
  return <Button variant="ghost" size="icon" {...props} />
}`,
      ],
      [
        "empty pagination dot button",
        "src/components/sample.tsx",
        `export function Dot() {
  return <button type="button" className="size-2 rounded-full" aria-label="Slide 1" />
}`,
      ],
      [
        "icon-button.tsx implementation file is excluded",
        "src/components/ui/icon-button.tsx",
        `import { X } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
export function Impl() {
  return <Button size="icon" aria-label="Close"><X /></Button>
}`,
      ],
      [
        "test files are excluded",
        "src/components/sample.dom.test.tsx",
        `import { X } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
export function TestFixture() {
  return <Button size="icon" aria-label="Close"><X /></Button>
}`,
      ],
    ]

    for (const [label, file, code] of validCases) {
      const messages = lintFile(file, code)
      expect(messages, `unexpected rule violation for: ${label}`).toEqual([])
    }
  })
})

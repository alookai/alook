import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  findCssTabsCrusherViolationsInSource,
  findTsxViolationsInSource,
  validatePrimitiveTouchAndTabs,
} from "./primitive-touch-and-tabs-contract"

const root = resolve(import.meta.dirname, "../../..")

describe("primitive touch-target apron & canonical Tabs static contract", () => {
  it("enforces zero after:-inset-* primitive clobbers, zero unlayered !important Tabs height/padding crushers, and monotonic raw role=tab allowlist across src/web/src/", () => {
    const report = validatePrimitiveTouchAndTabs(root)
    expect(report.scannedTsxCount).toBeGreaterThan(300)
    expect(report.scannedCssCount).toBeGreaterThan(40)
    expect(report.unusedRawTablistAllowlist).toEqual([])
    expect(report.rawTablistFiles).toEqual([
      "src/web/src/components/community/schedule/schedule-week-view.tsx",
      "src/web/src/components/community/shell/desktop-tabs/desktop-chat-pane.tsx",
    ])
    expect(report.violations).toEqual([])
  })

  it("rejects after:-inset-* clobbers on Button, IconButton, TabsTrigger, Switch, Checkbox, RadioGroupItem, SelectTrigger (including render={...}) while allowing raw <button>", () => {
    const bad = [
      "export function Demo() {",
      "  return (",
      "    <>",
      '      <Button size="icon-sm" className="max-sm:after:-inset-2" />',
      '      <IconButton tooltip="Close" size="icon-sm" className="after:-inset-1.5" />',
      '      <TabsTrigger value="a" className="after:inset-0">A</TabsTrigger>',
      '      <Switch className="after:-inset-y-2" />',
      '      <SelectTrigger className="after:-inset-2" />',
      '      <ToastPrimitive.Close render={<Button size="icon-sm" />} className="after:-inset-2" />',
      '      <button type="button" className="relative size-2 max-sm:after:-inset-4.5" />',
      '      <Checkbox className="after:hidden" />',
      "    </>",
      "  )",
      "}",
    ].join("\n")

    const { violations } = findTsxViolationsInSource("src/web/src/components/sample.tsx", bad)
    expect(violations.map((v) => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 4, rule: "no-primitive-after-inset-clobber" },
      { line: 5, rule: "no-primitive-after-inset-clobber" },
      { line: 6, rule: "no-primitive-after-inset-clobber" },
      { line: 7, rule: "no-primitive-after-inset-clobber" },
      { line: 8, rule: "no-primitive-after-inset-clobber" },
      { line: 9, rule: "no-primitive-after-inset-clobber" },
    ])
  })

  it("rejects raw role=tab / role=tablist outside tabs.tsx and the 2 allowlisted files", () => {
    const bad = [
      "export function CustomTabs() {",
      "  return (",
      '    <div role="tablist"><button type="button" role="tab">One</button></div>',
      "  )",
      "}",
    ].join("\n")

    const { violations, hasRawTablist } = findTsxViolationsInSource("src/web/src/components/custom-tabs.tsx", bad)
    expect(hasRawTablist).toBe(true)
    expect(violations.map((v) => v.rule)).toEqual([
      "no-raw-tablist-outside-primitive",
      "no-raw-tablist-outside-primitive",
    ])
  })

  it("rejects unlayered !important height/vertical-padding crushers on horizontal Tabs while allowing @layer rules, :only-of-type, vertical rails, and horizontal padding-inline", () => {
    const css = [
      '.alook-tn [data-slot="tabs-list"] { height: 24px !important; }',
      '.alook-tn [data-slot="tabs-trigger"] { padding-block: 0 !important; padding: 2px !important; }',
      '@layer components { [data-slot="tabs-trigger"] { height: 32px !important; } }',
      '.alook-tn [data-slot="tabs-list"]:has(> button[data-slot="tabs-trigger"]:only-of-type) { padding: 0 !important; }',
      '.alook-tn [data-slot="tabs-list"][data-orientation="vertical"] { padding: 0 !important; }',
      '.headerTabs :global([data-slot="tabs-trigger"]) { padding-inline: 10px !important; }',
    ].join("\n")

    const violations = findCssTabsCrusherViolationsInSource("src/web/src/components/brand/sample.css", css)
    expect(violations.map((v) => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 1, rule: "no-unlayered-important-tabs-crusher" },
      { line: 2, rule: "no-unlayered-important-tabs-crusher" },
      { line: 2, rule: "no-unlayered-important-tabs-crusher" },
    ])
  })

  it("rejects bare size-11 on IconButton (direct, conditional sm:hidden, const, &&, ternary)", () => {
    const bad = [
      'const BAD = "size-11 shrink-0"',
      'const ALSO_BAD = "-ml-3 size-11"',
      "export function BadIconButtons({ display, cond, compact }: {",
      "  display: string; cond: boolean; compact: boolean",
      "}) {",
      "  return (",
      "    <>",
      '      <IconButton tooltip="Bare" className="size-11" />',
      '      <IconButton tooltip="Bypass" className={cn("-ml-3 size-11", display === "viewport" && "sm:hidden")} />',
      '      <IconButton tooltip="Const" className={BAD} />',
      '      <IconButton tooltip="ConstBypass" className={cn(ALSO_BAD, cond && "sm:hidden")} />',
      '      <IconButton tooltip="AndUnguarded" className={cn("shrink-0", cond && "size-11")} />',
      '      <IconButton tooltip="Ternary" className={compact ? "size-11 shrink-0" : "text-muted-foreground"} />',
      '      <IconButton tooltip="SmSize11" className="size-11 sm:size-11" />',
      "    </>",
      "  )",
      "}",
    ].join("\n")

    const { violations } = findTsxViolationsInSource("src/web/src/components/sample-icon-bad.tsx", bad)
    expect(violations.map((v) => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 8, rule: "no-bare-icon-button-size-11" },
      { line: 9, rule: "no-bare-icon-button-size-11" },
      { line: 10, rule: "no-bare-icon-button-size-11" },
      { line: 11, rule: "no-bare-icon-button-size-11" },
      { line: 12, rule: "no-bare-icon-button-size-11" },
      { line: 13, rule: "no-bare-icon-button-size-11" },
      { line: 14, rule: "no-bare-icon-button-size-11" },
    ])
  })

  it("allows guarded IconButton size-11 variants and non-size-11 mobile/desktop ternaries", () => {
    const good = [
      'const GOOD_CONST = "size-11 shrink-0 sm:size-8"',
      "export function GoodIconButtons({ display, mobile, compact, cond }: {",
      "  display: string; mobile: boolean; compact: boolean; cond: boolean",
      "}) {",
      "  return (",
      "    <>",
      '      <IconButton tooltip="SmSize" className="size-11 sm:size-7" />',
      '      <IconButton tooltip="SmHidden" className="size-11 sm:hidden" />',
      '      <IconButton tooltip="MdHidden" className="size-11 md:hidden" />',
      '      <IconButton tooltip="Transparent" className="size-11 bg-transparent!" />',
      '      <IconButton tooltip="MaxSm" className="max-sm:size-11" />',
      '      <IconButton tooltip="TernarySize" className={mobile ? "size-11" : "size-7"} />',
      '      <IconButton tooltip="TernaryBg" className={compact ? "size-11 bg-transparent!" : GOOD_CONST} />',
      '      <IconButton',
      '        tooltip="BackFixed"',
      '        className={cn("-ml-3 size-11 sm:ml-0 sm:size-7", display === "viewport" && "sm:hidden")}',
      "      />",
      '      <IconButton tooltip="AndGuarded" className={cn("sm:size-7", cond && "size-11")} />',
      '      <IconButton tooltip="ConstGood" className={GOOD_CONST} />',
      "    </>",
      "  )",
      "}",
    ].join("\n")

    const { violations } = findTsxViolationsInSource("src/web/src/components/sample-icon-good.tsx", good)
    expect(violations).toEqual([])
  })
})

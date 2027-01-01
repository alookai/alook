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

  it("rejects visual h-11/min-h-11/size-11/[44px]/[2.75rem] bloat on Button, SelectTrigger, wrappers, ConfirmDialog, ToastAction, and buttonVariants (direct, local/imported const, obj.prop, .join, render, fake h-auto, ghost size=lg)", () => {
    const bad = [
      'const CTRL = "h-11 sm:h-8"',
      'const SELECT_CTRL = "data-[size=default]:h-11 sm:data-[size=default]:h-8"',
      'const STYLES = { btn: "min-h-11 sm:min-h-8", arbitrary: "h-[44px]", rem: "min-h-[2.75rem]" }',
      'function RuleSelect({ className }: { className: string }) { return <SelectTrigger className={className} /> }',
      'function ToastAction({ className, render = <Button /> }: { className?: string; render?: unknown }) {',
      '  return <ToastPrimitive.Action render={render} className={cn("h-11 sm:h-8", className)} />',
      "}",
      "export function BadButtons({ mobile }: { mobile: boolean }) {",
      "  return (",
      "    <>",
      '      <Button className="h-11 sm:h-8">Direct h-11</Button>',
      '      <Button size="sm" className="min-h-11 sm:min-h-8">Direct min-h-11</Button>',
      '      <Button size="icon" className="size-11 sm:size-8" />',
      '      <Button size="sm" className="max-sm:min-h-11">Max sm</Button>',
      '      <Button className={CTRL}>Local const</Button>',
      '      <Button className={IMPORTED_CTRL}>Imported const</Button>',
      '      <Button className={STYLES.btn}>Object prop</Button>',
      '      <Button className={STYLES.arbitrary}>Arbitrary 44px</Button>',
      '      <Button className={STYLES.rem}>Arbitrary 2.75rem</Button>',
      '      <Button className={["px-2", "h-11", "sm:h-8"].filter(Boolean).join(" ")}>Join</Button>',
      '      <Button variant="ghost" size="sm" className={cn("text-xs", mobile && "min-h-11")}>Mobile and</Button>',
      '      <Button variant="ghost" size="sm" className="h-auto w-full min-h-11 sm:min-h-0">Fake h-auto</Button>',
      '      <Button variant="ghost" size="sm" className="h-auto min-h-11">No w-full</Button>',
      '      <Button variant="ghost" size="lg" className="h-11">Ghost lg</Button>',
      '      <Button variant="link" size="lg" className="h-11">Link lg</Button>',
      '      <Button className="h-11 w-full">Unmarked lg</Button>',
      '      <SelectTrigger className={SELECT_CTRL} />',
      '      <RuleSelect className="data-[size=default]:h-11 w-full" />',
      '      <PopoverTrigger render={<Button variant="ghost" size="sm" />} className="min-h-11 sm:h-7" />',
      '      <ConfirmDialog actionClassName="min-h-11 sm:min-h-0" />',
      '      <AlertDialogAction className="h-11 sm:h-8">Confirm</AlertDialogAction>',
      '      <a className={cn(buttonVariants({ variant: "ghost", size: "lg" }), "h-11")}>Link CTA</a>',
      "    </>",
      "  )",
      "}",
    ].join("\n")

    const externalConsts = new Map([["IMPORTED_CTRL", "h-11 sm:h-8"]])
    const { violations } = findTsxViolationsInSource(
      "src/web/src/components/sample-bloated-bad.tsx",
      bad,
      externalConsts,
    )
    expect(violations.map((v) => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 6, rule: "no-bloated-primitive-height-11" },
      { line: 11, rule: "no-bloated-primitive-height-11" },
      { line: 12, rule: "no-bloated-primitive-height-11" },
      { line: 13, rule: "no-bloated-primitive-height-11" },
      { line: 14, rule: "no-bloated-primitive-height-11" },
      { line: 15, rule: "no-bloated-primitive-height-11" },
      { line: 16, rule: "no-bloated-primitive-height-11" },
      { line: 17, rule: "no-bloated-primitive-height-11" },
      { line: 18, rule: "no-bloated-primitive-height-11" },
      { line: 19, rule: "no-bloated-primitive-height-11" },
      { line: 20, rule: "no-bloated-primitive-height-11" },
      { line: 21, rule: "no-bloated-primitive-height-11" },
      { line: 22, rule: "no-bloated-primitive-height-11" },
      { line: 23, rule: "no-bloated-primitive-height-11" },
      { line: 24, rule: "no-bloated-primitive-height-11" },
      { line: 25, rule: "no-bloated-primitive-height-11" },
      { line: 26, rule: "no-bloated-primitive-height-11" },
      { line: 27, rule: "no-bloated-primitive-height-11" },
      { line: 28, rule: "no-bloated-primitive-height-11" },
      { line: 29, rule: "no-bloated-primitive-height-11" },
      { line: 30, rule: "no-bloated-primitive-height-11" },
      { line: 31, rule: "no-bloated-primitive-height-11" },
      { line: 32, rule: "no-bloated-primitive-height-11" },
    ])
  })

  it("allows canonical compact Button/SelectTrigger sizes, genuine B1 h-auto min-h-11 w-full card rows, and B2 unconditional non-ghost/non-link size=lg h-11 CTAs", () => {
    const good = [
      'const CTA_SIZE = "h-11 px-5"',
      "export function GoodButtons({ large }: { large: boolean }) {",
      "  return (",
      "    <>",
      '      <Button variant="outline">Create access code</Button>',
      '      <Button size="sm" className="min-w-11">Retry</Button>',
      '      <Button size="icon" aria-label="Logout" className="sm:h-9 sm:w-full" />',
      '      <SelectTrigger className="w-full" />',
      '      <Button variant="ghost" className="h-auto min-h-11 w-full justify-start rounded-xl p-3">Card row</Button>',
      '      <Button size="lg" className="h-11 w-full">Continue with email</Button>',
      '      <Button variant="outline" size="lg" className={CTA_SIZE}>Sign in</Button>',
      '      <Button size="lg" className="h-10 w-full">Uniform 40px overlay</Button>',
      '      <a className={cn(buttonVariants({ variant: "secondary", size: "lg" }), large ? "h-11 px-6" : "px-5")}>Hero CTA</a>',
      "    </>",
      "  )",
      "}",
    ].join("\n")

    const { violations } = findTsxViolationsInSource("src/web/src/components/sample-bloated-good.tsx", good)
    expect(violations).toEqual([])
  })
})

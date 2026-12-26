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
})

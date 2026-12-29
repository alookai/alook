import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  findDomTranslationSafetyViolationsInSource,
  validateDomTranslationSafety,
} from "./dom-translation-safety-contract"

const root = resolve(import.meta.dirname, "../../..")

describe("DOM reconciliation & browser translation safety contract", () => {
  it("enforces zero keyed providers (beyond documented post-auth allowlist) and zero translation-fragile bare JSX text across src/web/src/", () => {
    const report = validateDomTranslationSafety(root)
    expect(report.scannedFileCount).toBeGreaterThan(500)
    expect(report.unusedAllowlistEntries).toEqual([])
    expect(report.violations).toEqual([])
  })

  it("catches dynamic key on non-list Providers/Contexts while allowing list .map() and static keys", () => {
    const source = [
      "function Bad({ userId, items }: { userId: string; items: string[] }) {",
      "  return (",
      "    <>",
      "      <SessionProvider key={userId}><App /></SessionProvider>",
      "      <ThemeContext key={userId}><App /></ThemeContext>",
      '      <ThemeContext key="static-slot"><App /></ThemeContext>',
      "      {items.map((id) => <ItemProvider key={id}><Row /></ItemProvider>)}",
      "    </>",
      "  )",
      "}",
    ].join("\n")

    const violations = findDomTranslationSafetyViolationsInSource("src/web/src/sample.tsx", source)
    expect(violations.map((v) => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 4, rule: "no-keyed-provider" },
      { line: 5, rule: "no-keyed-provider" },
    ])
  })

  it("catches conditional bare text, mixed element/text ternaries, bare text around dynamic JSX, and split-word empty ternaries", () => {
    const source = [
      "function Fragile({ show, copied, count }: { show: boolean; copied: boolean; count: number }) {",
      "  return (",
      "    <div>",
      '      <span>{show && "Extra"}</span>',
      '      <span>{show ? "Shown" : null}</span>',
      '      <button>{copied ? <Check /> : "Copy"}</button>',
      '      <button>{copied ? <Check /> : <Copy />}{copied ? "Copied" : "Copy"}</button>',
      '      <button>{show && <Spinner />}Submit</button>',
      '      <span>Unread {count > 0 && <Badge>{count}</Badge>}</span>',
      '      <p>{count} machine{count === 1 ? "" : "s"}</p>',
      "    </div>",
      "  )",
      "}",
    ].join("\n")

    const violations = findDomTranslationSafetyViolationsInSource("src/web/src/fragile.tsx", source)
    expect(violations.map((v) => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 4, rule: "no-conditional-bare-text" },
      { line: 5, rule: "no-conditional-bare-text" },
      { line: 6, rule: "no-mixed-element-text-ternary" },
      { line: 7, rule: "no-bare-text-after-dynamic-jsx" },
      { line: 8, rule: "no-bare-text-after-dynamic-jsx" },
      { line: 9, rule: "no-bare-text-before-conditional-jsx" },
      { line: 10, rule: "no-split-word-empty-ternary" },
    ])
  })

  it("allows wrapped spans, static icon + ternary text, and non-translated subtrees (svg/code/pre/option/title/textarea/translate=no)", () => {
    const source = [
      "function Safe({ show, pending, copied, count }: { show: boolean; pending: boolean; copied: boolean; count: number }) {",
      "  return (",
      "    <div>",
      '      <span>{show ? <span>Extra</span> : null}</span>',
      '      <button>{copied ? <Check /> : <span>Copy</span>}</button>',
      '      <button>{copied ? <Check /> : <Copy />}<span>{copied ? "Copied" : "Copy"}</span></button>',
      '      <button><SaveIcon />{pending ? "Saving…" : "Save"}</button>',
      '      <span><span>Unread</span>{count > 0 && <Badge>{count}</Badge>}</span>',
      '      <p>{`${count} ${count === 1 ? "machine" : "machines"}`}</p>',
      '      <code>{show && "raw"}</code>',
      '      <pre>{show ? "a" : null}</pre>',
      '      <svg><text>{show && "label"}</text></svg>',
      '      <option>{show ? "Yes" : null}</option>',
      '      <title>{show && "Draft"}</title>',
      '      <textarea>{show && "value"}</textarea>',
      '      <span translate="no">{show && "untranslated"}</span>',
      "    </div>",
      "  )",
      "}",
    ].join("\n")

    const report = validateDomTranslationSafety(root, [{ file: "src/web/src/safe.tsx", source }])
    expect(report.scannedFileCount).toBe(1)
    expect(report.violations).toEqual([])
  })

  it("treats Paraglide m.*() and named #paraglide/messages calls as bare text while allowing wrapped spans and non-message helpers", () => {
    const badSource = [
      'import * as m from "#paraglide/messages"',
      'import { common_open_alook } from "#paraglide/messages"',
      'import { brand_hermes_alt } from "#paraglide/messages/brand_hermes_alt"',
      "function FragileParaglide({ show, copied }: { show: boolean; copied: boolean }) {",
      "  return (",
      "    <div>",
      "      <span>{show && m.common_action_try_again()}</span>",
      "      <button>{copied ? <Check /> : common_open_alook()}</button>",
      "      <button>{copied ? <Check /> : <Copy />}{copied ? m.common_done() : brand_hermes_alt()}</button>",
      "      <span>{m.common_action_try_again()}{show && <Badge />}</span>",
      "    </div>",
      "  )",
      "}",
    ].join("\n")

    const badViolations = findDomTranslationSafetyViolationsInSource("src/web/src/fragile-pg.tsx", badSource)
    expect(badViolations.map((v) => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 7, rule: "no-conditional-bare-text" },
      { line: 8, rule: "no-mixed-element-text-ternary" },
      { line: 9, rule: "no-bare-text-after-dynamic-jsx" },
      { line: 10, rule: "no-bare-text-before-conditional-jsx" },
    ])

    const safeSource = [
      'import * as m from "#paraglide/messages"',
      'import { renderBadge } from "./helpers"',
      "function SafeParaglide({ show, copied }: { show: boolean; copied: boolean }) {",
      "  return (",
      "    <div>",
      "      <span>{show ? <span>{m.common_action_try_again()}</span> : null}</span>",
      "      <button>{copied ? <Check /> : <span>{m.common_action_try_again()}</span>}</button>",
      "      <button>{copied ? <Check /> : <Copy />}<span>{m.common_action_try_again()}</span></button>",
      "      <span>{show && renderBadge()}</span>",
      "    </div>",
      "  )",
      "}",
    ].join("\n")

    const safeReport = validateDomTranslationSafety(root, [{ file: "src/web/src/safe-pg.tsx", source: safeSource }])
    expect(safeReport.violations).toEqual([])
  })
})

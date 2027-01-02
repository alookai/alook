import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  countHardcodedCopyInSource,
  findChineseGlossaryViolations,
  findCjkTrailingAsciiPeriodViolations,
  findDoublePeriodViolations,
  scanHardcodedCopyInSource,
  scanParaglideUsageAndIsolationInSource,
  validateHardcodedCopyRatchet,
  validateLocaleParityCatalog,
  validateMessagesCatalog,
  validateWebCopyHygiene,
  type HardcodedCopyRatchet,
} from "./web-copy-hygiene-contract"

const root = resolve(import.meta.dirname, "../../..")
const ratchet = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../fixtures/web-hardcoded-copy-ratchet.json"), "utf8"),
) as HardcodedCopyRatchet

describe("web copy hygiene, Paraglide tree-shaking, seo-guides isolation, and hardcoded-copy ratchet contract", () => {
  it("passes across the live repository with zero violations and pilot files locked at 0", { timeout: 60_000 }, () => {
    const report = validateWebCopyHygiene(root, ratchet)
    expect(report.scannedTsxCount).toBeGreaterThan(500)
    expect(report.scannedMessageKeyCount).toBeGreaterThan(50)
    expect(report.usedMessageKeyCount).toBe(report.scannedMessageKeyCount)
    expect(report.violations).toEqual([])
    for (const pilotFile of [
      "src/web/src/app/download/page.tsx",
      "src/web/src/components/download/download-page.tsx",
      "src/web/src/components/download/download-current-platform.tsx",
      "src/web/src/app/pricing/page.tsx",
      "src/web/src/app/pricing/pricing-client.tsx",
      "src/web/src/app/pricing/pricing-view.tsx",
      "src/web/src/components/community/channels/dm/dm-sidebar.tsx",
      "src/web/src/components/community/billing/billing-sheet.tsx",
      "src/web/src/components/community/billing/founder-plan-change-dialog.tsx",
      "src/web/src/components/community/billing/plan-upgrade-prompts.tsx",
      "src/web/src/components/community/bots/bot-list-view.tsx",
      "src/web/src/components/community/settings/user-settings.tsx",
    ]) {
      expect(report.hardcodedCountsByFile[pilotFile]).toBe(0)
      expect(ratchet.maxHardcodedByFile[pilotFile]).toBeUndefined()
    }
    expect(ratchet.maxHardcodedByFile).toEqual({})
    expect("blindSpotHardcodedByFile" in ratchet).toBe(false)
    expect(Object.values(report.hardcodedCountsByFile).every((count) => count === 0)).toBe(true)
  })

  it("validates messages/en.json schema, sorting, placeholders, CJK, jargon, duplicates, and action-label caps", () => {
    const badJson = JSON.stringify({
      z_unknown_prefix: "Hello",
      brand_empty: "   ",
      brand_cjk: "\u4f60\u597d Alook",
      brand_bad_brace: "Hello {name",
      brand_bad_placeholder: "Hello {123bad}",
      common_action_too_long: "Click here right now to save all your changes immediately",
      common_dup_a: "Save changes",
      common_dup_b: "Save changes",
      errors_ref_leak: "Something failed. Ref: abc-123",
      errors_internal_jargon: "Durable Object workerd traceId failed",
    })
    const result = validateMessagesCatalog(badJson)
    expect(result.violations.some((v) => v.includes('$schema'))).toBe(true)
    expect(result.violations.some((v) => v.includes("sorted lexicographically"))).toBe(true)
    expect(result.violations.some((v) => v.includes("z_unknown_prefix"))).toBe(true)
    expect(result.violations.some((v) => v.includes("must not be empty"))).toBe(true)
    expect(result.violations.some((v) => v.includes("CJK/Han"))).toBe(true)
    expect(result.violations.some((v) => v.includes("unbalanced opening brace"))).toBe(true)
    expect(result.violations.some((v) => v.includes("invalid placeholder"))).toBe(true)
    expect(result.violations.some((v) => v.includes("common_action_too_long"))).toBe(true)
    expect(result.violations.some((v) => v.includes("duplicate value"))).toBe(true)
    expect(result.violations.some((v) => v.includes("user-facing Ref:"))).toBe(true)
    expect(result.violations.some((v) => v.includes("internal trace/request ID"))).toBe(true)
    expect(result.violations.some((v) => v.includes("internal Cloudflare/runtime"))).toBe(true)

    const goodJson = JSON.stringify({
      $schema: "https://inlang.com/schema/inlang-message-format",
      common_action_save: "Save",
      common_greeting: "Hello, {name}!",
      tools_storage_note: "Stores local SQLite or JSON-RPC fixtures in browser.",
    })
    expect(validateMessagesCatalog(goodJson).violations).toEqual([])

    const homographJson = JSON.stringify({
      $schema: "https://inlang.com/schema/inlang-message-format",
      common_action_share: "Share",
      common_dup_c: "Duplicate",
      common_dup_d: "Duplicate",
      tools_cost_usage_col_share: "Share",
    })
    const homographResult = validateMessagesCatalog(homographJson, {
      duplicateAllowlist: new Set(["common_action_share", "tools_cost_usage_col_share"]),
    })
    expect(homographResult.violations).toHaveLength(1)
    expect(homographResult.violations[0]).toContain("common_dup_d")
  })

  it("bans `import { m }` and dynamic `m[expr]` while allowing `import * as m` and named imports", () => {
    const bad = scanParaglideUsageAndIsolationInSource(
      "src/web/src/components/bad.tsx",
      [
        'import { m } from "#paraglide/messages"',
        'import * as msg from "#paraglide/messages"',
        "export const a = m.common_save()",
        'export const b = msg["common_save"]()',
      ].join("\n"),
    )
    expect(bad.violations.some((v) => v.includes("import { m }"))).toBe(true)
    expect(bad.violations.some((v) => v.includes("dynamic message lookup"))).toBe(true)

    const good = scanParaglideUsageAndIsolationInSource(
      "src/web/src/components/good.tsx",
      [
        'import * as m from "#paraglide/messages"',
        'import { common_open_alook } from "#paraglide/messages"',
        'import { brand_hermes_alt } from "#paraglide/messages/brand_hermes_alt"',
        "export const a = m.common_action_try_again()",
        "export const b = common_open_alook()",
        "export const c = brand_hermes_alt()",
      ].join("\n"),
    )
    expect(good.violations).toEqual([])
    expect([...good.usedKeys].sort()).toEqual([
      "brand_hermes_alt",
      "common_action_try_again",
      "common_open_alook",
    ])

    const badSubpath = scanParaglideUsageAndIsolationInSource(
      "src/web/src/components/bad-subpath.tsx",
      [
        'import * as h from "#paraglide/messages/brand_hermes_alt"',
        'import { wrong_key } from "#paraglide/messages/brand_hermes_alt"',
        "export const x = [h, wrong_key]",
      ].join("\n"),
    )
    expect(badSubpath.violations.some((v) => v.includes("must use named import"))).toBe(true)
    expect(badSubpath.violations.some((v) => v.includes('expected "brand_hermes_alt"'))).toBe(true)
  })

  it("blocks seo-guides imports in client components and outside approved server SEO modules", () => {
    const clientHit = scanParaglideUsageAndIsolationInSource(
      "src/web/src/components/compare/bad-client.tsx",
      ['"use client"', 'import guides from "@/lib/seo/seo-guides"', "export const x = guides"].join("\n"),
    )
    expect(clientHit.violations.some((v) => v.includes('"use client"'))).toBe(true)

    const coreHit = scanParaglideUsageAndIsolationInSource(
      "src/web/src/components/home/hero-section.tsx",
      ['import { COMPARE_PAGES } from "@/lib/compare"', "export const x = COMPARE_PAGES"].join("\n"),
    )
    expect(coreHit.violations.some((v) => v.includes("outside approved"))).toBe(true)

    const serverOk = scanParaglideUsageAndIsolationInSource(
      "src/web/src/app/compare/page.tsx",
      ['import { COMPARE_PAGES } from "@/lib/compare"', "export const x = COMPARE_PAGES"].join("\n"),
    )
    expect(serverOk.violations).toEqual([])
  })

  it("catches unused and missing message keys", () => {
    const report = validateWebCopyHygiene(
      root,
      { schemaVersion: 1, policy: "test", maxHardcodedByFile: {} },
      {
        messagesJsonOverride: JSON.stringify({
          $schema: "https://inlang.com/schema/inlang-message-format",
          common_unused: "Unused",
          common_used: "Used",
        }),
        seoGuidesJsonOverride: null,
        usageFilesOverride: [
          {
            file: "src/web/src/sample.tsx",
            source: 'import * as m from "#paraglide/messages"\nexport const x = [m.common_used(), m.common_missing()]',
          },
        ],
        ratchetFilesOverride: [],
      },
    )
    expect(report.violations).toEqual([
      'Unused message key in src/web/messages/en.json: "common_unused". Remove it or wire a production caller.',
      'Missing message key referenced from #paraglide/messages: "common_missing" does not exist in src/web/messages/en.json.',
    ])
  })

  it("enforces monotonic hardcoded-copy ratchet (rejects new files, growth, and untightened shrinkage)", () => {
    expect(
      countHardcodedCopyInSource(
        "src/web/src/sample.tsx",
        `export function Demo() {
          return (
            <div>
              <h1>Welcome to workspace</h1>
              <input placeholder="Enter your email" />
              <code>raw code skipped</code>
              <span translate="no">untranslated skipped</span>
              <span>Alook</span>
            </div>
          )
        }`,
      ),
    ).toBe(2)

    const violations = validateHardcodedCopyRatchet(
      {
        "src/web/src/components/cleaned.tsx": 0,
        "src/web/src/components/grew.tsx": 5,
        "src/web/src/components/new-hardcoded.tsx": 1,
        "src/web/src/components/shrunk.tsx": 2,
      },
      {
        schemaVersion: 1,
        policy: "test",
        maxHardcodedByFile: {
          "src/web/src/components/cleaned.tsx": 3,
          "src/web/src/components/grew.tsx": 4,
          "src/web/src/components/missing.tsx": 2,
          "src/web/src/components/shrunk.tsx": 5,
        },
      },
    )
    expect(violations).toEqual([
      'Stale hardcoded-copy ratchet entry "src/web/src/components/cleaned.tsx": file now has 0 hardcoded strings; remove it from web-hardcoded-copy-ratchet.json.',
      'Hardcoded copy grew in "src/web/src/components/grew.tsx": actual=5, allowed=4. Move new copy into src/web/messages/en.json.',
      'Stale hardcoded-copy ratchet entry "src/web/src/components/missing.tsx": file no longer exists in guarded roots.',
      'Hardcoded-copy ratchet for "src/web/src/components/shrunk.tsx" can be tightened: actual=2, allowed=5; lower its cap in web-hardcoded-copy-ratchet.json.',
      'Unratcheted file "src/web/src/components/new-hardcoded.tsx" has 1 hardcoded UI string(s). Move copy into src/web/messages/en.json instead of adding to web-hardcoded-copy-ratchet.json.',
    ])
  })

  it("catches JSX-in-props, conditional expressions, and UI config objects without false positives", () => {
    const emptyLabelHit = scanHardcodedCopyInSource(
      "src/web/src/components/empty-label.tsx",
      `export function EmptyLabelLeaky({ cond }: { cond: boolean }) {
        return (
          <>
            <List emptyLabel="No items" />
            <List emptyLabel={cond ? "No matches found" : "No items yet"} />
          </>
        )
      }`,
    )
    expect(emptyLabelHit).toEqual({ base: 0, blindSpot: 3, total: 3 })

    const leaky = scanHardcodedCopyInSource(
      "src/web/src/components/leaky.tsx",
      `const TABS = [
        { id: "profile", label: "My Profile", description: "Manage your account" },
      ]
      export function Leaky({ busy, open }: { busy: boolean; open: boolean }) {
        return (
          <Shell
            actions={<button aria-label="New contact">Set up a bot</button>}
            navFooter={<button>Log Out</button>}
            tooltip={open ? "Collapse chats" : "Expand chats"}
            loadingText="Saving changes…"
          >
            <span>{busy ? "Opening…" : "Continue to checkout"}</span>
            <span>{open && "Expanded view"}</span>
          </Shell>
        )
      }`,
    )
    expect(leaky.base).toBe(0)
    expect(leaky.blindSpot).toBe(11)
    expect(leaky.total).toBe(11)

    const clean = scanHardcodedCopyInSource(
      "src/web/src/components/clean.tsx",
      `import { errors_lazy_target_app } from "#paraglide/messages/errors_lazy_target_app"
      const Panel = createPreloadableLazy(
        () => import("./panel"),
        undefined,
        { stage: "panel", displayLabel: errors_lazy_target_app },
      )
      const PALETTES = [
        { id: "cobalt", label: "Cobalt" },
        { id: "terracotta", label: "Terracotta" },
        { id: "matcha", label: "Matcha" },
        { id: "amber", label: "Amber" },
        { id: "slate", label: "Slate" },
        { id: "plum", label: "Plum" },
        { id: "tn", label: "Technostalgia" },
        { id: "cw", label: "Clean Warm" },
      ]
      export function Clean() {
        trackEvent({ label: "Hero CTA clicked" })
        console.warn("Debug message skipped")
        if (false) throw new Error("Internal failure skipped")
        return (
          <div translate="no" data-testid="demo-chat">
            <Shell actions={<button>Simulated demo reply</button>}>
              <span>{true ? "Simulated preview text" : "Fallback"}</span>
            </Shell>
            <span>Alook</span>
            <span>Discord</span>
            <span>Claude Code</span>
            <span>Codex</span>
            <span>Cursor</span>
            <span>GitHub</span>
            <span>Google</span>
            <input placeholder="npx @alook/daemon start" />
          </div>
        )
      }`,
    )
    expect(clean).toEqual({ base: 0, blindSpot: 0, total: 0 })

    const lazyAndTemplateLeaks = scanHardcodedCopyInSource(
      "src/web/src/components/lazy-leaks.tsx",
      `import * as m from "#paraglide/messages"
      import { errors_lazy_load_failed } from "#paraglide/messages/errors_lazy_load_failed"
      const BadA = createPreloadableLazy(() => import("./a"), undefined, { label: "Panel" })
      const BadB = createPreloadableLazy(() => import("./b"), undefined, { stage: "b", displayLabel: "Panel" })
      const BadC = createPreloadableLazy(
        () => import("./c"),
        undefined,
        { stage: "c", displayLabel: () => "Panel" },
      )
      export function View() {
        const a = errors_lazy_load_failed({ label: "the app" })
        const b = m.tools_context_seg_title({ label: "System baseline", tokens: "3.4K" })
        const okBrand = m.agents_rt_val_remote_anywhere_title({ name: "GitHub" })
        const okEngine = m.agents_rt_opencode_msg_1({ engine: "SQLite" })
        const okSentinel = m.community_settings_server_theme_custom_desc({ serverName: "\\u0000S\\u0000" })
        return (
          <div>
            <LazyFeedback control={{}} phase="failed" retry={() => {}} label="inbox" />
            <LazyRenderBoundary control={{}} displayLabel={() => "settings panel"}>
              <span>{a}{b}{okBrand}{okEngine}{okSentinel}</span>
            </LazyRenderBoundary>
          </div>
        )
      }`,
    )
    expect(lazyAndTemplateLeaks.blindSpot).toBe(7)
    expect(lazyAndTemplateLeaks.total).toBe(7)

    const retiredRatchetViolations = validateHardcodedCopyRatchet(
      {
        "src/web/src/components/a.tsx": 3,
        "src/web/src/components/b.tsx": 1,
      },
      {
        schemaVersion: 2,
        policy: "test",
        maxHardcodedByFile: {},
        blindSpotHardcodedByFile: { "src/web/src/components/a.tsx": 3 },
      } as HardcodedCopyRatchet,
    )
    expect(retiredRatchetViolations.some((v) => v.includes('Retired "blindSpotHardcodedByFile"'))).toBe(true)
    expect(retiredRatchetViolations.some((v) => v.includes("Unratcheted") && v.includes("a.tsx"))).toBe(true)
    expect(retiredRatchetViolations.some((v) => v.includes("Unratcheted") && v.includes("b.tsx"))).toBe(true)
  })

  it("enforces 100% key parity, placeholder parity, non-empty, sorting, and anti-jargon on non-en locale catalogs", () => {
    const baseRecord = {
      $schema: "https://inlang.com/schema/inlang-message-format",
      common_action_save: "Save",
      common_greeting: "Hello {name}, {count} left",
      common_retry: "Retry",
    }

    const badZh = JSON.stringify({
      common_retry: "   ",
      common_greeting: "\u4f60\u597d {wrong}",
      common_orphan: "Extra",
    })
    const badResult = validateLocaleParityCatalog("zh-CN", badZh, baseRecord)
    expect(badResult.violations.some((v) => v.includes("$schema"))).toBe(true)
    expect(badResult.violations.some((v) => v.includes("sorted lexicographically"))).toBe(true)
    expect(badResult.violations.some((v) => v.includes('missing key "common_action_save"'))).toBe(true)
    expect(badResult.violations.some((v) => v.includes('orphan key "common_orphan"'))).toBe(true)
    expect(badResult.violations.some((v) => v.includes("must not be empty"))).toBe(true)
    expect(badResult.violations.some((v) => v.includes("placeholder mismatch"))).toBe(true)

    // Non-en catalogs allow CJK and shared translated values while enforcing exact keys + {params}.
    const goodZh = JSON.stringify({
      $schema: "https://inlang.com/schema/inlang-message-format",
      common_action_save: "\u4fdd\u5b58",
      common_greeting: "\u4f60\u597d {name}\uff0c\u5269\u4f59 {count}",
      common_retry: "\u4fdd\u5b58",
    })
    expect(validateLocaleParityCatalog("zh-CN", goodZh, baseRecord).violations).toEqual([])
  })

  it("blocks Machine/Server/Thread/DM in zh-CN & zh-TW while keeping tech phrases and placeholders", () => {
    const baseRecord = {
      $schema: "https://inlang.com/schema/inlang-message-format",
      common_alook_machine: "Alook Machine",
      common_alook_server: "Alook Server",
      common_cjk_dm: "Open DM",
      common_cjk_machine: "Add machine",
      common_cli_prose_machine: "CLI daemon machine status",
      common_cli_prose_server: "CLI server status",
      common_digit_dms: "2DMs",
      common_dup_server: "Server and server",
      common_lower_dm: "Send dm",
      common_lower_machine: "Pair machine",
      common_machines: "Machines",
      common_mcp_and_bare: "MCP Server in Server",
      common_mixed_placeholder: "Machine: {machine}",
      common_servers: "Servers",
      common_subthread: "Sub-thread",
      common_threads: "Threads",
    }

    const badZhPayload = JSON.stringify({
      $schema: "https://inlang.com/schema/inlang-message-format",
      common_alook_machine: "Alook Machine \u89c6\u56fe",
      common_alook_server: "Alook Server \u5217\u8868",
      common_cjk_dm: "\u6253\u5f00DM",
      common_cjk_machine: "\u6dfb\u52a0Machine",
      common_cli_prose_machine: "alook daemon: Machine",
      common_cli_prose_server: "alook status (Server)",
      common_digit_dms: "\u6536\u5230 2DMs",
      common_dup_server: "Server \u4e0e server",
      common_lower_dm: "\u53d1\u9001 dm",
      common_lower_machine: "\u914d\u5bf9 machine",
      common_machines: "\u66f4\u65b0 Machines",
      common_mcp_and_bare: "MCP Server \u4e0e Server",
      common_mixed_placeholder: "Machine\uff1a{machine}",
      common_servers: "\u6240\u6709 Servers",
      common_subthread: "\u6253\u5f00 Sub-thread",
      common_threads: "\u67e5\u770b Threads",
    })

    for (const locale of ["zh-CN", "zh-TW"] as const) {
      const result = validateLocaleParityCatalog(locale, badZhPayload, baseRecord)
      expect(result.violations).toHaveLength(16)
      for (const key of Object.keys(baseRecord).filter((k) => k !== "$schema")) {
        expect(result.violations.some((v) => v.includes(`"${key}"`)), `${locale}:${key}`).toBe(true)
      }
    }

    const allowedRecord = {
      $schema: "https://inlang.com/schema/inlang-message-format",
      common_backtick_cli: "Run `alook server list`",
      common_cli_flags: "Use --server and --machine",
      common_english_terms: "Bot Agent Alook Page Alook Discord CLI API MCP SSH OAuth Markdown Token",
      common_localized: "Localized copy",
      common_lower_cli: "Run alook server list --machine dev-1 or npx @alook/app onboard",
      common_mcp_plural: "MCP Servers",
      common_mcp_singular: "MCP Server",
      common_mcp_tw: "MCP server",
      common_non_matching: "Admin cmd README",
      common_path_ref: "Open path ref",
      common_placeholders: "Sync {machine} {machineName} {server} {serverName}",
      common_url: "See https://example.com/server/thread",
    }

    const goodZhCn = JSON.stringify({
      $schema: "https://inlang.com/schema/inlang-message-format",
      common_backtick_cli: "\u8fd0\u884c `alook server list` \u67e5\u770b",
      common_cli_flags: "\u4f7f\u7528 --server \u548c --machine \u53c2\u6570",
      common_english_terms: "Bot Agent Alook Page Alook Discord CLI API MCP SSH OAuth Markdown Token",
      common_localized: "\u8bbe\u5907\u3001\u670d\u52a1\u5668\u3001\u8bdd\u9898\u4e0e\u79c1\u4fe1",
      common_lower_cli: "\u8fd0\u884c alook server list --machine dev-1 \u6216 npx @alook/app onboard",
      common_mcp_plural: "\u70ed\u95e8 MCP Servers",
      common_mcp_singular: "\u914d\u7f6e MCP Server",
      common_mcp_tw: "\u914d\u7f6e MCP \u4f3a\u670d\u5668",
      common_non_matching: "Admin cmd README",
      common_path_ref: `\u67e5\u770b /${".dm"}/alice \u8def\u5f84`,
      common_placeholders: "\u540c\u6b65 {machine} {machineName} {server} {serverName}",
      common_url: "\u8bbf\u95ee https://example.com/server/thread \u67e5\u770b",
    })
    expect(validateLocaleParityCatalog("zh-CN", goodZhCn, allowedRecord).violations).toEqual([])
    expect(validateLocaleParityCatalog("zh-TW", goodZhCn, allowedRecord).violations).toEqual([])

    // Non-Chinese locales (ja, ko) are unaffected by the Chinese glossary guard.
    for (const otherLocale of ["ja", "ko"] as const) {
      expect(findChineseGlossaryViolations(otherLocale, "common_test", "Machine Server Thread DM")).toEqual([])
    }
  })

  it("enforces standalone Save button hygiene, 5-locale homograph separation, and Trusted Devices glossary", () => {
    const readLocale = (code: string) =>
      JSON.parse(readFileSync(resolve(root, `src/web/messages/${code}.json`), "utf8")) as Record<string, string>
    const catalogs = {
      en: readLocale("en"),
      "zh-CN": readLocale("zh-CN"),
      "zh-TW": readLocale("zh-TW"),
      ja: readLocale("ja"),
      ko: readLocale("ko"),
    }

    for (const [locale, dict] of Object.entries(catalogs)) {
      const save = dict.common_action_save
      expect(save, `${locale}.common_action_save`).toBeTruthy()
      expect(save, `${locale}.common_action_save`).toBe(save.trim())
      expect(save, `${locale}.common_action_save`).not.toMatch(/[:\uFF1A]$/)
    }

    const zhCn = catalogs["zh-CN"]
    expect(zhCn.community_settings_channel_type_label).toBe("\u7c7b\u578b")
    expect(catalogs.ja.community_settings_channel_type_label).toBe("\u7a2e\u985e")
    expect(zhCn.community_settings_server_tab_active_members).toBe("\u5f53\u524d\u6210\u5458")
    expect(zhCn.community_bots_pii_status_on).toBe("\u5df2\u542f\u7528")
    expect(zhCn.community_machines_accounts_badge_active).toBe("\u5f53\u524d\u4f7f\u7528")
    expect(zhCn.community_bots_quota_live_button).toBe("\u5b9e\u65f6")
    expect(zhCn.community_social_email_to).toBe("\u6536\u4ef6\u4eba")
    expect(zhCn.community_settings_computer_use_tab).toBe("\u7535\u8111\u64cd\u63a7")
    expect(catalogs["zh-TW"].community_settings_computer_use_tab).toBe("\u96fb\u8166\u64cd\u63a7")
    expect(catalogs.ko.community_settings_computer_use_tab).toBe("\ucef4\ud4e8\ud130 \uc81c\uc5b4")

    const trustedKeys = Object.keys(zhCn).filter((k) =>
      k.startsWith("community_machines_trusted_")
      || k.startsWith("community_machines_protection_")
      || k.startsWith("community_machines_approve_"),
    )
    expect(trustedKeys.length).toBeGreaterThan(20)
    for (const key of trustedKeys) {
      expect(zhCn[key], key).not.toContain("\u673a\u5668\u4eba")
      expect(zhCn[key], key).not.toContain("\u673a\u5668")
    }
  })

  it("blocks doubled periods across all 5 locale catalogs while allowing ellipses, URLs, and code spans", () => {
    const baseRecord = {
      $schema: "https://inlang.com/schema/inlang-message-format",
      common_double_ascii: "Something failed..",
      common_double_cjk: "Failed。。",
      common_ellipsis_ok: "Loading...",
      common_inline_code_ok: "Run `cd ..` to go up.",
      common_mixed_en_cjk: "Failed.。",
      common_mixed_cjk_en: "Failed。.",
      common_path_ok: "Open /a/../b for details.",
      common_url_ok: "See https://example.com/a..b for details.",
    }

    const enResult = validateMessagesCatalog(JSON.stringify(baseRecord))
    for (const badKey of [
      "common_double_ascii",
      "common_double_cjk",
      "common_mixed_en_cjk",
      "common_mixed_cjk_en",
    ]) {
      expect(
        enResult.violations.some((v) => v.includes(`"${badKey}"`) && v.includes("doubled period")),
        badKey,
      ).toBe(true)
    }
    for (const okKey of [
      "common_ellipsis_ok",
      "common_inline_code_ok",
      "common_path_ok",
      "common_url_ok",
    ]) {
      expect(enResult.violations.some((v) => v.includes(`"${okKey}"`)), okKey).toBe(false)
    }

    const cleanBase = {
      $schema: "https://inlang.com/schema/inlang-message-format",
      common_a: "First",
      common_b: "Second",
      common_c: "Third",
      common_d: "Fourth",
      common_e: "Fifth",
    }
    const badLocalePayload = JSON.stringify({
      $schema: "https://inlang.com/schema/inlang-message-format",
      common_a: "\u5931\u8d25\u3002\u3002",
      common_b: "\u5931\u8d25..",
      common_c: "\u5931\u8d25.\u3002",
      common_d: "\u5931\u8d25\u3002.",
      common_e: "\u52a0\u8f7d\u4e2d... `cd ..` https://example.com/a..b",
    })
    for (const locale of ["zh-CN", "zh-TW", "ja", "ko"] as const) {
      const res = validateLocaleParityCatalog(locale, badLocalePayload, cleanBase)
      expect(res.violations, locale).toHaveLength(4)
      expect(res.violations.every((v) => v.includes("doubled period")), locale).toBe(true)
    }

    expect(findDoublePeriodViolations("messages/en.json", "k", "Wait...")).toEqual([])
    expect(findDoublePeriodViolations("messages/en.json", "k", "Wait..")).toHaveLength(1)
  })

  it("blocks trailing ASCII periods in CJK catalogs and hardcoded terminal punctuation in localized JSX", () => {
    for (const locale of ["zh-CN", "zh-TW", "ja"] as const) {
      expect(
        findCjkTrailingAsciiPeriodViolations(
          `messages/${locale}.json`,
          locale,
          "common_bad",
          "\u540c\u610f\u9690\u79c1\u653f\u7b56.",
        ),
      ).toHaveLength(1)
      expect(
        findCjkTrailingAsciiPeriodViolations(
          `messages/${locale}.json`,
          locale,
          "common_ok_cjk",
          "\u540c\u610f\u9690\u79c1\u653f\u7b56\u3002",
        ),
      ).toEqual([])
      expect(
        findCjkTrailingAsciiPeriodViolations(
          `messages/${locale}.json`,
          locale,
          "common_ok_ellipsis",
          "\u52a0\u8f7d\u4e2d...",
        ),
      ).toEqual([])
      expect(
        findCjkTrailingAsciiPeriodViolations(
          `messages/${locale}.json`,
          locale,
          "common_ok_corp",
          "\u00a9 2026 MEMODB PTE. LTD.",
        ),
      ).toEqual([])
      expect(
        findCjkTrailingAsciiPeriodViolations(
          `messages/${locale}.json`,
          locale,
          "common_ok_cjk_corp",
          "\u7531 Alook Inc.",
        ),
      ).toEqual([])
    }
    expect(
      findCjkTrailingAsciiPeriodViolations("messages/ko.json", "ko", "common_ko", "\uc57d\uad00."),
    ).toEqual([])
    expect(
      findCjkTrailingAsciiPeriodViolations("messages/en.json", "en", "common_en", "Privacy Policy."),
    ).toEqual([])

    const badExpr = scanParaglideUsageAndIsolationInSource(
      "src/web/src/app/(auth)/sign-in/demo.tsx",
      [
        'import * as m from "#paraglide/messages"',
        'export const C = () => (',
        '  <p>{m.auth_terms_prefix()}<a href="/p">{m.legal_privacy_title()}</a>{"."}</p>',
        ")",
      ].join("\n"),
    )
    expect(badExpr.violations.some((v) => v.includes('hardcodes trailing ASCII punctuation {"."}'))).toBe(true)

    const badQuestion = scanParaglideUsageAndIsolationInSource(
      "src/web/src/components/home/demo.tsx",
      [
        'import * as m from "#paraglide/messages"',
        "export const C = () => (",
        "  <h2>{m.home_use_cases_heading_prefix()}<span>{m.home_use_cases_heading_accent()}</span>?</h2>",
        ")",
      ].join("\n"),
    )
    expect(badQuestion.violations.some((v) => v.includes('hardcodes trailing ASCII punctuation "?"'))).toBe(true)

    const goodLocalized = scanParaglideUsageAndIsolationInSource(
      "src/web/src/app/(auth)/sign-in/demo.tsx",
      [
        'import * as m from "#paraglide/messages"',
        "export const C = () => (",
        '  <p>{m.auth_terms_prefix()}<a href="/p">{m.legal_privacy_title()}</a>{m.common_sentence_period()}</p>',
        ")",
      ].join("\n"),
    )
    expect(goodLocalized.violations).toEqual([])

    const toolsSeoExempt = scanParaglideUsageAndIsolationInSource(
      "src/web/src/app/tools/demo/page.tsx",
      [
        'import { tools_guide_link_try_alook_free } from "#paraglide/messages/tools_guide_link_try_alook_free"',
        'export const P = () => <p><a href="/">{tools_guide_link_try_alook_free()}</a>.</p>',
      ].join("\n"),
    )
    expect(toolsSeoExempt.violations).toEqual([])
  })
})

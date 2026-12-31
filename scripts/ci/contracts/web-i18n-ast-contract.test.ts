import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  isRatchetedCopyFile,
  scanHardcodedCopyInSource,
} from "./web-copy-hygiene-contract"
import {
  isAppRuntimeI18nScope,
  scanWebI18nRuntimeInSource,
  validateWebI18nRuntime,
} from "./web-i18n-ast-contract"

const root = resolve(import.meta.dirname, "../../..")

describe("web i18n AST hardening rules (9 blind-spot classes)", () => {
  it("passes across the live repository with zero runtime i18n violations", { timeout: 60_000 }, () => {
    const report = validateWebI18nRuntime(root)
    expect(report.scannedFileCount).toBeGreaterThan(1000)
    expect(report.violations).toEqual([])
  })

  it("Rules 1-2: expands guarded directories and .ts files while skipping non-UI data boundaries", () => {
    expect(isRatchetedCopyFile("src/web/src/hooks/community/use-bot-pii.ts", "use-bot-pii.ts")).toBe(true)
    expect(isRatchetedCopyFile("src/web/src/lib/community/bots/quota-helpers.ts", "quota-helpers.ts")).toBe(true)
    expect(isRatchetedCopyFile("src/web/src/stores/community/ws-store.ts", "ws-store.ts")).toBe(true)
    expect(isRatchetedCopyFile("src/web/src/contexts/community-context.tsx", "community-context.tsx")).toBe(true)
    expect(
      isRatchetedCopyFile(
        "src/web/src/components/community/bots/bot-list-controller.ts",
        "bot-list-controller.ts",
      ),
    ).toBe(true)

    expect(isRatchetedCopyFile("src/web/src/app/api/health/route.ts", "route.ts")).toBe(false)
    expect(isRatchetedCopyFile("src/web/src/app/_og/og-card.tsx", "og-card.tsx")).toBe(false)
    expect(isRatchetedCopyFile("src/web/src/lib/seo/seo-guides.ts", "seo-guides.ts")).toBe(false)
    expect(
      isRatchetedCopyFile(
        "src/web/src/lib/tools/agent-rules-converter.ts",
        "agent-rules-converter.ts",
      ),
    ).toBe(false)
    expect(isRatchetedCopyFile("src/web/src/lib/compare.ts", "compare.ts")).toBe(false)
    expect(isRatchetedCopyFile("src/web/src/lib/community/platform-link.ts", "platform-link.ts")).toBe(false)
    expect(isRatchetedCopyFile("src/web/src/lib/theme/registry.ts", "registry.ts")).toBe(false)
    expect(isRatchetedCopyFile("src/web/src/hooks/community/use-bot-pii.test.ts", "use-bot-pii.test.ts")).toBe(false)
  })

  it("Rules 3-5: catches default params, array props, expanded UI props, and toast/error helpers", () => {
    const defaultParamHits = scanHardcodedCopyInSource(
      "src/web/src/components/community/dialog.tsx",
      `export function Dialog({
        cancelLabel = "Cancel",
        closeTooltip = "Close panel",
        bullets = ["First rule", "Second rule"],
      }: { cancelLabel?: string; closeTooltip?: string; bullets?: string[] }) {
        return <div flowLabel="Data flow" errorMessage="Something broke" retryLabel="Try again" />
      }
      export function helper(emptyMessage = "Nothing here", label = "Loading") {
        return [emptyMessage, label]
      }`,
    )
    expect(defaultParamHits.total).toBe(9)

    // Non-TSX .ts bare `label` param for internal logging stays clean while explicit UI copy params still flag.
    const tsHelper = scanHardcodedCopyInSource(
      "src/web/src/lib/community/bots/cache.ts",
      `export function retire(label = "Cache retirement failed", errorMessage = "Could not load cache") {
        console.error(label)
        return errorMessage
      }`,
    )
    expect(tsHelper.total).toBe(1)

    // App-scoped `intro` & `subtitle` flag in community/app scope, not in public SEO tool pages.
    const appIntro = scanHardcodedCopyInSource(
      "src/web/src/components/community/bots/panel.tsx",
      `export const cfg = { intro: "Manage local filters", subtitle: "Updated weekly", body: "## New slide" }`,
    )
    expect(appIntro.total).toBe(3)
    const publicSeoIntro = scanHardcodedCopyInSource(
      "src/web/src/app/tools/demo/page.tsx",
      `export const cfg = { intro: "English SEO guide intro", subtitle: "SEO tool subtitle" }`,
    )
    expect(publicSeoIntro.total).toBe(0)

    // Rule 5: toast, toast.<method>, toastApiError, getErrorMessage; commitSilentGenericBootError & console stay clean.
    const toastHits = scanHardcodedCopyInSource(
      "src/web/src/hooks/community/use-actions.ts",
      `export function act(err: unknown) {
        toast("Saved changes")
        toast.success("Bot created")
        toast.error("Failed to save")
        toast.info("Already synced")
        toast.warning("Connection unstable")
        toastApiError(err, "Failed to update privacy")
        const msg = getErrorMessage(err, "Could not load models")
        commitSilentGenericBootError("Desktop account sync failed (account_sync_failed)")
        console.error("Internal debug note")
        return msg
      }`,
    )
    expect(toastHits.total).toBe(7)
  })

  it("Rules 6-7: tightens single-word/short-uppercase UI copy and scans SVG text/tspan/title & aria-label", () => {
    const singleWordHits = scanHardcodedCopyInSource(
      "src/web/src/components/community/status.tsx",
      `export function Status({ n }: { n: number }) {
        return (
          <div>
            <span>DM</span>
            <span>NEW</span>
            <span>unavailable</span>
            <span>{n === 1 ? "task" : "tasks"}</span>
            <span>replies</span>
            <span>never</span>
            <span>expired</span>
            <span>running</span>
          </div>
        )
      }`,
    )
    expect(singleWordHits.total).toBe(9)

    const cleanTokens = scanHardcodedCopyInSource(
      "src/web/src/components/community/tokens.tsx",
      `export function Tokens() {
        return (
          <div>
            <span>FAQ</span>
            <span>AI</span>
            <span>GIF</span>
            <span>ESC</span>
            <span>DPA</span>
            <span>tok</span>
            <span>npm</span>
            <span>{true ? "true" : "false"}</span>
          </div>
        )
      }`,
    )
    expect(cleanTokens.total).toBe(0)

    const svgHits = scanHardcodedCopyInSource(
      "src/web/src/components/pricing/dots.tsx",
      `export function Diagram({ count }: { count: number }) {
        return (
          <>
            <svg role="img" aria-label={\`\${count} bot slots\`}>
              <title>Bot capacity chart</title>
              <text x="0" y="10">private</text>
              <text x="0" y="20"><tspan>Only messages leave</tspan></text>
              <path d="M0 0 L10 10" />
            </svg>
            <svg translate="no" aria-label="Skipped decorative brand art">
              <text x="0" y="10">Skipped SVG text</text>
            </svg>
          </>
        )
      }`,
    )
    expect(svgHits.total).toBe(4)
  })

  it("Rule 8: guards @alook/shared UI constants lexically while honoring THEME_PALETTE_PRESETS, BUILTIN_MEMES, fix-prompt", () => {
    const bad = scanWebI18nRuntimeInSource(
      "src/web/src/components/community/bad-shared.tsx",
      `import {
        NOTIF_LEVELS,
        HUMAN_STATUS_PRESETS,
        BOT_WEBHOOK_PROVIDER_META,
        formatBotErrorTitle,
        formatReasoningEffortLabel,
      } from "@alook/shared"
      export function Bad(provider: "github", code: string) {
        const meta = BOT_WEBHOOK_PROVIDER_META[provider]
        const { setupSteps } = BOT_WEBHOOK_PROVIDER_META[provider]
        const a = meta.shortDescription
        const b = BOT_WEBHOOK_PROVIDER_META[provider].label
        const c = NOTIF_LEVELS.map((l) => l.label + l.hint)
        const d = NOTIF_LEVELS.map(({ label, hint }) => label + hint)
        const e = NOTIF_LEVELS[0].hint
        const f = HUMAN_STATUS_PRESETS.map((p) => p.text)
        const g = formatBotErrorTitle(code)
        const h = formatReasoningEffortLabel("high")
        return [a, b, c, d, e, f, g, h, setupSteps]
      }`,
    )
    expect(bad.sharedConstantViolations).toHaveLength(11)

    // Lexical scoping: structural uses of NOTIF_LEVELS/BOT_WEBHOOK_PROVIDER_META and unrelated callback `l.label` stay clean.
    const good = scanWebI18nRuntimeInSource(
      "src/web/src/components/community/good-shared.tsx",
      `import {
        NOTIF_LEVELS,
        BOT_WEBHOOK_PROVIDER_META,
        THEME_PALETTE_PRESETS,
        BUILTIN_MEMES,
        formatBotErrorFixPrompt,
      } from "@alook/shared"
      export function Good(provider: "github") {
        const meta = BOT_WEBHOOK_PROVIDER_META[provider]
        const cat = meta.category
        const options = NOTIF_LEVELS.map((l) => ({ value: l.display, label: "mapped", hint: "mapped" }))
        const rendered = options.map((l) => l.label + l.hint)
        const palette = THEME_PALETTE_PRESETS.cobalt.label
        const memes = BUILTIN_MEMES.length
        const prompt = formatBotErrorFixPrompt({ code: "error" } as never)
        return [cat, rendered, palette, memes, prompt]
      }`,
    )
    expect(good.sharedConstantViolations).toEqual([])

    // Canonical mapper owners may read raw fields.
    const ownerOk = scanWebI18nRuntimeInSource(
      "src/web/src/lib/community/bots/webhook-provider-copy.ts",
      `import { BOT_WEBHOOK_PROVIDER_META } from "@alook/shared"
      export const getLabel = (p: "github") => BOT_WEBHOOK_PROVIDER_META[p].label`,
    )
    expect(ownerOk.sharedConstantViolations).toEqual([])
  })

  it("Rule 9A: blocks module-top-level Paraglide calls in App/Runtime + PR 1 freeze-fixed files while allowing thunks/getters/SSR metadata", () => {
    for (const file of [
      "src/web/src/components/privacy/privacy-policy-content.tsx",
      "src/web/src/lib/terms.ts",
      "src/web/src/lib/dpa.ts",
      "src/web/src/lib/auth-failure.ts",
      "src/web/src/components/home/hero-download-cta.tsx",
      "src/web/src/components/community/bots/panel.tsx",
      "src/web/src/hooks/community/use-bots.ts",
    ]) {
      expect(isAppRuntimeI18nScope(file), file).toBe(true)
      const hit = scanWebI18nRuntimeInSource(
        file,
        `import * as m from "#paraglide/messages"
        import { common_action_save } from "#paraglide/messages/common_action_save"
        export const FROZEN_A = m.common_action_save()
        export const FROZEN_B = common_action_save()`,
      )
      expect(hit.topLevelFreezeViolations, file).toHaveLength(2)
    }

    const lazyOk = scanWebI18nRuntimeInSource(
      "src/web/src/lib/terms.ts",
      `import * as m from "#paraglide/messages"
      import { common_action_save } from "#paraglide/messages/common_action_save"
      export const getCopy = () => ({ a: m.common_action_save(), b: common_action_save() })
      export const obj = { get title() { return m.common_action_save() } }`,
    )
    expect(lazyOk.topLevelFreezeViolations).toEqual([])

    const ssrMetadataOk = scanWebI18nRuntimeInSource(
      "src/web/src/app/(auth)/layout.tsx",
      `import * as m from "#paraglide/messages"
      export const metadata = { title: m.auth_meta_title() }`,
    )
    expect(ssrMetadataOk.topLevelFreezeViolations).toEqual([])

    // Deferred public client files stay outside App/Runtime scope (0 allowlist entries).
    const deferredPublic = scanWebI18nRuntimeInSource(
      "src/web/src/components/home/landing-feature-gallery.tsx",
      `"use client"
      import * as m from "#paraglide/messages"
      export const ITEMS = [m.home_feature_product_desc()]`,
    )
    expect(deferredPublic.topLevelFreezeViolations).toEqual([])
  })

  it("Rule 9B: blocks module-level Intl freeze and implicit/en-US locale drift while allowing getLocale, resolvedOptions, and shortOffset", () => {
    const bad = scanWebI18nRuntimeInSource(
      "src/web/src/lib/community/bots/format.ts",
      `const FROZEN = new Intl.DateTimeFormat(getLocale(), { month: "short" })
      export function fmt(d: Date, n: number) {
        const a = new Intl.DateTimeFormat(undefined, { month: "short" }).format(d)
        const b = new Intl.NumberFormat("en-US").format(n)
        const c = n.toLocaleString()
        const e = d.toLocaleDateString("en-US")
        return [FROZEN.format(d), a, b, c, e]
      }`,
    )
    expect(bad.intlDriftViolations).toHaveLength(5)

    const good = scanWebI18nRuntimeInSource(
      "src/web/src/components/community/schedule/schedule-date.ts",
      `import { getLocale } from "#paraglide/runtime"
      export function fmt(d: Date, n: number, currency: string) {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
        const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits
        const offset = new Intl.DateTimeFormat("en-US", { timeZoneName: "shortOffset" }).format(d)
        const loc = new Intl.DateTimeFormat(getLocale(), { month: "short" }).format(d)
        const num = n.toLocaleString(getLocale())
        return [tz, digits, offset, loc, num]
      }`,
    )
    expect(good.intlDriftViolations).toEqual([])
  })
})

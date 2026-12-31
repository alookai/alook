import { afterEach, describe, expect, it } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { BOT_WEBHOOK_PROVIDER_META, BOT_WEBHOOK_PROVIDERS } from "@alook/shared"
import { getWebhookProviderCopy, getWebhookProviderLabel } from "./webhook-provider-copy"

describe("webhook-provider-copy", () => {
  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("matches BOT_WEBHOOK_PROVIDER_META copy 1:1 in English for every provider", () => {
    setLocale("en", { reload: false })
    for (const provider of BOT_WEBHOOK_PROVIDERS) {
      const meta = BOT_WEBHOOK_PROVIDER_META[provider]
      const copy = getWebhookProviderCopy(provider)
      expect(getWebhookProviderLabel(provider)).toBe(meta.label)
      expect(copy).toEqual({
        label: meta.label,
        shortDescription: meta.shortDescription,
        defaultNamePlaceholder: meta.defaultNamePlaceholder,
        secretLabel: meta.secretLabel,
        secretPlaceholder: meta.secretPlaceholder,
        setupSteps: meta.setupSteps,
      })
    }
  })

  it("resolves live localized copy after switching locale without top-level freeze", () => {
    setLocale("zh-CN", { reload: false })
    expect(getWebhookProviderLabel("generic")).toBe(m.community_bots_webhook_provider_generic_label())
    expect(getWebhookProviderLabel("github")).toBe("GitHub")

    for (const provider of BOT_WEBHOOK_PROVIDERS) {
      const copy = getWebhookProviderCopy(provider)
      expect(copy.label.length).toBeGreaterThan(0)
      expect(copy.shortDescription.length).toBeGreaterThan(0)
      expect(copy.defaultNamePlaceholder.length).toBeGreaterThan(0)
      expect(copy.secretLabel.length).toBeGreaterThan(0)
      expect(copy.setupSteps.length).toBeGreaterThan(0)
    }

    const feishu = getWebhookProviderCopy("feishu")
    expect(feishu.shortDescription).toBe(
      m.community_bots_webhook_provider_desc_feishu_family({ provider: "Feishu" }),
    )
    expect(feishu.secretLabel).toBe(m.community_bots_trigger_app_secret_label())

    const sentry = getWebhookProviderCopy("sentry")
    expect(sentry.secretPlaceholder).toBe(m.community_bots_webhook_provider_ph_paste_sentry_secret())

    const generic = getWebhookProviderCopy("generic")
    expect(generic.label).toBe(m.community_bots_webhook_provider_generic_label())
    expect(generic.secretPlaceholder).toBe(m.community_bots_webhook_provider_ph_optional_key())
  })
})

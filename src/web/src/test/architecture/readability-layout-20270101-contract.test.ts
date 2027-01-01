import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const REPO_ROOT = path.resolve(WEB_ROOT, "../..")

function readWeb(rel: string): string {
  return readFileSync(path.join(WEB_ROOT, rel), "utf8")
}

function readJson(rel: string): Record<string, string> {
  return JSON.parse(readFileSync(path.join(REPO_ROOT, rel), "utf8")) as Record<string, string>
}

describe("Daily readability, layout, zero-divider, and 5-locale copy contracts", () => {
  it("prevents vertical clipping on Badge and preserves mobile touch apron on MessageTaskPill", () => {
    const badge = readWeb("src/components/ui/badge.tsx")
    expect(badge).toContain("min-h-5")
    expect(badge).toContain("py-0.5")
    expect(badge).not.toMatch(/\bh-5\b[^\n]*\bpy-1\b/)

    const taskPillCss = readWeb("src/components/community/tasks/message-task-pill.module.css")
    const chipRule = taskPillCss.match(/\.taskChip\s*\{[^}]*\}/)?.[0] ?? ""
    expect(chipRule).not.toBe("")
    expect(chipRule).not.toMatch(/\boverflow\s*:\s*hidden\b/)
  })

  it("enforces zero divider lines and rem typography across Spotlight, Blog, Agents, CardFooter, and /c surfaces", () => {
    const spotlightCss = readWeb("src/components/community/feature-spotlight/feature-spotlight-dialog.module.css")
    expect(spotlightCss).not.toMatch(/\bborder-(?:top|bottom)\s*:\s*1px\b/)
    expect(spotlightCss).toContain("1.25rem")
    expect(spotlightCss).toContain("0.875rem")

    const blogCss = readWeb("src/components/brand/blog-reading.css")
    const langRule = blogCss.match(/\.blog-code-lang\s*\{[^}]*\}/)?.[0] ?? ""
    expect(langRule).toContain("var(--font-brand)")
    expect(langRule).not.toContain("uppercase")
    const fnRule = blogCss.match(/\[data-footnotes\]\s*\{[^}]*\}/)?.[0] ?? ""
    expect(fnRule).not.toMatch(/\bborder-top\b/)

    const agentsCss = readWeb("src/components/agents/agents-pages.module.css")
    const specRowRule = agentsCss.match(/\.specRow\s*\{[^}]*\}/)?.[0] ?? ""
    expect(specRowRule).not.toMatch(/\bborder-top\b/)
    expect(agentsCss).toContain("font-size: 0.75rem;")

    const card = readWeb("src/components/ui/card.tsx")
    const cardFooterFn = card.slice(card.indexOf("function CardFooter"))
    expect(cardFooterFn).not.toMatch(/\bborder-t\b/)

    const zeroSeparatorFiles = [
      "src/app/(auth)/sign-in/sign-in-client.tsx",
      "src/components/community/messages/media/image-lightbox.tsx",
      "src/components/community/channels/forum/forum-post-list.tsx",
    ]
    for (const file of zeroSeparatorFiles) {
      const src = readWeb(file)
      expect(src, file).not.toContain("<Separator")
      expect(src, file).not.toContain("<FieldSeparator")
    }

    const docCss = readWeb("src/components/community/pages/alook-doc-editorial.module.css")
    const tocRule = docCss.match(/\.tocList\s*\{[^}]*\}/)?.[0] ?? ""
    expect(tocRule).not.toMatch(/\bborder-left\b/)

    const slides = readWeb("src/components/community/pages/alook-slides-sheet-body.tsx")
    expect(slides).toContain("community_pages_slides_font_serif")
    expect(slides).toContain("community_pages_slides_font_sans")
    expect(slides).toContain("community_pages_slides_font_mono")

    const heroCss = readWeb("src/components/home/landing-page.module.css")
    expect(heroCss).toContain("min-block-size: 1.44em")
  })

  it("enforces 5-locale homograph separation, zh-CN glossary consistency, and plain wording", () => {
    const en = readJson("src/web/messages/en.json")
    const zhCn = readJson("src/web/messages/zh-CN.json")
    const zhTw = readJson("src/web/messages/zh-TW.json")
    const ja = readJson("src/web/messages/ja.json")
    const ko = readJson("src/web/messages/ko.json")

    // Standalone Save button has zero trailing spaces or colons across all 5 locales
    for (const [name, dict] of [["en", en], ["zh-CN", zhCn], ["zh-TW", zhTw], ["ja", ja], ["ko", ko]] as const) {
      const save = dict.common_action_save
      expect(save, `${name}.common_action_save`).toBeTruthy()
      expect(save, `${name}.common_action_save`).toBe(save.trim())
      expect(save, `${name}.common_action_save`).not.toMatch(/[:：]$/)
    }

    // Verify semantic separation for English homographs across CJK locales
    expect(zhCn.community_settings_channel_type_label).toBe("类型") // cjk-fixture
    expect(ja.community_settings_channel_type_label).toBe("種類") // cjk-fixture
    expect(zhCn.community_settings_server_tab_active_members).toBe("当前成员") // cjk-fixture
    expect(zhCn.community_bots_pii_status_on).toBe("已启用") // cjk-fixture
    expect(zhCn.community_machines_accounts_badge_active).toBe("当前使用") // cjk-fixture
    expect(zhCn.community_bots_quota_live_button).toBe("实时") // cjk-fixture
    expect(zhCn.community_social_email_to).toBe("收件人") // cjk-fixture
    expect(zhCn.community_settings_automation_permissions_label).toBe("权限") // cjk-fixture
    expect(zhCn.community_settings_notif_off).toBe("关闭") // cjk-fixture
    expect(zhCn.community_settings_computer_use_tab).toBe("电脑操控") // cjk-fixture

    // Trusted Devices zh-CN glossary uses Bot and computer terminology consistently
    const trustedKeys = Object.keys(zhCn).filter((k) =>
      k.startsWith("community_machines_trusted_")
      || k.startsWith("community_machines_protection_")
      || k.startsWith("community_machines_approve_"),
    )
    expect(trustedKeys.length).toBeGreaterThan(20)
    for (const key of trustedKeys) {
      expect(zhCn[key], key).not.toContain("机器人") // cjk-fixture
      expect(zhCn[key], key).not.toContain("机器") // cjk-fixture
    }

    // Spotlight spec uses plain zh-CN wording and consistent dashboard glossary
    const specRaw = readFileSync(
      path.join(REPO_ROOT, "scripts/spotlights/locales/alook-2027-01-highlights/spec.json"),
      "utf8",
    )
    expect(specRaw).toContain("Server themes")
    expect(specRaw).toContain("服务器主题") // cjk-fixture
    expect(specRaw).toContain("仪表盘") // cjk-fixture
  })
})

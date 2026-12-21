import source0 from "./server-settings.tsx?raw"
import source1 from "./settings-shell.tsx?raw"
import source2 from "./user-settings.tsx?raw"
import { describe, expect, it } from "vitest"

const sources: Record<string, string> = {
  "server-settings.tsx": source0,
  "settings-shell.tsx": source1,
  "user-settings.tsx": source2,
}
const readSettings = (path: string) => {
  if (!(path in sources)) throw new Error("unregistered contract source: " + path)
  return sources[path]
}

describe("shared settings shell", () => {
  it("owns the responsive tabs, header, content frame, and test IDs", () => {
    const source = readSettings("settings-shell.tsx")

    expect(source).toContain("useBreakpoint()")
    expect(source).toContain('breakpoint === "mobile" ? "horizontal" : "vertical"')
    expect(source).toContain("styles.shell")
    expect(source).toContain("data-testid={tid.settingsNav}")
    expect(source).toContain("data-testid={tid.settingsContent}")
    expect(source).toContain("data-testid={tid.settingsClose}")
    expect(source).toContain("data-testid={tid.settingsLabel}")
    expect(source).toContain('className="size-11 sm:size-8"')
    expect(source).toContain("sm:p-8 sm:pt-4")
    expect(source).not.toContain("items-center border-b border-border")
    // Panels stay mounted and share one content column (QA #20).
    expect(source).toContain("<TabsContent {...rest} keepMounted>")
    expect(source).toContain('data-slot="settings-panel-column"')
  })

  it("is the only settings layout used by both user and server settings", () => {
    for (const file of ["user-settings.tsx", "server-settings.tsx"]) {
      const source = readSettings(file)
      expect(source).toContain("<SettingsShell")
      expect(source).toContain("<SettingsShellPanel")
      // Nested horizontal content <Tabs> inside a SettingsShellPanel (e.g. Advanced sub-tabs,
      // Server Overview/Members) are allowed; root vertical/responsive settings nav belongs to SettingsShell.
      expect(source).not.toMatch(/<Tabs\b[^>]*\borientation=/u)
      expect(source).not.toContain("SETTINGS_NAV_CLASS")
      expect(source).not.toContain("SETTINGS_TABS_LIST_CLASS")
    }
  })

  it("keeps Privacy last, the nav footer limited to Log Out, and profile actions aligned", () => {
    const source = readSettings("user-settings.tsx")
    const privacyTab = source.indexOf('{ value: "privacy", label: "Privacy Policy"')
    const advancedTab = source.indexOf('{ value: "advanced", label: "Advanced"')
    const navFooterStart = source.indexOf("navFooter={")
    const navFooter = source.slice(navFooterStart, source.indexOf("\n    >", navFooterStart))
    const profileStart = source.indexOf('<SettingsShellPanel value="profile">')
    const profile = source.slice(profileStart, source.indexOf('<SettingsShellPanel value="appearance">'))
    const accountDeletion = profile.indexOf('aria-label="Delete account"')
    const cancel = profile.indexOf(">Cancel</Button>")
    const save = profile.indexOf(">Save changes</Button>")

    expect(privacyTab).toBeGreaterThan(advancedTab)
    expect(navFooter).toContain('aria-label="Log out"')
    expect(navFooter).not.toContain('aria-label="Delete account"')
    // Delete account moved to its own danger-zone row after Cancel/Save (QA #21).
    expect(accountDeletion).toBeGreaterThan(save)
    expect(save).toBeGreaterThan(cancel)
    expect(source).toContain("<PrivacyPolicyContent />")
    expect(source).not.toContain("Trash2")
    expect(profile).toContain('className="flex items-center justify-end gap-2"')
    expect(profile).toContain('data-slot="settings-danger-zone"')
    expect(profile).toContain('className="shrink-0 px-3 text-destructive hover:text-destructive"')
    expect(profile).toMatch(/data-testid=\{tid\.accountDeletionOpen\}[\s\S]*?>\s*Delete account\s*<\/Button>/u)
  })
})

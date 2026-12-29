import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const root = resolve(import.meta.dirname, "../../..")
const source = (path: string) => readFileSync(resolve(root, path), "utf8")

describe("minimal account deletion architecture", () => {
  it("adds exactly two cookie-authenticated user APIs", () => {
    const apiRoute = source("../api/src/routes/users/account-deletion.ts")
    const registrations = [...apiRoute.matchAll(/\.(?:get|post|put|patch|delete|all|on)\(\s*"([^"]+)"\s*,([^\n]+)/g)]
    expect(registrations.map((match) => match[1]).sort()).toEqual([
      "/me/account-deletion",
      "/me/account-deletion/code",
    ])
    for (const [, path, rest] of registrations) {
      expect(rest, `route ${path} must enforce requireCookieHumanAuth()`).toContain("requireCookieHumanAuth()")
    }
  })

  it("uses existing persistence and bindings without a migration or workflow", () => {
    const migrations = readdirSync(resolve(root, "migrations"))
    expect(migrations.some((file) => file.includes("account_deletion"))).toBe(false)
    const files = [
      "../api/src/services/account-deletion-challenge.ts",
      "../api/src/services/account-deletion.ts",
      "../shared/src/db/queries/account-deletion.ts",
    ].map(source).join("\n")
    expect(files).toContain("verification")
    expect(files).not.toContain("EMAIL_BUCKET")
    expect(files).toContain("COMMUNITY_MEDIA")
    expect(files).toContain("BUG_REPORTS")
    expect(files).not.toContain("WorkflowEntrypoint")
    expect(files).not.toContain("scheduled(")
  })

  it("requires an explicit final click after all six OTP digits", () => {
    const flow = source("src/components/community/settings/account-deletion-flow.tsx")
    expect(flow).toContain('onClick={deleteAccount}')
    expect(flow).not.toContain("onComplete=")
    expect(flow).toContain('variant="destructive"')
  })

  it("keeps the completion state in the sign-in URL across reloads", () => {
    const signIn = source("src/app/(auth)/sign-in/sign-in-client.tsx")
    const messages = JSON.parse(source("messages/en.json")) as Record<string, string>
    expect(signIn).toContain('searchParams.get("account_deleted") === "1"')
    expect(signIn).toContain("m.auth_account_deleted()")
    expect(signIn).toContain("m.auth_account_deleted_desc()")
    expect(messages.auth_account_deleted).toBe("Account deleted")
    expect(messages.auth_account_deleted_desc).toBe("Your account and its data were removed.")
    expect(signIn).toContain("data-testid={publicTid.accountDeletionComplete}")
  })
})

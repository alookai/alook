import type { Browser, BrowserContext, Page } from "@playwright/test"
import {
  ANALYTICS_CONSENT_COOKIE,
  analyticsConsentCookieValue,
} from "../../../lib/analytics-consent"
import { WEB_URL } from "./paths"
import { emailFor, type SeededUser, type UserKey } from "./users"

type LoginContextOwner = {
  created: (context: BrowserContext) => void
  closed: (context: BrowserContext) => void
}

export async function signIn(page: Page, email: string, options: { singleAttempt?: boolean; onSubmission?: () => void } = {}): Promise<void> {
  const attempts = options.singleAttempt ? [`${WEB_URL}/sign-in?redirect=/c`] : [`${WEB_URL}/c`, `${WEB_URL}/sign-in?redirect=/c`]
  let lastError: unknown

  for (const url of attempts) {
    await page.goto(url, { waitUntil: "load" })
    try {
      await page.getByRole("button", { name: "Continue with email", exact: true }).click()
      const emailInput = page.getByRole("textbox", { name: "Email" })
      await emailInput.waitFor({ state: "visible", timeout: 15_000 })
      await emailInput.fill(email)
      options.onSubmission?.()
      await page.getByRole("button", { name: "Sign in", exact: true }).click()
      await page.waitForURL((current) => !current.pathname.startsWith("/sign-in"), {
        timeout: 15_000,
        waitUntil: "commit",
      })
      return
    } catch (error) {
      lastError = error
    }
  }

  throw lastError
}

// Drives the real dev sign-in UI: navigating to /c first makes
// middleware redirect to /sign-in?redirect=/c, so post-login lands
// back in community (the default is /c/me otherwise). In dev the form
// is email-only — `handleDevSignIn` signs in with DEV_PASSWORD and
// auto-registers on first use. Captures storageState + the seeded userId.
export async function loginAndSaveState(
  browser: Browser,
  key: UserKey,
  stamp: string,
  storageStatePath: string,
  owner?: LoginContextOwner,
): Promise<SeededUser> {
  const email = emailFor(key, stamp)
  // Dev sign-up derives the display name from the email local-part
  // (`handleDevSignIn`: `name: email.split("@")[0]`), so mirror that here.
  const name = email.split("@")[0]
  const context = await browser.newContext()
  let outcome: { value: SeededUser } | { error: unknown }
  try {
    owner?.created(context)
    const page = await context.newPage()
    await signIn(page, email)

    // Resolve the seeded userId via the authenticated community profile API,
    // reusing the session cookie the login just established.
    const meRes = await context.request.get(`${WEB_URL}/api/ws/token`)
    if (!meRes.ok()) {
      throw new Error(`ws/token failed for ${key} (${meRes.status()})`)
    }
    const me = (await meRes.json()) as { userId: string }

    // Ordinary product journeys start from the safe necessary-only state so
    // the global banner does not obscure unrelated controls. A direct denied
    // cookie cannot enable tracking; the signed persistence endpoint itself is
    // covered by its dedicated route suite.
    await context.addCookies([{
      name: ANALYTICS_CONSENT_COOKIE,
      value: analyticsConsentCookieValue("denied"),
      url: WEB_URL,
      sameSite: "Lax",
    }])

    await context.clearCookies({ name: /^(?:is_new_signup|is_sign_in|is_pending_onboarding)$/ })
    await context.storageState({ path: storageStatePath })
    outcome = { value: { key, email, name, userId: me.userId, storageState: storageStatePath } }
  } catch (error) {
    outcome = { error }
  }
  try {
    await context.close()
    owner?.closed(context)
  } catch (error) {
    if ("error" in outcome) throw new AggregateError([outcome.error, error], "Login and context cleanup failed")
    throw error
  }
  if ("error" in outcome) throw outcome.error
  return outcome.value
}

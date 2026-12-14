import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs"
import { dirname, resolve } from "path"
import { request, type Browser, type BrowserContext, type Page } from "@playwright/test"
import { DEV_PASSWORD } from "@alook/shared/constants"
import {
  ANALYTICS_CONSENT_COOKIE,
  analyticsConsentCookieValue,
} from "../../../lib/analytics-consent"
import { WEB_URL } from "./paths"
import { prepareSetupUsers } from "./setup-work"
import { emailFor, USER_KEYS, type RunManifest, type SeededUser, type UserKey } from "./users"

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

    await context.clearCookies({ name: /^(?:is_new_signup|is_sign_in)$/ })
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

export async function apiLoginAndSaveState(
  key: UserKey,
  stamp: string,
  storageStatePath: string,
  webUrl = WEB_URL,
): Promise<SeededUser> {
  const email = emailFor(key, stamp)
  const name = email.split("@")[0]
  const apiContext = await request.newContext({
    baseURL: webUrl,
    extraHTTPHeaders: { origin: webUrl },
  })
  try {
    let authRes = await apiContext.post("/api/auth/sign-up/email", {
      data: { name, email, password: DEV_PASSWORD },
    })
    if (!authRes.ok()) {
      authRes = await apiContext.post("/api/auth/sign-in/email", {
        data: { email, password: DEV_PASSWORD },
      })
    }
    if (!authRes.ok()) {
      throw new Error(`API auth failed for ${key} (${authRes.status()}): ${await authRes.text()}`)
    }

    const meRes = await apiContext.get("/api/ws/token")
    if (!meRes.ok()) throw new Error(`ws/token failed for ${key} (${meRes.status()})`)
    const me = (await meRes.json()) as { userId: string }
    if (!me.userId) throw new Error(`ws/token did not return userId for ${key}`)

    const state = await apiContext.storageState()
    const cookies = state.cookies.filter((cookie) => !/^(?:is_new_signup|is_sign_in)$/.test(cookie.name))
    if (!cookies.some((cookie) => cookie.name.startsWith("better-auth"))) {
      throw new Error(`API auth for ${key} did not return a Better Auth session cookie`)
    }
    cookies.push({
      name: ANALYTICS_CONSENT_COOKIE,
      value: analyticsConsentCookieValue("denied"),
      domain: new URL(webUrl).hostname,
      path: "/",
      expires: -1,
      httpOnly: false,
      secure: false,
      sameSite: "Lax",
    })
    mkdirSync(dirname(storageStatePath), { recursive: true })
    writeFileSync(storageStatePath, JSON.stringify({ ...state, cookies }, null, 2))
    return { key, email, name, userId: me.userId, storageState: storageStatePath }
  } finally {
    await apiContext.dispose()
  }
}

export async function seedRunManifestUsers({
  targetDir,
  stamp,
  seedUser = (key, statePath) => apiLoginAndSaveState(key, stamp, statePath),
}: {
  targetDir: string
  stamp: string
  seedUser?: (key: UserKey, statePath: string, index: number) => Promise<SeededUser>
}): Promise<RunManifest> {
  const users = {} as Record<UserKey, SeededUser>
  await prepareSetupUsers(USER_KEYS, async (key, index) => {
    users[key] = await seedUser(key, resolve(targetDir, `${key}.json`), index)
  })
  return { stamp, users }
}

export function restorePreseededAuth(preseededDir: string, authDir: string): RunManifest | null {
  const manifestFile = resolve(preseededDir, "manifest.json")
  if (!existsSync(manifestFile)) return null
  const raw = JSON.parse(readFileSync(manifestFile, "utf8")) as Partial<RunManifest>
  if (typeof raw?.stamp !== "string" || !raw.stamp || !raw.users || typeof raw.users !== "object") {
    throw new Error(`Invalid pre-seeded E2E auth manifest at ${manifestFile}`)
  }
  const users = {} as Record<UserKey, SeededUser>
  mkdirSync(authDir, { recursive: true })
  for (const key of USER_KEYS) {
    const entry = raw.users[key]
    if (!entry || typeof entry.email !== "string" || typeof entry.name !== "string" || typeof entry.userId !== "string" || !entry.userId) {
      throw new Error(`Pre-seeded E2E auth manifest is missing user ${key}`)
    }
    const srcState = resolve(preseededDir, `${key}.json`)
    if (!existsSync(srcState)) {
      throw new Error(`Pre-seeded E2E storageState is missing for ${key}: ${srcState}`)
    }
    const parsedState = JSON.parse(readFileSync(srcState, "utf8")) as { cookies?: Array<{ name?: string }> }
    if (!Array.isArray(parsedState.cookies) || !parsedState.cookies.some((cookie) => typeof cookie.name === "string" && cookie.name.startsWith("better-auth"))) {
      throw new Error(`Pre-seeded E2E storageState for ${key} is missing Better Auth cookies`)
    }
    const destState = resolve(authDir, `${key}.json`)
    copyFileSync(srcState, destState)
    users[key] = {
      key,
      email: entry.email,
      name: entry.name,
      userId: entry.userId,
      storageState: destState,
    }
  }
  return { stamp: raw.stamp, users }
}

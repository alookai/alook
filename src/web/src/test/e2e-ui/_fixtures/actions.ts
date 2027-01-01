import { type Locator, type Page, expect } from "@playwright/test"
import { tid } from "./testids"

const HOVER_FINE_QUERY = "(hover: hover) and (pointer: fine)"

export async function waitForElementMotion(locator: Locator): Promise<void> {
  await locator.evaluate(async (element) => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    const animations: Animation[] = []
    for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
      animations.push(...ancestor.getAnimations().filter((animation) => (
        // The next scroll action drives scroll-linked effects.
        animation.timeline instanceof DocumentTimeline
        && animation.effect?.getTiming().iterations !== Infinity
      )))
    }
    await Promise.all(animations.map((animation) => animation.finished.catch(() => {})))
  })
}

export const GEOMETRY_EPSILON = 0.01
export const MIN_TOUCH_TARGET_PX = 44
export const MIN_TOUCH_TARGET_BOUND = MIN_TOUCH_TARGET_PX - GEOMETRY_EPSILON

export function expectMinTouchTarget(
  actual: number | null | undefined,
  minPx = MIN_TOUCH_TARGET_PX,
): void {
  expect(actual ?? 0).toBeGreaterThanOrEqual(minPx - GEOMETRY_EPSILON)
}

export async function measureTouchTarget(locator: Locator): Promise<{
  visualWidth: number
  visualHeight: number
  touchWidth: number
  touchHeight: number
}> {
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect()
    const style = getComputedStyle(element)
    const after = getComputedStyle(element, "::after")
    const active = after.content !== "none"
      && after.content !== "normal"
      && after.position === "absolute"
    const parsePx = (value: string) => (value.endsWith("px") ? parseFloat(value) : 0)
    const borderX = parsePx(style.borderLeftWidth) + parsePx(style.borderRightWidth)
    const borderY = parsePx(style.borderTopWidth) + parsePx(style.borderBottomWidth)
    const afterWidth = active
      ? (box.width - borderX) - parsePx(after.left) - parsePx(after.right)
      : 0
    const afterHeight = active
      ? (box.height - borderY) - parsePx(after.top) - parsePx(after.bottom)
      : 0
    return {
      visualWidth: box.width,
      visualHeight: box.height,
      touchWidth: Math.max(box.width, afterWidth),
      touchHeight: Math.max(box.height, afterHeight),
    }
  })
}

export async function installInputCapability(
  page: Page,
  hoverCapable: boolean,
): Promise<void> {
  await page.addInitScript(({ query, matches }) => {
    const nativeMatchMedia = window.matchMedia.bind(window)
    window.matchMedia = (candidate: string) => candidate === query
      ? Object.defineProperty(nativeMatchMedia(candidate), "matches", { value: matches })
      : nativeMatchMedia(candidate)
  }, { query: HOVER_FINE_QUERY, matches: hoverCapable })
}

export async function gotoAfterUserWsAuth(page: Page, url: string): Promise<void> {
  const attribute = "data-e2e-user-ws-authenticated"
  await page.addInitScript(({ attribute }) => {
    const NativeWebSocket = window.WebSocket
    window.WebSocket = class extends NativeWebSocket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args)
        if (!new URL(this.url).pathname.endsWith("/user")) return
        this.addEventListener("message", (event) => {
          if (typeof event.data !== "string") return
          try {
            const message = JSON.parse(event.data) as { type?: string }
            if (message.type === "auth.ok") {
              document.documentElement.setAttribute(attribute, "true")
            }
          } catch {}
        })
      }
    }
  }, { attribute })
  await page.goto(url, { waitUntil: "commit" })
  await expect(page.locator("html")).toHaveAttribute(attribute, "true", { timeout: 20_000 })
}

// Keep Next's development-only portals from capturing pointer input intended
// for the product UI. Production builds do not mount either overlay.
export async function ignoreNextDevToolsPointerCapture(page: Page): Promise<void> {
  await page.locator("head").waitFor({ state: "attached" })
  await page.addStyleTag({
    content: [
      "nextjs-portal { pointer-events: none !important; }",
      ".tsqd-parent-container { pointer-events: none !important; }",
    ].join("\n"),
  })
}

// Reusable UI action helpers built on the canonical testids. Journeys compose
// these so the real user path (click → type → assert) stays readable and the
// selectors live in one place.
//
// NOTE: every `page.waitForURL(...)` in this suite passes `waitUntil: "commit"`.
// `next dev` compiles routes lazily on first hit, so the initial page's `load`
// event can lag many seconds behind the URL change while a chunk compiles — the
// default `waitUntil: "load"` then times out even though navigation already
// happened (the CI symptom: "navigated to <correct url>" then a 20s timeout).
// Specs assert on real DOM right after (which auto-waits), so `commit` is the
// correct, non-flaky signal.

// Create a server through the rail. `openViaAddButton` clicks the "+" (the
// empty-list auto-dialog covers the first-server case separately). The product
// first navigates to the server root; if its default-channel redirect lags,
// select the rendered default channel explicitly before returning.
export async function createServer(page: Page, name: string, opts?: { autoDialog?: boolean }): Promise<string> {
  if (!opts?.autoDialog) {
    await page.getByTestId(tid.serverAdd).click()
  }
  await page.getByLabel("Server name").fill(name)
  await page.getByTestId(tid.createServerSubmit).click()

  await page.waitForURL(/\/c\/channels\/[^/]+(?:\/[^/]+)?$/, {
    timeout: 45_000,
    waitUntil: "commit",
  })
  const m = page.url().match(/\/c\/channels\/([^/]+)/)
  if (!m) throw new Error(`createServer: no serverId in URL ${page.url()}`)
  const serverId = m[1]
  if (new URL(page.url()).pathname === `/c/channels/${serverId}`) {
    const channelRowPrefix = tid.channelRow("")
    await page.locator(`[data-testid^="${channelRowPrefix}"]`).first().click()
    await page.waitForURL(new RegExp(`/c/channels/${serverId}/[^/]+$`), {
      timeout: 45_000,
      waitUntil: "commit",
    })
  }
  return serverId
}

// Create a channel inside the named category via its "+" button. Returns the
// new channel id parsed from the URL after auto-navigation, or resolves once
// the channel row appears in the sidebar.
export async function createChannel(page: Page, categoryName: string, channelName: string): Promise<void> {
  await page.getByRole("button", { name: `Create channel in ${categoryName}` }).click()
  await page.getByPlaceholder("new-channel").fill(channelName)
  await page.getByTestId(tid.createChannelSubmit).click()
  // The dialog closes; the new channel row renders in the sidebar.
  await expect(page.getByText(channelName, { exact: false }).first()).toBeVisible()
}

export async function openServer(page: Page, serverId: string): Promise<void> {
  await page.getByTestId(tid.serverIcon(serverId)).click()
  await page.waitForURL(new RegExp(`/c/channels/${serverId}/`), { timeout: 20_000, waitUntil: "commit" })
}

export async function openChannel(page: Page, channelId: string): Promise<void> {
  await page.getByTestId(tid.channelRow(channelId)).click()
  await page.waitForURL(new RegExp(`/${channelId}(\\?|$)`), { timeout: 20_000, waitUntil: "commit" })
}

// The ProseMirror contenteditable inside the composer wrapper. Clicking the
// wrapper's testid alone doesn't always land the caret in the editable, so
// target the contenteditable directly for typing.
export function composerEditable(page: Page, root: Page | Locator = page) {
  return root.getByTestId(tid.composerInput).locator("[contenteditable='true']")
}

export async function sendMessage(
  page: Page,
  text: string,
  root: Page | Locator = page,
): Promise<void> {
  const editable = composerEditable(page, root)
  await editable.click()
  await editable.pressSequentially(text)
  const sendButton = root.getByTestId(tid.composerSend)
  if (await sendButton.isVisible()) {
    await expect(sendButton).toBeVisible()
    await expect(sendButton).toBeEnabled()
    await ignoreNextDevToolsPointerCapture(page)
    await sendButton.click()
    return
  }
  await page.keyboard.press("Enter")
}

// Assert a message with the given text is visible in the list.
export async function expectMessageVisible(page: Page, text: string): Promise<void> {
  await expect(page.getByText(text, { exact: false }).first()).toBeVisible()
}

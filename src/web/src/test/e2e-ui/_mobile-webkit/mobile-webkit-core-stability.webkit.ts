import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BUILTIN_MEMES, builtinMemeR2Key } from "@alook/shared"
import { devices, type Locator, type Page, type WebSocketRoute } from "@playwright/test"
import { composerEditable, expectMessageVisible, gotoAfterUserWsAuth, ignoreNextDevToolsPointerCapture } from "../_fixtures/actions"
import { communityFixtureFetch } from "../_fixtures/business-contract"
import { expect, test } from "../_fixtures/case-fixture"
import { tid } from "../_fixtures/testids"
import { REPO_ROOT, STATE_DIR, WEB_URL } from "../_setup/paths"
import { resolveE2EWranglerRuntime } from "../_setup/services"

const { defaultBrowserType: _ignoredBrowserType, ...MOBILE_WEBKIT_CONTEXT } = devices["iPhone 14"]

const CUSTOM_STICKER_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeUlEQVR4nO3PwQkAIBDAsNvL7Rzat0P4CEKhA6Sz9vm64YIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEALHrvwQDGWF3tzjQAAAABJRU5ErkJggg==",
  "base64",
)

const BUILTIN_STICKER_WEBP = Buffer.from(
  "UklGRiQAAABXRUJQVlA4TBcAAAAvP8APAAfQxcoXpv8BICH8f69F9D/1AwA=",
  "base64",
)

// 64x64 solid vivid orange-red RGB(245, 72, 24) PNG, clearly distinct from bg-muted gray.
const VIVID_AVATAR_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAe0lEQVR4nO3PQQ0AIBDAsJOBJPx74Y8I"
  + "Hg3Jkgno5uz1dcMFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEED"
  + "WtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjx2ASNKUTwWvUBWAAAAAElFTkSuQmCC",
  "base64",
)

const BENIGN_WEBKIT_RESIZE_OBSERVER_ERROR = /^ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)\.?$/
const BENIGN_WEBKIT_VIEWPORT_CONSOLE_ERROR = 'Viewport argument key "interactive-widget" not recognized and ignored.'
const WEBKIT_UNLOAD_CANCEL_ERROR = new RegExp(
  "localhost:\\d+\\/(?:sw\\.js|version\\.json|api\\/auth\\/get-session|"
  + "api\\/community\\/|api\\/privacy\\/analytics-consent|api\\/public\\/spotlights)"
  + ".* due to access control checks\\.$",
  "i",
)

const ERROR_OVERLAY_TEXTS = [
  "Couldn't finish updating",
  "Couldn’t finish updating",
  "Couldn't update this page",
  "Couldn’t update this page",
  "Something went wrong",
] as const

type StabilityTrackers = {
  pageErrors: string[]
  serverErrors: string[]
  clientErrors: string[]
  consoleErrors: string[]
  inflightVersionChecks: number
  navigating: boolean
}

function attachStabilityTrackers(page: Page): StabilityTrackers {
  const trackers: StabilityTrackers = {
    pageErrors: [],
    serverErrors: [],
    clientErrors: [],
    consoleErrors: [],
    inflightVersionChecks: 0,
    navigating: false,
  }
  const isVersionRequest = (url: string) => {
    try { return new URL(url).pathname === "/version.json" } catch { return false }
  }
  page.on("request", (request) => {
    if (isVersionRequest(request.url())) trackers.inflightVersionChecks += 1
  })
  const settleVersionRequest = (url: string) => {
    if (isVersionRequest(url)) trackers.inflightVersionChecks = Math.max(0, trackers.inflightVersionChecks - 1)
  }
  page.on("requestfinished", (request) => settleVersionRequest(request.url()))
  page.on("requestfailed", (request) => settleVersionRequest(request.url()))
  page.on("pageerror", (error) => {
    if (BENIGN_WEBKIT_RESIZE_OBSERVER_ERROR.test(error.message)) return
    if (trackers.navigating && WEBKIT_UNLOAD_CANCEL_ERROR.test(error.message)) return
    trackers.pageErrors.push(error.message)
  })
  page.on("response", (response) => {
    const status = response.status()
    if (status >= 500) {
      trackers.serverErrors.push(`${status} ${response.request().method()} ${response.url()}`)
    } else if (status >= 400 && status < 500) {
      trackers.clientErrors.push(`${status} ${response.request().method()} ${response.url()}`)
    }
  })
  page.on("console", (message) => {
    if (message.type() === "error") {
      const text = message.text()
      if (text === BENIGN_WEBKIT_VIEWPORT_CONSOLE_ERROR) return
      trackers.consoleErrors.push(text)
    }
  })
  return trackers
}

async function ensureBuiltinMemesSeededInLocalR2(): Promise<void> {
  const missing: Array<(typeof BUILTIN_MEMES)[number]> = []
  for (const meme of BUILTIN_MEMES) {
    const res = await fetch(`${WEB_URL}${meme.url}`)
    if (res.status !== 200) missing.push(meme)
  }
  if (missing.length === 0) return

  const wrangler = resolveE2EWranglerRuntime()
  const tempDir = mkdtempSync(join(tmpdir(), "alook-builtin-memes-"))
  const webpPath = join(tempDir, "builtin-sticker.webp")
  writeFileSync(webpPath, BUILTIN_STICKER_WEBP)
  try {
    for (const meme of missing) {
      execFileSync(
        wrangler.command,
        [
          wrangler.entry,
          "r2",
          "object",
          "put",
          `alook-community-media/${builtinMemeR2Key(meme.slug)}`,
          "--local",
          "--persist-to",
          STATE_DIR,
          "--file",
          webpPath,
          "--content-type",
          meme.contentType,
        ],
        { cwd: join(REPO_ROOT, "src/api"), stdio: "pipe" },
      )
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

async function expectNoErrorOverlays(page: Page): Promise<void> {
  for (const text of ERROR_OVERLAY_TEXTS) {
    await expect(page.getByText(text, { exact: false })).toHaveCount(0)
  }
  await expect(page.getByTestId(tid.businessSchemaUpdate)).toHaveCount(0)
  await expect(page.getByTestId(tid.conversationLoadError)).toHaveCount(0)
  const textLength = await page.evaluate(() => document.body.innerText.trim().length)
  expect(textLength).toBeGreaterThan(0)
}

async function seedCustomStickerMessage(sessionCookie: string, channelId: string): Promise<string> {
  const form = new FormData()
  form.set("file", new Blob([CUSTOM_STICKER_PNG], { type: "image/png" }), "custom-webkit-sticker.png")
  form.set("width", "128")
  form.set("height", "128")
  form.set("displayMode", "sticker")
  const uploadResponse = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${channelId}/attachments`, {
    method: "POST",
    headers: { Cookie: sessionCookie, Origin: WEB_URL },
    body: form,
  })
  if (!uploadResponse.ok) {
    throw new Error(`custom sticker upload failed (${uploadResponse.status})`)
  }
  const uploaded = (await uploadResponse.json()) as { id: string }
  const messageResponse = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${channelId}/messages`, {
    method: "POST",
    headers: { Cookie: sessionCookie, Origin: WEB_URL, "Content-Type": "application/json" },
    body: JSON.stringify({ content: "", attachments: [uploaded.id] }),
  })
  if (!messageResponse.ok) {
    throw new Error(`custom sticker message post failed (${messageResponse.status})`)
  }
  const posted = (await messageResponse.json()) as { message: { id: string } }
  return posted.message.id
}

async function seedVividUserAvatar(sessionCookie: string): Promise<string> {
  const form = new FormData()
  form.set("file", new Blob([VIVID_AVATAR_PNG], { type: "image/png" }), "vivid-avatar.png")
  const uploadResponse = await communityFixtureFetch(`${WEB_URL}/api/community/users/me/avatar`, {
    method: "POST",
    headers: { Cookie: sessionCookie, Origin: WEB_URL },
    body: form,
  })
  if (!uploadResponse.ok) {
    throw new Error(`vivid avatar upload failed (${uploadResponse.status})`)
  }
  const uploaded = (await uploadResponse.json()) as { url: string }
  return uploaded.url
}

async function assertStickerTouchProtection(img: Locator): Promise<{ x: number; y: number }> {
  await img.scrollIntoViewIfNeeded()
  await expect(img).toBeVisible()
  await expect.poll(() => img.evaluate((el) => {
    const image = el as HTMLImageElement
    return image.complete && image.naturalWidth > 0
  })).toBe(true)

  const inspection = await img.evaluate((el) => {
    const image = el as HTMLImageElement
    const style = getComputedStyle(image)
    const rect = image.getBoundingClientRect()
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const hit = document.elementFromPoint(cx, cy)
    return {
      draggableProp: image.draggable,
      draggableAttr: image.getAttribute("draggable"),
      pointerEvents: style.pointerEvents,
      userSelect: (style.getPropertyValue("-webkit-user-select") || style.userSelect).trim(),
      webkitTouchCalloutSupported: CSS.supports("-webkit-touch-callout", "none"),
      webkitTouchCallout: style.getPropertyValue("-webkit-touch-callout").trim(),
      hasTouchCalloutClass: image.classList.contains("[-webkit-touch-callout:none]"),
      webkitUserDrag: style.getPropertyValue("-webkit-user-drag").trim(),
      hitIsRawImage: hit === image,
      hitHasContextTrigger: hit?.closest('[data-attachment-context-menu="true"]') !== null,
      x: cx,
      y: cy,
    }
  })

  expect(inspection.draggableProp).toBe(false)
  expect(inspection.draggableAttr).toBe("false")
  expect(inspection.pointerEvents).toBe("none")
  expect(inspection.userSelect).toBe("none")
  if (inspection.webkitTouchCalloutSupported) {
    expect(inspection.webkitTouchCallout).toBe("none")
  } else {
    expect(inspection.hasTouchCalloutClass).toBe(true)
  }
  expect(inspection.webkitUserDrag).toBe("none")
  expect(inspection.hitIsRawImage).toBe(false)
  expect(inspection.hitHasContextTrigger).toBe(true)
  return { x: inspection.x, y: inspection.y }
}

async function dispatchTouchLongPressAtPoint(page: Page, point: { x: number; y: number }, holdMs = 650): Promise<void> {
  await page.evaluate(async ({ x, y, holdMs }) => {
    const hit = document.elementFromPoint(x, y)
    if (!hit) throw new Error(`elementFromPoint(${x}, ${y}) returned null`)
    const doc = document as Document & {
      createTouch?: (
        view: Window,
        target: EventTarget,
        identifier: number,
        pageX: number,
        pageY: number,
        screenX: number,
        screenY: number,
      ) => Touch
      createTouchList?: (...touches: Touch[]) => TouchList
    }
    const touch = doc.createTouch
      ? doc.createTouch(window, hit, 1, x + window.scrollX, y + window.scrollY, x, y)
      : new Touch({
          identifier: 1,
          target: hit,
          clientX: x,
          clientY: y,
          pageX: x + window.scrollX,
          pageY: y + window.scrollY,
          screenX: x,
          screenY: y,
        })
    const activeList = doc.createTouchList ? doc.createTouchList(touch) : [touch]
    const emptyList = doc.createTouchList ? doc.createTouchList() : []
    const dispatchTouch = (type: "touchstart" | "touchend", active: boolean) => {
      const event = new TouchEvent(type, { bubbles: true, cancelable: true, composed: true })
      const touches = active ? activeList : emptyList
      Object.defineProperties(event, {
        touches: { value: touches, enumerable: true },
        targetTouches: { value: touches, enumerable: true },
        changedTouches: { value: activeList, enumerable: true },
      })
      hit.dispatchEvent(event)
    }
    hit.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      button: 0,
      buttons: 1,
      clientX: x,
      clientY: y,
    }))
    dispatchTouch("touchstart", true)
    await new Promise((resolve) => setTimeout(resolve, holdMs))
    dispatchTouch("touchend", false)
    hit.dispatchEvent(new PointerEvent("pointerup", {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      button: 0,
      buttons: 0,
      clientX: x,
      clientY: y,
    }))
  }, { x: point.x, y: point.y, holdMs })
}

test.describe("Mobile WebKit real touch core stability", () => {
  test.beforeAll(async () => {
    await ensureBuiltinMemesSeededInLocalR2()
  })

  test("public homepage and authenticated /c boot and survive reload cleanly", async ({ caseActors, caseResources }) => {
    const anonContext = await caseResources.newContext(MOBILE_WEBKIT_CONTEXT)
    const anonPage = await anonContext.newPage()
    const publicTrackers = attachStabilityTrackers(anonPage)
    await anonPage.goto("/", { waitUntil: "domcontentloaded" })
    const primaryHeading = anonPage.locator("h1").first()
    await expect(primaryHeading).toBeVisible()
    expect((await primaryHeading.innerText()).trim().length).toBeGreaterThan(0)
    await expectNoErrorOverlays(anonPage)
    expect(publicTrackers.pageErrors).toEqual([])
    expect(publicTrackers.serverErrors).toEqual([])
    expect(publicTrackers.clientErrors).toEqual([])
    await caseResources.closeContext(anonContext)

    const actors = await caseActors(["alice"])
    const serverId = await actors.seed.seedServer("alice", `WebKit Boot ${Date.now()}`)
    const channelId = await actors.seed.seedChannel("alice", serverId, "boot-room")
    await actors.seed.seedMessage("alice", channelId, "mobile webkit boot check")

    const { page } = await actors.asUser("alice", MOBILE_WEBKIT_CONTEXT)
    const authTrackers = attachStabilityTrackers(page)

    const initialVersionResponse = page.waitForResponse((response) => (
      new URL(response.url()).pathname === "/version.json" && response.ok()
    ))
    await page.goto("/c", { waitUntil: "load" })
    await expect(page.getByTestId(tid.homeButton)).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId(tid.serverIcon(serverId))).toBeVisible({ timeout: 20_000 })
    await initialVersionResponse
    await page.evaluate(() => navigator.serviceWorker?.ready.then(() => undefined).catch(() => undefined))
    await expect.poll(() => page.evaluate(() => !("serviceWorker" in navigator) || Boolean(navigator.serviceWorker.controller))).toBe(true)
    await expect.poll(() => authTrackers.inflightVersionChecks).toBe(0)
    await expectNoErrorOverlays(page)

    const channelVersionResponse = page.waitForResponse((response) => (
      new URL(response.url()).pathname === "/version.json" && response.ok()
    ))
    authTrackers.navigating = true
    try {
      await page.goto(`/c/channels/${serverId}/${channelId}`, { waitUntil: "load" })
    } finally {
      authTrackers.navigating = false
    }
    await expect(page.getByTestId(tid.composerInput)).toBeVisible({ timeout: 20_000 })
    await expectMessageVisible(page, "mobile webkit boot check")
    await channelVersionResponse
    await expect.poll(() => authTrackers.inflightVersionChecks).toBe(0)
    await expectNoErrorOverlays(page)

    const reloadVersionResponse = page.waitForResponse((response) => (
      new URL(response.url()).pathname === "/version.json" && response.ok()
    ))
    authTrackers.navigating = true
    try {
      await page.reload({ waitUntil: "load" })
    } finally {
      authTrackers.navigating = false
    }
    await expect(page.getByTestId(tid.composerInput)).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId(tid.messageScroller)).toBeVisible()
    await expectMessageVisible(page, "mobile webkit boot check")
    await reloadVersionResponse
    await expect.poll(() => authTrackers.inflightVersionChecks).toBe(0)
    await expectNoErrorOverlays(page)

    expect(authTrackers.pageErrors).toEqual([])
    expect(authTrackers.serverErrors).toEqual([])
    expect(authTrackers.clientErrors).toEqual([])
  })

  test("built-in meme first-tap sends JSON builtinMemeSlug and touch long-press opens sticker context menus", async ({ caseActors }) => {
    const actors = await caseActors(["alice"])
    const serverId = await actors.seed.seedServer("alice", `WebKit Stickers ${Date.now()}`)
    const channelId = await actors.seed.seedChannel("alice", serverId, "sticker-room")
    const customStickerMessageId = await seedCustomStickerMessage(actors.sessionCookie("alice"), channelId)

    const { page } = await actors.asUser("alice", MOBILE_WEBKIT_CONTEXT)
    const trackers = attachStabilityTrackers(page)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)
    await expect(page.getByTestId(tid.composerMemesTrigger)).toBeVisible()

    const attachmentUploads: Array<{ contentType: string; postData: string | null }> = []
    page.on("request", (request) => {
      if (request.method() !== "POST") return
      const pathname = new URL(request.url()).pathname
      if (pathname === `/api/community/channels/${channelId}/attachments`) {
        attachmentUploads.push({
          contentType: request.headers()["content-type"] ?? "",
          postData: request.postData(),
        })
      }
    })

    const uploadResponsePromise = page.waitForResponse((response) => (
      response.request().method() === "POST"
      && new URL(response.url()).pathname === `/api/community/channels/${channelId}/attachments`
    ))
    const messageResponsePromise = page.waitForResponse((response) => (
      response.request().method() === "POST"
      && new URL(response.url()).pathname === `/api/community/channels/${channelId}/messages`
    ))

    await page.getByTestId(tid.composerMemesTrigger).tap()
    await expect(page.getByTestId(tid.memesPopover)).toBeVisible()
    await page.getByTestId(tid.memeTile("alook-cooking")).tap()
    await expect(page.getByTestId(tid.memesPopover)).toBeHidden()

    const uploadResponse = await uploadResponsePromise
    expect(uploadResponse.ok()).toBe(true)
    const messageResponse = await messageResponsePromise
    expect(messageResponse.ok()).toBe(true)
    const posted = (await messageResponse.json()) as { message: { id: string } }
    const builtinMessageId = posted.message.id

    expect(attachmentUploads).toHaveLength(1)
    expect(attachmentUploads[0]!.contentType).toContain("application/json")
    expect(attachmentUploads[0]!.contentType).not.toContain("multipart/form-data")
    expect(JSON.parse(attachmentUploads[0]!.postData ?? "{}")).toEqual({
      builtinMemeSlug: "alook-cooking",
    })

    await expect(page.getByRole("button", { name: /^retry$/i })).toHaveCount(0)
    await expect(page.getByTestId(tid.messageRepairStatus)).toHaveCount(0)

    const builtinImg = page.getByTestId(tid.messageImage(builtinMessageId, 0))
    await expect(builtinImg).toHaveAttribute("data-attachment-display-mode", "sticker")
    const builtinCenter = await assertStickerTouchProtection(builtinImg)

    await dispatchTouchLongPressAtPoint(page, builtinCenter)
    const builtinMenu = page.getByRole("menu")
    await expect(builtinMenu).toBeVisible()
    await expect(builtinMenu.getByRole("menuitem", { name: "Download" })).toBeVisible()
    await expect(builtinMenu.getByRole("menuitem", { name: "Open" })).toHaveCount(0)
    await expect(builtinMenu.getByRole("menuitem", { name: /save/i })).toHaveCount(0)

    await page.keyboard.press("Escape")
    await expect(builtinMenu).toBeHidden()

    const customImg = page.getByTestId(tid.messageImage(customStickerMessageId, 0))
    await expect(customImg).toHaveAttribute("data-attachment-display-mode", "sticker")
    const customCenter = await assertStickerTouchProtection(customImg)

    await dispatchTouchLongPressAtPoint(page, customCenter)
    const customMenu = page.getByRole("menu")
    await expect(customMenu).toBeVisible()
    await expect(customMenu.getByRole("menuitem", { name: "Save to Memes" })).toBeVisible()
    await expect(customMenu.getByRole("menuitem", { name: "Open" })).toHaveCount(0)

    await page.keyboard.press("Escape")
    await expect(customMenu).toBeHidden()

    await expectNoErrorOverlays(page)
    expect(trackers.pageErrors).toEqual([])
    expect(trackers.serverErrors).toEqual([])
    expect(trackers.clientErrors).toEqual([])
    expect(trackers.consoleErrors).toEqual([])
  })

  test("mobile text send commits cleanly and switches across channel and DM with zero errors", async ({ caseActors }) => {
    const actors = await caseActors(["alice", "bob"])
    const serverId = await actors.seed.seedServer("alice", `WebKit Chat ${Date.now()}`)
    const channelAId = await actors.seed.seedChannel("alice", serverId, "alpha-mobile")
    const channelBId = await actors.seed.seedChannel("alice", serverId, "beta-mobile")
    await actors.seed.seedMessage("alice", channelBId, "hello from beta channel")
    const dmId = await actors.seed.seedDm("alice", actors.userId("bob"))
    await actors.seed.seedDmMessage("bob", dmId, "hello from bob dm")

    const { page } = await actors.asUser("alice", MOBILE_WEBKIT_CONTEXT)
    const trackers = attachStabilityTrackers(page)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelAId}`)
    await ignoreNextDevToolsPointerCapture(page)

    const messageText = `mobile webkit hello ${Date.now()}`
    const sendResponsePromise = page.waitForResponse((response) => (
      response.request().method() === "POST"
      && new URL(response.url()).pathname === `/api/community/channels/${channelAId}/messages`
    ))

    const editable = composerEditable(page)
    await editable.tap()
    await editable.pressSequentially(messageText)
    const sendButton = page.getByTestId(tid.composerSend)
    await expect(sendButton).toBeEnabled()
    await sendButton.tap()

    const sendResponse = await sendResponsePromise
    expect(sendResponse.ok()).toBe(true)
    const posted = (await sendResponse.json()) as { message: { id: string } }
    await expect(page.getByTestId(tid.message(posted.message.id)).getByText(messageText)).toBeVisible()

    await page.getByRole("banner").getByRole("button", { name: "Back" }).tap()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${serverId}`)
    await page.getByTestId(tid.channelRow(channelBId)).tap()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${serverId}/${channelBId}`)
    await expectMessageVisible(page, "hello from beta channel")

    await page.getByRole("banner").getByRole("button", { name: "Back" }).tap()
    await page.getByTestId(tid.homeButton).tap()
    await expect.poll(() => new URL(page.url()).pathname).toBe("/c/me")
    await page.getByTestId(tid.dmRow(dmId)).tap()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/me/${dmId}`)
    await expect(page.getByTestId(tid.composerInput)).toBeVisible()
    await expectMessageVisible(page, "hello from bob dm")

    await expectNoErrorOverlays(page)
    expect(trackers.pageErrors).toEqual([])
    expect(trackers.serverErrors).toEqual([])
    expect(trackers.clientErrors).toEqual([])
    expect(trackers.consoleErrors).toEqual([])
  })

  test("chat markdown keeps full-width natural wrap and Appearance FieldSets hold 0px shift on WebKit", async ({
    caseActors,
  }) => {
    const actors = await caseActors(["alice"])
    const serverId = await actors.seed.seedServer("alice", `WebKit Layout ${Date.now()}`)
    const channelId = await actors.seed.seedChannel("alice", serverId, "layout-check")
    const headingText = "WebKit chat heading stays full width without balanced wrapping"
    const bodyText = "WebKit chat paragraph text stays full width and wraps naturally across lines."
    await actors.seed.seedMessage("alice", channelId, `# ${headingText}\n\n${bodyText}`)

    const { page } = await actors.asUser("alice", MOBILE_WEBKIT_CONTEXT)
    const trackers = attachStabilityTrackers(page)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    const chatRoot = page.locator(".markdown.markdown-chat").filter({ hasText: headingText }).first()
    await expect(chatRoot).toBeVisible()
    const chatStyles = await chatRoot.evaluate((el) => {
      const h1 = el.querySelector("h1")
      const p = el.querySelector("p") ?? el.querySelector("[data-md-p]")
      const read = (node: Element | null) => {
        if (!node) return null
        const cs = getComputedStyle(node)
        return { maxWidth: cs.maxWidth, textWrap: cs.textWrap }
      }
      return { h1: read(h1), p: read(p) }
    })
    expect(chatStyles.h1).toEqual({ maxWidth: "none", textWrap: "wrap" })
    expect(chatStyles.p).toEqual({ maxWidth: "none", textWrap: "wrap" })

    await page.getByRole("banner").getByRole("button", { name: "Back" }).tap()
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/c/channels/${serverId}`)
    await page.getByTestId(tid.userSettingsOpen).tap()
    const shell = page.getByTestId(tid.settingsShell)
    await expect(shell).toBeVisible()

    const appearanceTab = shell.getByTestId(tid.settingsTab("appearance"))
    const profileTab = shell.getByTestId(tid.settingsTab("profile"))
    const advancedTab = shell.getByTestId(tid.settingsTab("advanced"))
    const exitingPanels = shell.locator('[data-slot="tabs-content"][inert]:not([hidden])')
    let appearancePanelId = ""
    const openAppearance = async () => {
      await appearanceTab.tap()
      await expect(appearanceTab).toHaveAttribute("aria-selected", "true")
      await expect(exitingPanels).toHaveCount(0)
      await expect(appearanceTab).toHaveAttribute("aria-controls", /.+/)
      const panelId = await appearanceTab.getAttribute("aria-controls")
      expect(panelId).toBeTruthy()
      if (!panelId) throw new Error("Appearance tab is missing aria-controls")
      appearancePanelId = panelId
      const appearancePanel = shell.locator(
        `[data-slot="tabs-content"][id=${JSON.stringify(appearancePanelId)}]:not([hidden]):not([inert])`,
      )
      const activeFieldsets = appearancePanel.locator('fieldset[data-slot="field-set"]')
      await expect(appearancePanel).toBeVisible()
      await expect(activeFieldsets).toHaveCount(2)
      await expect(activeFieldsets.first()).toBeVisible()
    }
    await openAppearance()

    const measureFieldsets = () =>
      shell.evaluate((root, panelId) => {
        const panel = document.getElementById(panelId)
        if (
          !panel
          || !root.contains(panel)
          || !panel.matches('[data-slot="tabs-content"]:not([hidden]):not([inert])')
        ) {
          throw new Error(`Appearance panel ${panelId} is not active inside settings shell`)
        }
        const base = panel.getBoundingClientRect().top
        return Array.from(panel.querySelectorAll('fieldset[data-slot="field-set"]')).map((fs) => {
          const legend = fs.querySelector('legend[data-slot="field-legend"]')!
          const grid = legend.nextElementSibling!
          const rFs = fs.getBoundingClientRect()
          const rLeg = legend.getBoundingClientRect()
          const rGrid = grid.getBoundingClientRect()
          return {
            display: getComputedStyle(fs).display,
            top: Number((rFs.top - base).toFixed(2)),
            height: Number(rFs.height.toFixed(2)),
            gap: Number((rGrid.top - rLeg.bottom).toFixed(2)),
          }
        })
      }, appearancePanelId)

    const initial = await measureFieldsets()
    expect(initial.map((m) => m.display)).toEqual(["block", "block"])

    await profileTab.tap()
    await expect(profileTab).toHaveAttribute("aria-selected", "true")
    await openAppearance()
    await expect.poll(measureFieldsets).toEqual(initial)

    await advancedTab.tap()
    await expect(advancedTab).toHaveAttribute("aria-selected", "true")
    await openAppearance()
    await expect.poll(measureFieldsets).toEqual(initial)

    await shell.getByRole("button", { name: "Dark" }).tap()
    await expect.poll(measureFieldsets).toEqual(initial)
    await shell.getByRole("button", { name: "Light" }).tap()
    await expect.poll(measureFieldsets).toEqual(initial)

    await page.getByTestId(tid.settingsClose).tap()
    await expect(shell).toBeHidden()
    await expectNoErrorOverlays(page)
    expect(trackers.pageErrors).toEqual([])
    expect(trackers.serverErrors).toEqual([])
    expect(trackers.clientErrors).toEqual([])
    expect(trackers.consoleErrors).toEqual([])
  })

  test("desktop WebKit CJK IME composition preserves text, blocks premature Enter send, disables autospace", async ({
    caseActors,
  }) => {
    const actors = await caseActors(["alice"])
    const serverId = await actors.seed.seedServer("alice", `WebKit IME ${Date.now()}`)
    const channelId = await actors.seed.seedChannel("alice", serverId, "ime-check")

    const { page } = await actors.asUser("alice", {
      viewport: { width: 1280, height: 840 },
      hasTouch: false,
      isMobile: false,
    })
    const trackers = attachStabilityTrackers(page)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)

    const editable = composerEditable(page)
    await expect(editable).toBeVisible()
    await editable.click()

    const styles = await editable.evaluate((el) => {
      const cs = getComputedStyle(el)
      return {
        fontSans: getComputedStyle(document.documentElement).getPropertyValue("--font-sans").trim(),
        textAutospace: cs.getPropertyValue("text-autospace").trim(),
        supportsAutospace: typeof CSS !== "undefined" && CSS.supports("text-autospace", "no-autospace"),
      }
    })
    expect(styles.fontSans).toContain("PingFang SC")
    if (styles.supportsAutospace) {
      expect(styles.textAutospace).toBe("no-autospace")
    }

    let postCount = 0
    page.on("request", (req) => {
      if (
        req.method() === "POST"
        && new URL(req.url()).pathname === `/api/community/channels/${channelId}/messages`
      ) {
        postCount += 1
      }
    })

    const committed = "\u4f60\u597d\u4e16\u754c"
    // Simulate CJK IME compositionstart -> pinyin update -> Enter (isComposing,
    // keyCode 229, key "Process") and Escape during composition -> commit.
    await editable.evaluate((el) => {
      el.focus()
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, cancelable: true, data: "" }))
      el.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "nihao" }))
      const composingEnter = new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        bubbles: true,
        cancelable: true,
      })
      Object.defineProperty(composingEnter, "isComposing", { value: true })
      el.dispatchEvent(composingEnter)

      const keyCode229Enter = new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        bubbles: true,
        cancelable: true,
      })
      Object.defineProperty(keyCode229Enter, "keyCode", { value: 229 })
      el.dispatchEvent(keyCode229Enter)

      const processKey = new KeyboardEvent("keydown", {
        key: "Process",
        code: "Enter",
        bubbles: true,
        cancelable: true,
      })
      el.dispatchEvent(processKey)

      const composingEscape = new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
      })
      Object.defineProperty(composingEscape, "keyCode", { value: 229 })
      el.dispatchEvent(composingEscape)
    })
    await page.keyboard.insertText(committed)
    await editable.evaluate((el, text) => {
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: text }))
    }, committed)

    await page.waitForTimeout(160)
    expect(postCount).toBe(0)
    await expect(editable).toContainText(committed)

    // Non-composing Enter after compositionend sends cleanly with zero dropped characters.
    const sendPromise = page.waitForResponse((res) => (
      res.request().method() === "POST"
      && new URL(res.url()).pathname === `/api/community/channels/${channelId}/messages`
    ))
    await page.keyboard.press("Enter")
    const sendResponse = await sendPromise
    expect(sendResponse.ok()).toBe(true)
    const posted = (await sendResponse.json()) as { message: { id: string } }
    await expect(page.getByTestId(tid.message(posted.message.id)).getByText(committed)).toBeVisible()

    await expectNoErrorOverlays(page)
    expect(trackers.pageErrors).toEqual([])
    expect(trackers.serverErrors).toEqual([])
    expect(trackers.clientErrors).toEqual([])
    expect(trackers.consoleErrors).toEqual([])
  })

  test("mobile WebKit user avatar and server icon pickers survive WS reconnects above modal settings and persist", async ({
    caseActors,
  }) => {
    const actors = await caseActors(["alice"])
    const serverName = `WebKit-Avatar-${Date.now()}`
    const serverId = await actors.seed.seedServer("alice", serverName)
    const channelId = await actors.seed.seedChannel("alice", serverId, "avatar-room")

    const { page } = await actors.asUser("alice", { ...MOBILE_WEBKIT_CONTEXT, serviceWorkers: "block" })
    const trackers = attachStabilityTrackers(page)

    let activeWs: WebSocketRoute | null = null
    let authenticatedConnections = 0
    await page.routeWebSocket((url) => url.pathname.endsWith("/user"), (ws) => {
      activeWs = ws
      const server = ws.connectToServer()
      server.onMessage((message) => {
        try {
          if (JSON.parse(message.toString()).type === "auth.ok") authenticatedConnections += 1
        } catch {}
        ws.send(message)
      })
    })

    const triggerWsReconnectAndChannelTick = async (label: string) => {
      await actors.seed.seedChannel("alice", serverId, `${label}-${Date.now()}`)
      const before = authenticatedConnections
      expect(activeWs).not.toBeNull()
      await activeWs!.close({ code: 1012, reason: label })
      await expect.poll(() => authenticatedConnections, { timeout: 15_000 }).toBeGreaterThan(before)
    }

    const installInFlightBarrier = async (urlPattern: string) => {
      let resolveArrived!: () => void
      let releaseUpload!: () => void
      const arrived = new Promise<void>((resolve) => { resolveArrived = resolve })
      const release = new Promise<void>((resolve) => { releaseUpload = resolve })
      const handler: Parameters<Page["route"]>[1] = async (route) => {
        if (route.request().method() === "POST") {
          resolveArrived()
          await release
        }
        await route.continue()
      }
      await page.route(urlPattern, handler)
      return {
        arrived,
        release: releaseUpload,
        unroute: () => page.unroute(urlPattern, handler),
      }
    }

    const assertSaveInteractiveTopMost = async (saveButton: Locator) => {
      const saveInteractive = await saveButton.evaluate((el) => {
        let cursor: HTMLElement | null = el as HTMLElement
        while (cursor && cursor !== document.body) {
          if (cursor.inert || cursor.hasAttribute("inert") || cursor.hasAttribute("data-base-ui-inert")) {
            return false
          }
          cursor = cursor.parentElement
        }
        const rect = el.getBoundingClientRect()
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
        return Boolean(hit && (hit === el || el.contains(hit)))
      })
      expect(saveInteractive).toBe(true)
    }

    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}`)
    await ignoreNextDevToolsPointerCapture(page)
    await expect.poll(() => authenticatedConnections).toBeGreaterThanOrEqual(1)

    const shell = page.getByTestId(tid.settingsShell)
    const cropDialog = page.getByRole("dialog", { name: "Crop image" })
    const saveButton = cropDialog.getByRole("button", { name: "Save", exact: true })

    // 1. User Avatar on Mobile WebKit (modal=true) with WS reconnect during filechooser & in-flight upload
    await page.getByTestId(tid.userSettingsOpen).tap()
    await expect(shell).toBeVisible({ timeout: 15_000 })
    await expect(shell.locator('input[type="file"]')).toHaveCount(1)

    const [avatarChooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      shell.getByRole("button", { name: "Change photo" }).tap(),
    ])
    await triggerWsReconnectAndChannelTick("wk-avatar-chooser")
    await avatarChooser.setFiles({
      name: "webkit-avatar.png",
      mimeType: "image/png",
      buffer: CUSTOM_STICKER_PNG,
    })

    await expect(cropDialog).toBeVisible({ timeout: 15_000 })
    await expect(saveButton).toBeEnabled({ timeout: 15_000 })
    await assertSaveInteractiveTopMost(saveButton)

    const avatarBarrier = await installInFlightBarrier("**/api/community/users/me/avatar")
    const avatarUploadPromise = page.waitForResponse((res) => (
      res.request().method() === "POST"
      && new URL(res.url()).pathname === "/api/community/users/me/avatar"
    ))
    await saveButton.tap()
    await avatarBarrier.arrived
    await triggerWsReconnectAndChannelTick("wk-avatar-inflight")
    avatarBarrier.release()
    const avatarUploadRes = await avatarUploadPromise
    await avatarBarrier.unroute()
    expect(avatarUploadRes.ok()).toBe(true)
    const avatarUploaded = (await avatarUploadRes.json()) as { url: string }
    expect(avatarUploaded.url).toBeTruthy()
    await expect(cropDialog).toBeHidden({ timeout: 15_000 })

    const immediateAvatar = shell.locator('img[data-remote-image-state="ready"]').first()
    await expect(immediateAvatar).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => immediateAvatar.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    await page.getByTestId(tid.settingsClose).tap()
    await expect(shell).toBeHidden()

    // 2. Server Icon on Mobile WebKit (modal=true) with WS reconnect during filechooser & in-flight upload
    await page.getByRole("button", { name: serverName }).tap()
    await page.getByTestId(tid.serverSettingsOpen).tap()
    await expect(shell).toBeVisible({ timeout: 15_000 })
    await expect(shell.locator('input[type="file"]')).toHaveCount(1)

    const [iconChooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      shell.getByRole("button", { name: "Change icon" }).tap(),
    ])
    await triggerWsReconnectAndChannelTick("wk-icon-chooser")
    await iconChooser.setFiles({
      name: "webkit-icon.png",
      mimeType: "image/png",
      buffer: CUSTOM_STICKER_PNG,
    })

    await expect(cropDialog).toBeVisible({ timeout: 15_000 })
    await expect(saveButton).toBeEnabled({ timeout: 15_000 })
    await assertSaveInteractiveTopMost(saveButton)

    const iconBarrier = await installInFlightBarrier(`**/api/community/servers/${serverId}/icon`)
    const iconUploadPromise = page.waitForResponse((res) => (
      res.request().method() === "POST"
      && new URL(res.url()).pathname === `/api/community/servers/${serverId}/icon`
    ))
    await saveButton.tap()
    await iconBarrier.arrived
    await triggerWsReconnectAndChannelTick("wk-icon-inflight")
    iconBarrier.release()
    const iconUploadRes = await iconUploadPromise
    await iconBarrier.unroute()
    expect(iconUploadRes.ok()).toBe(true)
    const iconUploaded = (await iconUploadRes.json()) as { url: string }
    expect(iconUploaded.url).toBeTruthy()
    await expect(cropDialog).toBeHidden({ timeout: 15_000 })

    const immediateIcon = shell.locator('img[data-remote-image-state="ready"]').first()
    await expect(immediateIcon).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => immediateIcon.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)

    // 3. Reload and verify both User Avatar and Server Icon persisted on Mobile WebKit
    trackers.navigating = true
    try {
      await page.reload({ waitUntil: "load" })
    } finally {
      trackers.navigating = false
    }
    await expect(page.getByTestId(tid.channelRow(channelId))).toBeVisible({ timeout: 20_000 })
    await page.getByTestId(tid.userSettingsOpen).tap()
    await expect(shell).toBeVisible({ timeout: 15_000 })
    const persistedAvatar = shell.locator('img[data-remote-image-state="ready"]').first()
    await expect(persistedAvatar).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => persistedAvatar.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    const avatarGet = await page.request.get(avatarUploaded.url)
    expect(avatarGet.ok()).toBe(true)
    expect(avatarGet.headers()["content-type"]).toContain("image/")
    await page.getByTestId(tid.settingsClose).tap()
    await expect(shell).toBeHidden()

    await page.getByRole("button", { name: serverName }).tap()
    await page.getByTestId(tid.serverSettingsOpen).tap()
    await expect(shell).toBeVisible({ timeout: 15_000 })
    const persistedIcon = shell.locator('img[data-remote-image-state="ready"]').first()
    await expect(persistedIcon).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => persistedIcon.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    const iconGet = await page.request.get(iconUploaded.url)
    expect(iconGet.ok()).toBe(true)
    expect(iconGet.headers()["content-type"]).toContain("image/")

    await expectNoErrorOverlays(page)
    expect(trackers.pageErrors).toEqual([])
    expect(trackers.serverErrors).toEqual([])
    expect(trackers.clientErrors).toEqual([])
    expect(trackers.consoleErrors).toEqual([])
  })

  test("share message PNG paints photo avatar pixels across 6 consecutive fresh WebKit captures", async ({
    caseActors,
  }) => {
    const actors = await caseActors(["alice"])
    const avatarUrl = await seedVividUserAvatar(actors.sessionCookie("alice"))
    expect(avatarUrl).toContain("/api/community/users/")
    const serverId = await actors.seed.seedServer("alice", `WebKit Share ${Date.now()}`)
    const channelId = await actors.seed.seedChannel("alice", serverId, "share-check")
    const messageText = "WebKit share card avatar sync decode check"
    const messageId = await actors.seed.seedMessage("alice", channelId, messageText)

    const { page } = await actors.asUser("alice", MOBILE_WEBKIT_CONTEXT)
    await page.addInitScript(() => {
      const blobsByUrl = new Map<string, Blob>()
      const captured: Blob[] = []
      const nativeCreate = URL.createObjectURL.bind(URL)
      URL.createObjectURL = (obj: Blob | MediaSource) => {
        const url = nativeCreate(obj)
        if (obj instanceof Blob) blobsByUrl.set(url, obj)
        return url
      }
      const nativeClick = HTMLAnchorElement.prototype.click
      HTMLAnchorElement.prototype.click = function interceptedClick(this: HTMLAnchorElement) {
        if (this.download.startsWith("alook-message-") && this.download.endsWith(".png")) {
          const blob = blobsByUrl.get(this.href)
          if (blob) {
            captured.push(blob)
            return
          }
        }
        return nativeClick.call(this)
      }
      ;(window as Window & { __capturedSharePngs?: Blob[] }).__capturedSharePngs = captured
    })

    const trackers = attachStabilityTrackers(page)
    await gotoAfterUserWsAuth(page, `/c/channels/${serverId}/${channelId}`)
    await ignoreNextDevToolsPointerCapture(page)
    await expectMessageVisible(page, messageText)

    const messageRow = page.getByTestId(tid.message(messageId))
    await expect(messageRow).toBeVisible()
    const liveAvatar = messageRow.locator('img[data-remote-image-kind="identity"]').first()
    await expect(liveAvatar).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => liveAvatar.evaluate((el) => {
      const image = el as HTMLImageElement
      return image.complete && image.naturalWidth > 0
    })).toBe(true)

    const vividRatios: number[] = []
    for (let run = 0; run < 6; run += 1) {
      await messageRow.getByText(messageText).tap()
      const menu = page.locator("[data-message-touch-menu][data-open]")
      await expect(menu).toBeVisible({ timeout: 10_000 })
      await menu.getByRole("button", { name: "Select messages" }).or(
        menu.getByRole("menuitem", { name: "Select messages" }),
      ).tap()

      const toolbar = page.getByTestId(tid.messageSelectionToolbar)
      await expect(toolbar).toBeVisible({ timeout: 10_000 })
      await toolbar.getByRole("button", { name: /share .* as image/i }).tap()

      const dialog = page.locator('[data-alook="stage-dialog"]')
      await expect(dialog).toBeVisible({ timeout: 15_000 })
      const card = dialog.locator("[data-share-card]")
      await expect(card).toBeVisible({ timeout: 15_000 })
      const cardAvatar = card.locator('img[data-remote-image-kind="identity"][data-share-byte-backed="true"]').first()
      await expect(cardAvatar).toBeVisible({ timeout: 15_000 })

      const domCheck = await card.evaluate((cardEl) => {
        const imgs = [...cardEl.querySelectorAll<HTMLImageElement>("img")]
        const cardRect = cardEl.getBoundingClientRect()
        const avatarEl = cardEl.querySelector<HTMLImageElement>(
          'img[data-remote-image-kind="identity"][data-share-byte-backed="true"]',
        )
        const avatarRect = avatarEl?.getBoundingClientRect()
        return {
          imgAttrs: imgs.map((img) => ({
            decodingAttr: img.getAttribute("decoding"),
            decodingProp: img.decoding,
            loadingAttr: img.getAttribute("loading"),
            loadingProp: img.loading,
          })),
          avatarNorm: avatarRect && cardRect.width > 0 && cardRect.height > 0
            ? {
                cx: (avatarRect.left - cardRect.left + avatarRect.width / 2) / cardRect.width,
                cy: (avatarRect.top - cardRect.top + avatarRect.height / 2) / cardRect.height,
                rx: (avatarRect.width / 2) / cardRect.width,
                ry: (avatarRect.height / 2) / cardRect.height,
              }
            : null,
        }
      })
      expect(domCheck.imgAttrs.length).toBeGreaterThan(0)
      for (const attr of domCheck.imgAttrs) {
        expect(attr.decodingAttr).toBe("sync")
        expect(attr.decodingProp).toBe("sync")
        expect(attr.loadingAttr).toBe("eager")
        expect(attr.loadingProp).toBe("eager")
      }
      expect(domCheck.avatarNorm).not.toBeNull()

      const downloadBtn = dialog.getByRole("button", { name: "Download" })
      await expect(downloadBtn).toBeEnabled({ timeout: 15_000 })
      const beforeCount = await page.evaluate(
        () => (window as Window & { __capturedSharePngs?: Blob[] }).__capturedSharePngs?.length ?? 0,
      )
      await downloadBtn.tap()
      await expect.poll(
        () => page.evaluate(
          () => (window as Window & { __capturedSharePngs?: Blob[] }).__capturedSharePngs?.length ?? 0,
        ),
        { timeout: 20_000 },
      ).toBe(beforeCount + 1)

      const sample = await page.evaluate(async ({ norm, index }) => {
        const blobs = (window as Window & { __capturedSharePngs?: Blob[] }).__capturedSharePngs ?? []
        const blob = blobs[index]
        if (!blob) throw new Error("Captured share PNG blob missing")
        const url = URL.createObjectURL(blob)
        try {
          const img = new Image()
          img.decoding = "sync"
          await new Promise<void>((resolve, reject) => {
            img.onload = () => resolve()
            img.onerror = () => reject(new Error("Failed to decode captured share PNG"))
            img.src = url
          })
          const canvas = document.createElement("canvas")
          canvas.width = img.naturalWidth
          canvas.height = img.naturalHeight
          const ctx = canvas.getContext("2d")
          if (!ctx) throw new Error("2D context unavailable")
          ctx.drawImage(img, 0, 0)

          const cx = norm.cx * canvas.width
          const cy = norm.cy * canvas.height
          const innerR = Math.max(2, Math.min(norm.rx * canvas.width, norm.ry * canvas.height) * 0.65)
          const minX = Math.max(0, Math.floor(cx - innerR))
          const maxX = Math.min(canvas.width - 1, Math.ceil(cx + innerR))
          const minY = Math.max(0, Math.floor(cy - innerR))
          const maxY = Math.min(canvas.height - 1, Math.ceil(cy + innerR))
          const data = ctx.getImageData(minX, minY, maxX - minX + 1, maxY - minY + 1).data
          const stride = maxX - minX + 1
          let total = 0
          let vivid = 0
          for (let py = minY; py <= maxY; py += 1) {
            for (let px = minX; px <= maxX; px += 1) {
              const dx = px - cx
              const dy = py - cy
              if (dx * dx + dy * dy > innerR * innerR) continue
              const offset = ((py - minY) * stride + (px - minX)) * 4
              const r = data[offset]!
              const g = data[offset + 1]!
              const b = data[offset + 2]!
              const a = data[offset + 3]!
              total += 1
              if (a >= 220 && r >= 190 && g <= 130 && b <= 80 && r - b >= 130) {
                vivid += 1
              }
            }
          }
          return { total, vivid, ratio: total > 0 ? vivid / total : 0 }
        } finally {
          URL.revokeObjectURL(url)
        }
      }, { norm: domCheck.avatarNorm!, index: beforeCount })

      vividRatios.push(Number(sample.ratio.toFixed(4)))
      expect(
        sample.ratio,
        `WebKit share capture #${run + 1}/6 avatar vivid pixel ratio (${sample.vivid}/${sample.total})`,
      ).toBeGreaterThan(0.7)

      await page.keyboard.press("Escape")
      await expect(dialog).toBeHidden({ timeout: 10_000 })
      const cancelSelection = page.getByRole("button", { name: "Cancel message selection" })
      if (await cancelSelection.isVisible()) {
        await cancelSelection.tap()
      }
      await expect(toolbar).toHaveCount(0)
    }

    expect(vividRatios).toHaveLength(6)
    await expectNoErrorOverlays(page)
    expect(trackers.pageErrors).toEqual([])
    expect(trackers.serverErrors).toEqual([])
    expect(trackers.clientErrors).toEqual([])
    expect(trackers.consoleErrors).toEqual([])
  })
})

import {
  CURRENT_COMMUNITY_FIXTURE_HEADERS,
  confirmCommunityFixtureApiResponse,
  currentCommunityFixtureError,
} from "./_fixtures/business-contract"
import type { Locator, Page, Request } from "@playwright/test"
import { expect, test } from "./_fixtures/case-fixture"
import { tid } from "./_fixtures/testids"
import { composerEditable, createServer, expectMessageVisible, installInputCapability, sendMessage } from "./_fixtures/actions"

type AttachmentDraftUrls = { created: string[]; revoked: string[]; files: { url: string; name: string; size: number; type: string }[] }

async function tabTo(page: Page, target: Locator) {
  for (let step = 0; step < 40; step++) {
    await page.keyboard.press("Tab")
    if (await target.evaluate(element => document.activeElement === element)) return
  }
  await expect(target).toBeFocused()
}

async function openTouchCategoryMenu(page: Page, header: Locator) {
  await expect(page.getByRole("menu")).toHaveCount(0)
  await header.scrollIntoViewIfNeeded()
  const box = await header.boundingBox()
  if (!box) throw new Error("category title is outside the viewport")
  const session = await page.context().newCDPSession(page)
  let started = false
  try {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2, radiusX: 1, radiusY: 1, force: 1, id: 2 }],
    })
    started = true
    await expect(page.getByRole("menu")).toBeVisible()
  } finally {
    try {
      if (started) await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    } finally { await session.detach() }
  }
}

test("mobile category actions stay hidden while title menus and desktop keyboard actions work", async ({ caseActors }, testInfo) => {
  test.setTimeout(120_000)
  const actors = await caseActors(["alice", "bob"])
  const serverId = await actors.seed.seedServer("alice", `Category actions ${Date.now()}`)
  const categoryName = "CATEGORY ACTIONS"
  const categoryId = await actors.seed.seedCategory("alice", serverId, categoryName)
  const channelId = await actors.seed.seedChannel("alice", serverId, "category-actions", "text", categoryId)
  await actors.seed.seedJoinServer("alice", "bob", serverId)
  const settingsLabel = `Category settings for ${categoryName}`
  const createLabel = `Create channel in ${categoryName}`
  const mutations: string[] = []
  const observe = (request: Request) => {
    const path = new URL(request.url()).pathname
    if (request.method() !== "GET" && /\/(?:categories(?:\/[^/]+)?|channels(?:\/[^/]+)?|(?:category|channel)-order)$/.test(path)) mutations.push(`${request.method()} ${path}`)
  }
  const { page } = await actors.asUser("alice", { viewport: { width: 1280, height: 900 }, hasTouch: false, reducedMotion: "reduce" })
  page.on("request", observe)
  for (const width of [640, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    await page.mouse.move(0, 0)
    await page.goto(`/c/channels/${serverId}/${channelId}`)
    const header = page.getByTestId(tid.categoryHeader(categoryId))
    const toggle = header.locator("button[data-dnd-drag-activator]")
    await expect(header).toBeVisible()
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    const settings = header.getByRole("button", { name: settingsLabel, exact: true })
    const create = header.getByRole("button", { name: createLabel, exact: true })
    for (const button of [settings, create]) {
      await expect(button).toHaveCSS("display", "grid")
      await expect(button).toHaveCSS("opacity", "0")
    }
    await testInfo.attach(`category-actions-${width}-mouse-default.png`, { body: await page.screenshot(), contentType: "image/png" })
    await header.hover()
    for (const button of [settings, create]) await expect(button).toHaveCSS("opacity", "1")
    await page.mouse.move(0, 0)
    for (const button of [settings, create]) await expect(button).toHaveCSS("opacity", "0")
    for (const action of ["settings", "create"] as const) {
      await tabTo(page, toggle)
      await page.keyboard.press("Tab")
      if (action === "create") await page.keyboard.press("Tab")
      const button = action === "settings" ? settings : create
      await expect(button).toBeFocused()
      await expect(button).toHaveCSS("opacity", "1")
      await page.keyboard.press("Enter")
      const dialog = page.getByRole("dialog", { name: action === "settings" ? "Category settings" : `New channel in ${categoryName}`, exact: true })
      await expect(dialog).toBeVisible()
      await expect(toggle).toHaveAttribute("aria-expanded", "true")
      await expect(header).not.toHaveAttribute("data-dragging", "true")
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
      await expect(dialog).toHaveCount(0)
      await expect(page.getByTestId(tid.channelRow(channelId))).toBeVisible()
    }
  }
  const { page: touch } = await actors.asUser("alice", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: "reduce" })
  touch.on("request", observe)
  for (const width of [390, 639]) {
    await touch.setViewportSize({ width, height: 844 })
    await touch.goto(`/c/channels/${serverId}`)
    const header = touch.getByTestId(tid.categoryHeader(categoryId))
    const toggle = header.locator("button[data-dnd-drag-activator]")
    const row = touch.getByTestId(tid.channelRow(channelId))
    await expect(header).toBeVisible()
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    const buttons = [settingsLabel, createLabel].map(name => header.getByRole("button", { name, exact: true, includeHidden: true }))
    for (const button of buttons) {
      await expect(button).toHaveCount(1)
      await expect(button).toHaveCSS("display", "none")
      expect(await button.boundingBox()).toBeNull()
    }
    for (const name of [settingsLabel, createLabel]) await expect(header.getByRole("button", { name, exact: true })).toHaveCount(0)
    await testInfo.attach(`category-actions-${width}-touch-default.png`, { body: await touch.screenshot(), contentType: "image/png" })
    await tabTo(touch, toggle)
    for (const button of buttons) await expect(button).toHaveCSS("display", "none")
    await touch.keyboard.press("Tab")
    await expect(row).toBeFocused()
    for (const action of ["settings", "create"] as const) {
      await openTouchCategoryMenu(touch, header)
      await touch.getByRole("menuitem", { name: action === "settings" ? "Category settings" : "Create channel", exact: true }).tap()
      const dialog = touch.getByRole("dialog", { name: action === "settings" ? "Category settings" : `New channel in ${categoryName}`, exact: true })
      await expect(dialog).toBeVisible()
      await expect(toggle).toHaveAttribute("aria-expanded", "true")
      await expect(header).not.toHaveAttribute("data-dragging", "true")
      await dialog.getByRole("button", { name: "Cancel", exact: true }).tap()
      await expect(dialog).toHaveCount(0)
      await expect(row).toBeVisible()
    }
    await header.tap()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(row).toHaveCount(0)
    await header.tap()
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    await expect(row).toBeVisible()
  }
  const { page: member } = await actors.asUser("bob", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  member.on("request", observe)
  await member.goto(`/c/channels/${serverId}`)
  const memberHeader = member.getByTestId(tid.categoryHeader(categoryId))
  await expect(memberHeader).toBeVisible()
  for (const name of [settingsLabel, createLabel]) await expect(memberHeader.getByRole("button", { name, exact: true, includeHidden: true })).toHaveCount(0)
  expect(mutations).toEqual([])
  await testInfo.attach("category-actions-input.json", { body: JSON.stringify({ serverId, categoryId, channelId,
    contexts: [{ widths: [640, 1280], hasTouch: false, input: "mouse hover and native Tab/Enter" },
      { widths: [390, 639], hasTouch: true, isMobile: true, input: "stationary CDP touch hold, menu tap, native Tab and title tap" }],
    mutations }), contentType: "application/json" })
})

test("server → channel → message", async ({ caseActors, caseResources }, testInfo) => {
  test.setTimeout(120_000)

  const actors = await caseActors(["alice"])
  const { asUser } = actors

  const { page } = await asUser("alice")
  await page.goto("/c")
  await page.waitForURL(/\/c/, { timeout: 20_000, waitUntil: "commit" })
  await createServer(page, `E2E Server ${Date.now()}`)
  const channelUrl = page.url()
  expect(channelUrl).toMatch(/\/c\/channels\/[^/]+\/[^/]+/)
  const channelId = new URL(channelUrl).pathname.split("/").at(-1)!

  const firstBody = `hello world ${Date.now()}`
  const firstResponsePromise = page.waitForResponse((response) => {
    const pathname = new URL(response.url()).pathname
    return response.request().method() === "POST"
      && /^\/api\/community\/channels\/[^/]+\/messages$/.test(pathname)
  })
  await sendMessage(page, firstBody)
  const firstResponse = await firstResponsePromise
  expect(firstResponse.status()).toBe(201)
  const firstPayload = await firstResponse.json() as { message: { id: string; seq: number } }
  expect(firstPayload.message.seq).toBeGreaterThan(0)
  await expectMessageVisible(page, firstBody)
  await expect(page.getByTestId(tid.message(firstPayload.message.id))).toHaveCount(1)
  await expect(page.getByTestId(tid.composerInput)).toHaveText("")

  const editable = composerEditable(page)
  const pastePlainText = (text: string) => editable.evaluate((element, pastedText) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData("text/plain", pastedText)
    element.dispatchEvent(new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData,
    }))
  }, text)

  await editable.click()
  await pastePlainText("x".repeat(1_000))
  await expect(editable).toHaveText("x".repeat(1_000))
  await page.keyboard.press("ControlOrMeta+A")
  await page.keyboard.press("Backspace")

  const firstLongPaste = `# first paste\n\n${"a".repeat(1_001)}`
  const secondLongPaste = `second paste\n${"b".repeat(1_001)}`
  await pastePlainText(firstLongPaste)
  await pastePlainText(secondLongPaste)
  await expect(editable).toHaveText("")
  await expect(page.getByText("copy-1.md", { exact: true })).toBeVisible()
  await expect(page.getByText("copy-2.md", { exact: true })).toBeVisible()

  const longPasteResponsePromise = page.waitForResponse((response) => {
    const pathname = new URL(response.url()).pathname
    return response.request().method() === "POST"
      && /^\/api\/community\/channels\/[^/]+\/messages$/.test(pathname)
  })
  await page.keyboard.press("Enter")
  const longPasteResponse = await longPasteResponsePromise
  expect(longPasteResponse.status()).toBe(201)
  const longPasteRequest = longPasteResponse.request().postDataJSON() as {
    content: string
    attachments?: string[]
  }
  expect(longPasteRequest.content).toBe("")
  expect(longPasteRequest.attachments).toHaveLength(2)
  const longPastePayload = await longPasteResponse.json() as { message: { id: string } }
  const longPasteMessage = page.getByTestId(tid.message(longPastePayload.message.id))
  await expect(longPasteMessage.getByText("copy-1.md", { exact: true })).toBeVisible()
  await expect(longPasteMessage.getByText("copy-2.md", { exact: true })).toBeVisible()
  await expect(page.locator('[data-slot="community-composer-base"]').filter({ has: page.getByTestId(tid.composerInput) }).getByText(/^copy-[12]\.md$/)).toHaveCount(0)

  let sends = 0
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname
    if (request.method() === "POST" && /^\/api\/community\/channels\/[^/]+\/messages$/.test(pathname)) sends++
  })

  const imeBody = `ime probe ${Date.now()}`
  await editable.click()
  await editable.pressSequentially(imeBody)
  await editable.evaluate((element) => {
    element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "é" }))
    const enterEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(enterEvent, "keyCode", { value: 13 })
    Object.defineProperty(enterEvent, "which", { value: 13 })
    element.dispatchEvent(enterEvent)
    element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "é" }))
  })
  await expect(editable).toContainText(imeBody)
  await expect.poll(() => sends).toBe(0)
  const imeResponsePromise = page.waitForResponse((response) => {
    const pathname = new URL(response.url()).pathname
    return response.request().method() === "POST"
      && /^\/api\/community\/channels\/[^/]+\/messages$/.test(pathname)
  })
  await page.keyboard.press("Enter")
  const imeResponse = await imeResponsePromise
  expect(imeResponse.status()).toBe(201)
  const imePayload = await imeResponse.json() as { message: { id: string; seq: number } }
  expect(imePayload.message.seq).toBeGreaterThan(firstPayload.message.seq)
  await expectMessageVisible(page, imeBody)
  await expect(page.getByTestId(tid.message(imePayload.message.id))).toHaveCount(1)
  await expect.poll(() => sends).toBe(1)

  const draft = `draft probe ${Date.now()}`
  await editable.click()
  await editable.pressSequentially(draft)
  await expect(editable).toContainText(draft)
  await page.goto("/c/me", { waitUntil: "commit" })
  await page.goto(channelUrl, { waitUntil: "commit" })
  await expect(composerEditable(page)).toContainText(draft)
  await expect(page.getByTestId(tid.message(firstPayload.message.id))).toHaveCount(1)
  await expect(page.getByTestId(tid.message(imePayload.message.id))).toHaveCount(1)

  // Force this reload through the network-backed query path while preserving
  // the composer's localStorage draft. The app keeps this database open, so
  // clear the persister store in-place rather than using deleteDatabase.
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("keyval-store")
    open.onerror = () => reject(open.error ?? new Error("failed to open query persister"))
    open.onsuccess = () => {
      const db = open.result
      if (!db.objectStoreNames.contains("keyval")) {
        db.close()
        resolve()
        return
      }
      let tx: IDBTransaction
      try {
        tx = db.transaction("keyval", "readwrite")
        tx.objectStore("keyval").clear()
      } catch (error) {
        db.close()
        reject(error)
        return
      }
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => {
        const error = tx.error ?? new Error("failed to clear query persister")
        db.close()
        reject(error)
      }
      tx.onabort = () => {
        const error = tx.error ?? new Error("query persister clear aborted")
        db.close()
        reject(error)
      }
    }
  }))

  let releaseMessages!: () => void
  const messagesGate = new Promise<void>((resolve) => { releaseMessages = resolve })
  const messageContinuations: Promise<void>[] = []
  const pendingMessageRequests = new Set<Request>()
  const settleMessageRequest = (request: Request) => { pendingMessageRequests.delete(request) }
  page.on("requestfinished", settleMessageRequest)
  page.on("requestfailed", settleMessageRequest)
  caseResources.own(releaseMessages, async (captured) => { captured(); await Promise.all(messageContinuations) })
  let heldMessageReads = 0
  await page.route("**/api/community/channels/*/messages*", route => {
    const request = route.request()
    const continuation = (async () => {
      if (request.method() === "GET") {
        pendingMessageRequests.add(request)
        heldMessageReads += 1
        await messagesGate
        if (!pendingMessageRequests.has(request)) return
      }
      try { await route.continue() } catch (error) {
        if (request.method() !== "GET" || pendingMessageRequests.has(request)) throw error
      }
    })()
    messageContinuations.push(continuation)
    return continuation
  })
  await page.reload({ waitUntil: "commit" })
  await expect.poll(() => heldMessageReads).toBeGreaterThan(0)
  await expect(composerEditable(page)).toHaveCount(0)
  await expect(page.getByTestId(tid.message(firstPayload.message.id))).toHaveCount(0)
  await expect(page.getByTestId(tid.message(imePayload.message.id))).toHaveCount(0)
  releaseMessages()
  await expect(composerEditable(page)).toContainText(draft)
  await expect(page.getByTestId(tid.message(firstPayload.message.id))).toHaveCount(1)
  await expect(page.getByTestId(tid.message(imePayload.message.id))).toHaveCount(1)
  await Promise.all(messageContinuations)
  await page.unroute("**/api/community/channels/*/messages*")
  page.off("requestfinished", settleMessageRequest)
  page.off("requestfailed", settleMessageRequest)

  const restored = composerEditable(page)
  await restored.click()
  await page.keyboard.press("ControlOrMeta+A")
  await page.keyboard.press("Backspace")
  await page.keyboard.press("Enter")
  await expect(restored).toHaveText("")
  await restored.pressSequentially("line one")
  await page.keyboard.press("Shift+Enter")
  await restored.pressSequentially("line two")
  await expect(restored).toContainText("line one")
  await expect(restored).toContainText("line two")

  await restored.click()
  await page.keyboard.press("ControlOrMeta+A")
  await page.keyboard.press("Backspace")
  let releasePendingSend!: () => void
  const pendingSendGate = new Promise<void>((resolve) => { releasePendingSend = resolve })
  caseResources.own(releasePendingSend, async (captured) => { captured() })
  let pendingSendIntercepted = false
  let pendingSendCompleted = false
  let pendingPostCount = 0
  const sendBodies: Array<{ content: string; nonce: string }> = []
  await page.route("**/api/community/channels/*/messages", async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue()
      return
    }
    pendingPostCount++
    sendBodies.push(route.request().postDataJSON())
    pendingSendIntercepted = true
    await pendingSendGate
    await route.fulfill(currentCommunityFixtureError("forced staging rejection probe", 500))
    pendingSendCompleted = true
  })

  const pendingBody = `pending ${Date.now()}`
  await restored.pressSequentially(pendingBody)
  await page.keyboard.press("Enter")
  await expect(restored).toHaveText("")
  await expect.poll(() => pendingSendIntercepted).toBe(true)
  await expect.poll(() => pendingPostCount).toBe(1)
  expect(sendBodies[0]).toMatchObject({ content: pendingBody, nonce: expect.any(String) })
  expect(sendBodies[0]!.nonce).not.toBe("")

  const rejectedDraft = `rejected draft ${Date.now()}`
  await restored.pressSequentially(rejectedDraft)
  await page.evaluate(() => {
    const created: string[] = [], revoked: string[] = []
    const files: { url: string; name: string; size: number; type: string }[] = []
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL)
    Object.defineProperty(window, "__attachmentDraftUrls", { configurable: true, value: { created, revoked, files } })
    URL.createObjectURL = (object) => {
      const url = create(object)
      created.push(url)
      if (object instanceof File) files.push({ url, name: object.name, size: object.size, type: object.type })
      return url
    }
    URL.revokeObjectURL = (url) => { revoked.push(url); revoke(url) }
  })
  const previewBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")
  await page.getByTestId(tid.composerFileInput).setInputFiles({ name: "retry-preview.png", mimeType: "image/png", buffer: previewBytes })
  try {
    const previewCard = page.locator('[data-slot="community-composer-base"]').filter({ has: page.getByTestId(tid.composerInput) }).getByText("retry-preview.png", { exact: true }).locator("..")
    await expect(previewCard).toBeVisible()
    await expect(previewCard).not.toHaveAttribute("aria-busy", "true")
    await expect.poll(() => page.evaluate(() => {
      const { files, revoked } = (window as unknown as { __attachmentDraftUrls: AttachmentDraftUrls }).__attachmentDraftUrls
      return files.filter(file => file.name === "retry-preview.png" && !revoked.includes(file.url))
    })).toEqual([{ url: expect.stringMatching(/^blob:/), name: "retry-preview.png", type: "image/png", size: previewBytes.length }])
    const currentPreview = await page.evaluate(() => {
      const { files, revoked } = (window as unknown as { __attachmentDraftUrls: AttachmentDraftUrls }).__attachmentDraftUrls
      return files.find(file => file.name === "retry-preview.png" && !revoked.includes(file.url))!.url
    })
    await expect.poll(() => pendingPostCount).toBe(1)
    await expect(restored).toContainText(rejectedDraft)

    releasePendingSend()
    await expect.poll(() => pendingSendCompleted).toBe(true)
    const retry = page.getByRole("button", { name: "Message failed to send. Click to retry." })
    await expect(retry).toHaveCount(1)
    await expectMessageVisible(page, pendingBody)
    await page.unroute("**/api/community/channels/*/messages")
    const retryResponsePromise = page.waitForResponse((response) => response.request().method() === "POST"
      && new URL(response.url()).pathname === `/api/community/channels/${channelId}/messages`)
    await retry.click()
    const retryResponse = await retryResponsePromise
    expect(retryResponse.status()).toBe(201)
    const retryBody = retryResponse.request().postDataJSON() as { content: string; nonce: string }
    expect(retryBody).toMatchObject({ content: pendingBody, nonce: sendBodies[0]!.nonce })
    expect(sends).toBe(3)
    const retryPayload = await retryResponse.json() as { message: { id: string } }
    await expect(page.getByTestId(tid.message(retryPayload.message.id))).toHaveCount(1)
    await expectMessageVisible(page, pendingBody)
    await expect(page.getByRole("button", { name: "Message failed to send. Click to retry." })).toHaveCount(0)
    await expect(restored).toContainText(rejectedDraft)
    await expect(page.getByText("retry-preview.png", { exact: true })).toBeVisible()
    expect(await page.evaluate(() => {
      const { files, revoked } = (window as unknown as { __attachmentDraftUrls: AttachmentDraftUrls }).__attachmentDraftUrls
      return files.filter(file => file.name === "retry-preview.png" && !revoked.includes(file.url)).map(file => file.url)
    })).toEqual([currentPreview])
    expect(await page.evaluate((url) => (window as unknown as { __attachmentDraftUrls: { revoked: string[] } }).__attachmentDraftUrls.revoked.includes(url), currentPreview)).toBe(false)
    expect(await page.evaluate(async (url) => Array.from(new Uint8Array(await (await fetch(url)).arrayBuffer())), currentPreview)).toEqual(Array.from(previewBytes))
    const previewUploadResponsePromise = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/community/channels/${channelId}/attachments`)
    const previewMessageResponsePromise = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/community/channels/${channelId}/messages`)
    await restored.click()
    await expect.poll(() => restored.evaluate((element) => document.activeElement === element)).toBe(true)
    await page.keyboard.press("Enter")
    const previewUpload = await previewUploadResponsePromise
    expect(previewUpload.ok()).toBe(true)
    const previewAttachment = await previewUpload.json() as { id: string; filename: string; contentType: string; size: number }
    expect(previewAttachment).toMatchObject({ filename: "retry-preview.png", contentType: "image/png", size: previewBytes.length })
    const previewMessage = await previewMessageResponsePromise
    expect(previewMessage.status()).toBe(201)
    expect(previewMessage.request().postDataJSON()).toMatchObject({ content: rejectedDraft, attachments: [previewAttachment.id] })
    const downloadedPreview = await page.request.get(`/api/community/channels/${channelId}/attachments/${previewAttachment.id}`)
    expect(downloadedPreview.status()).toBe(200)
    expect(await downloadedPreview.body()).toEqual(previewBytes)
    await expect(restored).toHaveText("")
    await expect(previewCard).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => {
      const { files, revoked } = (window as unknown as { __attachmentDraftUrls: AttachmentDraftUrls }).__attachmentDraftUrls
      const owned = files.filter(file => file.name === "retry-preview.png")
      return owned.length > 0 && owned.every(file => revoked.filter(url => url === file.url).length === 1)
    })).toBe(true)
  } finally {
    const lifecycle = await page.evaluate(() => ({
      ...(window as unknown as { __attachmentDraftUrls: AttachmentDraftUrls }).__attachmentDraftUrls,
      at: performance.now(),
      clock: "performance.now in the current page",
    })).catch(error => ({ captureError: String(error) }))
    await testInfo.attach("attachment-draft-urls.json", { body: JSON.stringify(lifecycle), contentType: "application/json" })
  }
  const attachmentDraft = `${rejectedDraft} next attachment`
  await restored.pressSequentially(attachmentDraft)
  await page.goto("/c/me", { waitUntil: "commit" })
  await page.goto(channelUrl, { waitUntil: "commit" })
  const persisted = composerEditable(page)
  await expect(persisted).toContainText(attachmentDraft)

  await page.getByTestId(tid.composerFileInput).setInputFiles({
    name: "accepted.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("transfer me"),
  })
  await expect(page.getByText("accepted.txt", { exact: true })).toBeVisible()
  await expect.poll(() => persisted.evaluate((element) => document.activeElement === element)).toBe(true)
  const acceptedResponsePromise = page.waitForResponse((response) => {
    const pathname = new URL(response.url()).pathname
    return response.request().method() === "POST"
      && /^\/api\/community\/channels\/[^/]+\/messages$/.test(pathname)
  })
  const acceptedUploadResponsePromise = page.waitForResponse((response) => {
    const pathname = new URL(response.url()).pathname
    return response.request().method() === "POST"
      && /^\/api\/community\/channels\/[^/]+\/attachments$/.test(pathname)
  })
  await page.keyboard.press("Enter")
  const acceptedUploadResponse = await acceptedUploadResponsePromise
  expect(acceptedUploadResponse.ok()).toBe(true)
  const acceptedAttachment = await acceptedUploadResponse.json() as {
    id: string
    filename: string
    contentType: string
    size: number
  }
  expect(acceptedAttachment).toEqual(expect.objectContaining({
    filename: "accepted.txt",
    contentType: "text/plain",
    size: 11,
  }))
  const acceptedResponse = await acceptedResponsePromise
  expect(acceptedResponse.status()).toBe(201)
  const acceptedRequest = acceptedResponse.request().postDataJSON() as { attachments?: string[]; nonce: string }
  expect(acceptedRequest.attachments).toEqual([acceptedAttachment.id])
  expect(acceptedRequest.nonce).not.toBe(sendBodies[0]!.nonce)
  const acceptedPayload = await acceptedResponse.json() as { message: { id: string } }
  const attachmentPath = new URL(acceptedResponse.url()).pathname.replace(
    /\/messages$/,
    `/attachments/${acceptedAttachment.id}`,
  )
  const persistedAttachment = await page.request.get(attachmentPath)
  expect(persistedAttachment.status()).toBe(200)
  expect(persistedAttachment.headers()["content-type"]).toContain("text/plain")
  expect((await persistedAttachment.body()).toString()).toBe("transfer me")
  await expectMessageVisible(page, attachmentDraft)
  const acceptedMessage = page.getByTestId(tid.message(acceptedPayload.message.id))
  await expect(acceptedMessage).toHaveCount(1)
  await expect(acceptedMessage.getByText("accepted.txt", { exact: true })).toBeVisible()
  await expect(persisted).toHaveText("")
  await expect(page.locator('[data-slot="community-composer-base"]').filter({ has: page.getByTestId(tid.composerInput) }).getByText("accepted.txt", { exact: true })).toHaveCount(0)
})


test("MessageBlockActionBar sticky overlay stays inside block bounds at rest and while scrolling", async ({ caseActors }) => {
  test.setTimeout(120_000)

  const actors = await caseActors(["alice"])
  const serverId = await actors.seed.seedServer("alice", `Block Action Bounds ${Date.now()}`)
  const channelId = await actors.seed.seedChannel("alice", serverId, "block-action-bounds")

  for (let i = 1; i <= 16; i++) {
    await actors.seed.seedMessage("alice", channelId, `Leading spacer message ${i}\nExtra line for top headroom`)
  }

  const tableRows = Array.from({ length: 10 }, (_, idx) => `| item-${idx + 1} | value-${idx + 1} |`).join("\n")
  const codeLines = Array.from({ length: 18 }, (_, idx) => `const line${idx + 1} = ${idx + 1}`).join("\n")
  const redactedLines = [
    "export TOKEN=[REDACTED_API_KEY]",
    ...Array.from({ length: 10 }, (_, idx) => `echo "step ${idx + 1}"`),
  ].join("\n")
  const richMarkdown = [
    "| Key | Value |",
    "| --- | --- |",
    tableRows,
    "",
    "```ts",
    codeLines,
    "```",
    "",
    "```sh",
    redactedLines,
    "```",
  ].join("\n")
  await actors.seed.seedMessage("alice", channelId, richMarkdown)

  const { page } = await actors.asUser("alice", { viewport: { width: 1280, height: 720 }, hasTouch: false, reducedMotion: "reduce" })
  const htmlDoc = '<!doctype html><html><body style="margin:0"><div style="height:240px;padding:12px">HTML preview bounds fixture</div></body></html>'
  const upload = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${channelId}/attachments`, {
    headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
    multipart: { file: { name: "bounds-preview.html", mimeType: "text/html", buffer: Buffer.from(htmlDoc) } },
  }))
  expect(upload.status()).toBe(200)
  const htmlAttachmentId = (await upload.json() as { id: string }).id
  const htmlPost = await confirmCommunityFixtureApiResponse(page.request.post(`/api/community/channels/${channelId}/messages`, {
    headers: CURRENT_COMMUNITY_FIXTURE_HEADERS,
    data: { content: `[alook-html-preview](${htmlAttachmentId})`, attachments: [htmlAttachmentId] },
  }))
  expect(htmlPost.status()).toBe(201)

  for (let i = 1; i <= 24; i++) {
    await actors.seed.seedMessage("alice", channelId, `Trailing spacer message ${i}\nExtra line for scroll headroom`)
  }

  await page.goto(`/c/channels/${serverId}/${channelId}`)
  const scroller = page.getByTestId(tid.messageScroller)
  await expect(scroller).toBeVisible()
  await expect(page.getByText("Trailing spacer message 24")).toBeVisible()

  const targets = [
    { name: "table", selector: '[data-streamdown="table-wrapper"]', index: 0, contentSelector: '[data-streamdown="table"]', placement: "header" as const, isHtml: false },
    { name: "code", selector: '[data-message-block-wrapper="code"]', index: 0, contentSelector: '[data-streamdown="code-block-body"]', placement: "header" as const, isHtml: false },
    { name: "redacted", selector: '[data-message-block-wrapper="code"]', index: 1, contentSelector: '[data-streamdown="code-block-body"]', placement: "header" as const, isHtml: false },
    { name: "html", selector: `[data-testid="${tid.htmlPreview(htmlAttachmentId)}"]`, index: 0, contentSelector: null as string | null, placement: "overlay" as const, isHtml: true },
  ]

  for (const target of targets) {
    const wrapperLocator = page.locator(target.selector).nth(target.index)
    // Locate the target row if virtualized outside the initial tail window
    if (await wrapperLocator.count() === 0) {
      const maxScroll = await scroller.evaluate((el) => el.scrollHeight - el.clientHeight)
      for (const ratio of [0.35, 0.2, 0.5, 0]) {
        await scroller.evaluate((el, y) => { el.scrollTop = y }, Math.round(maxScroll * ratio))
        await page.waitForTimeout(100)
        if (await wrapperLocator.count() > 0) break
      }
    }
    await expect(wrapperLocator).toBeVisible()
    await wrapperLocator.scrollIntoViewIfNeeded()
    if (target.isHtml) {
      await expect(wrapperLocator).toHaveAttribute("data-html-preview-status", "ready", { timeout: 20_000 })
    }
    await expect(wrapperLocator.locator('[data-slot="message-block-action-bar"]')).toBeAttached()

    const measurements = await scroller.evaluate(async (scrollEl, opts) => {
      const waitFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      const getWrapper = () => scrollEl.querySelectorAll<HTMLElement>(opts.selector)[opts.index]
      const measure = () => {
        const wrapper = getWrapper()
        if (!wrapper) throw new Error(`Missing wrapper for ${opts.name}`)
        const bar = wrapper.querySelector<HTMLElement>('[data-slot="message-block-action-bar"]')
        const hostSelector = opts.placement === "header"
          ? '[data-slot="message-block-action-bar-header"]'
          : '[data-slot="message-block-action-bar-sticky"]'
        const host = wrapper.querySelector<HTMLElement>(hostSelector)
        const virtualRow = wrapper.closest<HTMLElement>(".message-virtual-row")
        if (!bar || !host) throw new Error(`Missing action bar host for ${opts.name}`)
        const content = opts.contentSelector ? wrapper.querySelector<HTMLElement>(opts.contentSelector) : null
        const sr = scrollEl.getBoundingClientRect()
        const wr = wrapper.getBoundingClientRect()
        const br = bar.getBoundingClientRect()
        const hr = host.getBoundingClientRect()
        const cr = content ? content.getBoundingClientRect() : null
        return {
          scrollTop: scrollEl.scrollTop,
          scrollerTop: sr.top,
          wrapperTop: wr.top,
          wrapperBottom: wr.bottom,
          wrapperRight: wr.right,
          wrapperHeight: wr.height,
          barTop: br.top,
          barBottom: br.bottom,
          barRight: br.right,
          barHeight: br.height,
          hostHeight: hr.height,
          rowTransform: virtualRow ? getComputedStyle(virtualRow).transform : null,
          contentTop: cr?.top ?? null,
        }
      }

      // 1. At rest: place wrapper 80px below scroller top (with scrollTop > 500)
      const initial = measure()
      scrollEl.scrollTop += initial.wrapperTop - (initial.scrollerTop + 80)
      await waitFrame()
      const rest = measure()

      // 2. Mid-scroll: scroll 40px into the block when tall enough
      let mid: ReturnType<typeof measure> | null = null
      if (rest.wrapperHeight > rest.barHeight + 60) {
        scrollEl.scrollTop += rest.wrapperTop - (rest.scrollerTop - 40)
        await waitFrame()
        mid = measure()
      }

      // 3. Bottom-clamped: scroll so only 20px of the wrapper remains below scroller top
      const beforeClamp = measure()
      scrollEl.scrollTop += beforeClamp.wrapperBottom - (beforeClamp.scrollerTop + 20)
      await waitFrame()
      const clamped = measure()

      return { rest, mid, clamped }
    }, target)

    // Virtual row uses top positioning (no CSS transform) so sticky computes at real scrolled Y
    expect(measurements.rest.rowTransform, `${target.name} virtual row transform`).toBe("none")

    // Action bar host must have real toolbar height (never h-0)
    expect(measurements.rest.hostHeight, `${target.name} host height`).toBeGreaterThanOrEqual(24)

    expect(measurements.rest.scrollTop, `${target.name} rest scrollTop > 500`).toBeGreaterThan(500)
    expect(measurements.rest.barRight, `${target.name} rest right inset`).toBeLessThanOrEqual(measurements.rest.wrapperRight + 0.5)

    if (target.placement === "header") {
      // Non-occluding header bar sits cleanly above the block content at rest
      expect(measurements.rest.barTop, `${target.name} header top >= wrapper`).toBeGreaterThanOrEqual(measurements.rest.wrapperTop - 0.5)
      expect(measurements.rest.barBottom, `${target.name} header does not overlap content`).toBeLessThanOrEqual(measurements.rest.contentTop! + 0.5)

      if (measurements.mid) {
        expect(measurements.mid.barTop, `${target.name} mid top >= wrapper`).toBeGreaterThanOrEqual(measurements.mid.wrapperTop - 0.5)
        expect(measurements.mid.barBottom, `${target.name} mid bottom <= wrapper`).toBeLessThanOrEqual(measurements.mid.wrapperBottom + 0.5)
      }

      expect(measurements.clamped.wrapperBottom, `${target.name} reached bottom-clamp scroll position`).toBeLessThanOrEqual(measurements.clamped.scrollerTop + 30)
      expect(measurements.clamped.barTop, `${target.name} clamped top`).toBeGreaterThanOrEqual(measurements.clamped.wrapperTop - 0.5)
      expect(measurements.clamped.barBottom, `${target.name} clamped bottom`).toBeLessThanOrEqual(measurements.clamped.wrapperBottom + 0.5)
    } else {
      // Sticky overlay stays pinned inside top-right (+6px inset) at rest, mid-scroll, and bottom clamp
      expect(measurements.rest.barTop - measurements.rest.wrapperTop, `${target.name} rest top inset >= 4`).toBeGreaterThanOrEqual(4)
      expect(measurements.rest.barTop - measurements.rest.wrapperTop, `${target.name} rest top inset <= 10`).toBeLessThanOrEqual(10)
      expect(measurements.rest.barBottom, `${target.name} rest bottom`).toBeLessThanOrEqual(measurements.rest.wrapperBottom - 4)
      expect(measurements.rest.barRight, `${target.name} rest right inset`).toBeLessThanOrEqual(measurements.rest.wrapperRight - 4)

      if (measurements.mid) {
        expect(measurements.mid.barTop, `${target.name} mid top >= wrapper`).toBeGreaterThanOrEqual(measurements.mid.wrapperTop - 0.5)
        expect(measurements.mid.barBottom, `${target.name} mid bottom <= wrapper`).toBeLessThanOrEqual(measurements.mid.wrapperBottom + 0.5)
        expect(measurements.mid.barTop - measurements.mid.scrollerTop, `${target.name} mid sticky top >= 4`).toBeGreaterThanOrEqual(4)
        expect(measurements.mid.barTop - measurements.mid.scrollerTop, `${target.name} mid sticky top <= 10`).toBeLessThanOrEqual(10)
      }

      expect(measurements.clamped.wrapperBottom, `${target.name} reached bottom-clamp scroll position`).toBeLessThanOrEqual(measurements.clamped.scrollerTop + 30)
      expect(measurements.clamped.barTop, `${target.name} clamped top`).toBeGreaterThanOrEqual(measurements.clamped.wrapperTop - 0.5)
      expect(measurements.clamped.barBottom, `${target.name} clamped bottom`).toBeLessThanOrEqual(measurements.clamped.wrapperBottom - 4)
    }
  }
})

test("ordinary message deletion syncs realtime, preserves threaded tombstones, enforces private-channel admin boundary, and works on mobile", async ({ caseActors }) => {
  test.setTimeout(120_000)
  const actors = await caseActors(["alice", "bob"])
  const serverId = await actors.seed.seedServer("alice", `Msg delete ${Date.now()}`)
  const publicChannelId = await actors.seed.seedChannel("alice", serverId, "public-delete", "text")
  const privateCatId = await actors.seed.seedCategory("alice", serverId, "Private Delete", { private: true })
  const privateChannelId = await actors.seed.seedChannel("alice", serverId, "private-delete", "text", privateCatId)
  await actors.seed.seedJoinServer("alice", "bob", serverId)
  await actors.seed.seedChannelMember("alice", privateChannelId, actors.userId("bob"))

  const ownMsgId = await actors.seed.seedMessage("alice", publicChannelId, "Alice ordinary message to delete")
  await actors.seed.seedMessage("bob", publicChannelId, "Bob reply to deleted message", { replyToId: ownMsgId })
  const threadedMsgId = await actors.seed.seedMessage("alice", publicChannelId, "Alice threaded parent to delete")
  const threadId = await actors.seed.seedThread("alice", threadedMsgId, "Surviving side thread")
  await actors.seed.seedMessage("bob", threadId, "Inside surviving side thread")
  const bobPublicMsgId = await actors.seed.seedMessage("bob", publicChannelId, "Bob message moderated by admin")
  const bobPrivateMsgId = await actors.seed.seedMessage("bob", privateChannelId, "Bob message in private channel")
  const bobMobileMsgId = await actors.seed.seedMessage("bob", publicChannelId, "Bob message deleted on mobile")

  const { page: alice } = await actors.asUser("alice", { viewport: { width: 1280, height: 900 }, hasTouch: false, reducedMotion: "reduce" })
  const { page: bob } = await actors.asUser("bob", { viewport: { width: 1280, height: 900 }, hasTouch: false, reducedMotion: "reduce" })

  await Promise.all([
    alice.goto(`/c/channels/${serverId}/${publicChannelId}`),
    bob.goto(`/c/channels/${serverId}/${publicChannelId}`),
  ])

  const ownRowAlice = alice.getByTestId(tid.message(ownMsgId))
  const ownRowBob = bob.getByTestId(tid.message(ownMsgId))
  await expect(ownRowAlice).toBeVisible()
  await expect(ownRowBob).toBeVisible()

  // 1. Author deletes own ordinary message -> disappears for both users & flips Bob's reply quote
  await ownRowAlice.click({ button: "right" })
  await alice.getByRole("menuitem", { name: "Delete Message", exact: true }).click()
  const deleteDialog = alice.getByRole("alertdialog", { name: "Delete message?", exact: true })
  await expect(deleteDialog).toBeVisible()
  await deleteDialog.getByRole("button", { name: "Delete message", exact: true }).click()
  await expect(deleteDialog).toHaveCount(0)

  await expect(ownRowAlice).toHaveCount(0)
  await expect(ownRowBob).toHaveCount(0)
  await expect(alice.getByText("Original message was deleted")).toBeVisible()
  await expect(bob.getByText("Original message was deleted")).toBeVisible()

  // 2. Author deletes threaded parent -> popup warns about thread deletion, Cancel aborts, Confirm cascades deletion to side thread
  const threadedRowAlice = alice.getByTestId(tid.message(threadedMsgId))
  await threadedRowAlice.click({ button: "right" })
  await alice.getByRole("menuitem", { name: "Delete Message", exact: true }).click()
  const cancelThreadDialog = alice.getByRole("alertdialog", { name: "Delete message and thread?", exact: true })
  await expect(cancelThreadDialog).toBeVisible()
  await expect(cancelThreadDialog).toContainText("all replies in its thread")
  await cancelThreadDialog.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(cancelThreadDialog).toHaveCount(0)
  await expect(threadedRowAlice).toBeVisible()
  await expect(alice.getByTestId(tid.threadIndicator(threadedMsgId))).toBeVisible()

  await threadedRowAlice.click({ button: "right" })
  await alice.getByRole("menuitem", { name: "Delete Message", exact: true }).click()
  const threadDelDialog = alice.getByRole("alertdialog", { name: "Delete message and thread?", exact: true })
  await expect(threadDelDialog).toBeVisible()
  await threadDelDialog.getByRole("button", { name: "Delete message & thread", exact: true }).click()
  await expect(threadDelDialog).toHaveCount(0)

  await expect(threadedRowAlice).toHaveCount(0)
  await expect(bob.getByTestId(tid.message(threadedMsgId))).toHaveCount(0)
  await expect(alice.getByTestId(tid.messageDeleted(threadedMsgId))).toHaveCount(0)
  await expect(bob.getByTestId(tid.messageDeleted(threadedMsgId))).toHaveCount(0)
  await expect(alice.getByTestId(tid.threadIndicator(threadedMsgId))).toHaveCount(0)

  // 3. Public-channel admin deletes another user's message
  const bobPublicAlice = alice.getByTestId(tid.message(bobPublicMsgId))
  await bobPublicAlice.click({ button: "right" })
  await alice.getByRole("menuitem", { name: "Delete Message", exact: true }).click()
  await alice.getByRole("alertdialog", { name: "Delete message?", exact: true }).getByRole("button", { name: "Delete message", exact: true }).click()
  await expect(bobPublicAlice).toHaveCount(0)
  await expect(bob.getByTestId(tid.message(bobPublicMsgId))).toHaveCount(0)

  // Hard reload confirms zero IndexedDB zombie resurrection and deleted side thread stays gone
  await alice.reload()
  await expect(alice.getByTestId(tid.message(threadedMsgId))).toHaveCount(0)
  await expect(alice.getByTestId(tid.messageDeleted(threadedMsgId))).toHaveCount(0)
  await expect(alice.getByTestId(tid.threadIndicator(threadedMsgId))).toHaveCount(0)
  await expect(alice.getByTestId(tid.message(ownMsgId))).toHaveCount(0)
  await expect(alice.getByTestId(tid.message(bobPublicMsgId))).toHaveCount(0)

  // 4. Private-channel admin zero-bypass: Alice cannot delete Bob's message in private channel
  await alice.goto(`/c/channels/${serverId}/${privateChannelId}`)
  const bobPrivateAlice = alice.getByTestId(tid.message(bobPrivateMsgId))
  await expect(bobPrivateAlice).toBeVisible()
  await bobPrivateAlice.click({ button: "right" })
  await expect(alice.getByRole("menu")).toBeVisible()
  await expect(alice.getByRole("menuitem", { name: "Delete Message", exact: true })).toHaveCount(0)
  await alice.keyboard.press("Escape")

  // 5. Mobile 390x844 touch delete
  const { page: bobMobile } = await actors.asUser("bob", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: "reduce" })
  await installInputCapability(bobMobile, false)
  await bobMobile.goto(`/c/channels/${serverId}/${publicChannelId}`)
  const mobileRow = bobMobile.getByTestId(tid.message(bobMobileMsgId))
  await expect(mobileRow).toBeVisible()
  await mobileRow.getByText("Bob message deleted on mobile", { exact: true }).tap()
  const mobileDel = bobMobile.getByRole("menuitem", { name: "Delete Message", exact: true })
  await expect(mobileDel).toBeVisible()
  await mobileDel.tap()
  const mobileDialog = bobMobile.getByRole("alertdialog", { name: "Delete message?", exact: true })
  await expect(mobileDialog).toBeVisible()
  await mobileDialog.getByRole("button", { name: "Delete message", exact: true }).tap()
  await expect(mobileDialog).toHaveCount(0)
  await expect(mobileRow).toHaveCount(0)
})

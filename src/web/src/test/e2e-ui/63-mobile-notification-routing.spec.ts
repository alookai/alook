import { communityFixtureFetch } from "./_fixtures/business-contract"
import { devices } from "@playwright/test"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, DEFAULT_MESSAGE_PAGE_SIZE, type CommunityConversationEntryRead } from "@alook/shared"
import { expect, test } from "./_fixtures/case-fixture"
import { composerEditable } from "./_fixtures/actions"
import { expectPublicCommunityDocument } from "./_fixtures/community-ssr-frame"
import { tid } from "./_fixtures/testids"
import { WEB_URL } from "./_setup/paths"
import {
  type Bridge,
  foregroundActivation,
  installMobileBridge,
  prepareCase1,
  resumeActivation,
} from "./_fixtures/mobile-notification-activation"

test.describe("mobile notification chat routes (native bridge simulation)", () => {
  for (const mode of ["cold", "resume"] as const) {
    for (const surface of ["dm", "channel"] as const) {
      test(`${mode} ${surface} opens chat without a context sheet`, async ({ caseActors }, testInfo) => {
        const actors = await caseActors(["alice", "bob"])
        const { asUser } = actors
        const { serverId, channelId, channelMessageId, dmId, dmMessageId, captureMessageDoor } = await prepareCase1(actors)

        const { page } = await asUser("bob", devices["iPhone 13"])
        const targetId = surface === "dm" ? dmId : channelId
        const messageId = surface === "dm" ? dmMessageId : channelMessageId
        const activation = { notificationId: crypto.randomUUID(), targetId, messageId }
        await installMobileBridge(page, mode === "cold" ? activation : null)
        const door = await captureMessageDoor(page, targetId, messageId)
        await page.goto("/c/me/friends")
        if (mode === "resume") await resumeActivation(page, activation)
        const path = surface === "dm" ? `/c/me/${targetId}` : `/c/channels/${serverId}/${targetId}`
        await expect(page).toHaveURL(`${WEB_URL}${path}`)
        await expect.poll(() => page.evaluate(() => (
          window as typeof window & { __mobileNotificationQa: Bridge }
        ).__mobileNotificationQa.dismissed)).toEqual([activation.notificationId])
        expect(await page.evaluate(() => (window as typeof window & { __mobileNotificationQa: Bridge }).__mobileNotificationQa.documentLoads)).toBe(1)
        await expect(composerEditable(page)).toBeVisible({ timeout: 30_000 })
        await expect(page.getByTestId(tid.message(messageId))).toBeVisible()
        await expect(page.locator('[data-slot="sheet-content"]')).toHaveCount(0)
        const evidence = door.evidence()
        if (evidence) {
          expect(evidence.status).toBe(200)
          expect(evidence.payload.contractVersion).toBe(BUSINESS_SCHEMA_VERSION)
          expect(evidence.payload.message.id).toBe(messageId)
          expect(evidence.payload.message.channelId).toBe(targetId)
          expect(evidence.payload.channelId).toBe(targetId)
        } else {
          expect(door.requestCount()).toBe(0)
        }
        await testInfo.attach("message-door-evidence", { body: JSON.stringify({ simulation: "iPhone UA + Tauri command shim + browser visibility events", navigation: evidence ? "message resolution" : "cached conversation", evidence, messageDoorRequests: door.requestCount(), targetId, messageId, url: page.url() }), contentType: "application/json" })
        await testInfo.attach("chat", { body: await page.screenshot(), contentType: "image/png" })
      })
    }
  }

  for (const mode of ["foreground", "resume"] as const) {
    for (const surface of ["dm", "channel"] as const) {
      test(`cached ${mode} ${surface} opens directly in the same document`, async ({ caseActors }, testInfo) => {
        const actors = await caseActors(["alice", "bob"])
        const { serverId, channelId, channelMessageId, dmId, dmMessageId, captureMessageDoor } = await prepareCase1(actors)
        const { page } = await actors.asUser("bob", devices["iPhone 13"])
        const targetId = surface === "dm" ? dmId : channelId
        const messageId = surface === "dm" ? dmMessageId : channelMessageId
        const path = surface === "dm" ? `/c/me/${targetId}` : `/c/channels/${serverId}/${targetId}`
        const parent = surface === "dm" ? "/c/me" : `/c/channels/${serverId}`
        const activation = { notificationId: crypto.randomUUID(), targetId, messageId }
        await installMobileBridge(page, null)
        const door = await captureMessageDoor(page, targetId, messageId)
        await page.goto(path)
        await expect(composerEditable(page)).toBeVisible({ timeout: 30_000 })
        await expect(page.getByTestId(tid.message(messageId))).toBeVisible()
        const timeOrigin = await page.evaluate(() => performance.timeOrigin)
        await page.getByRole("button", { name: "Back", exact: true }).click()
        await expect(page).toHaveURL(`${WEB_URL}${parent}`)
        if (mode === "foreground") await foregroundActivation(page, activation)
        else await resumeActivation(page, activation)
        await expect(page).toHaveURL(`${WEB_URL}${path}`)
        await expect(composerEditable(page)).toBeVisible()
        await expect(page.getByTestId(tid.message(messageId))).toBeVisible()
        await expect.poll(() => page.evaluate(() => (
          window as typeof window & { __mobileNotificationQa: Bridge }
        ).__mobileNotificationQa.dismissed)).toEqual([activation.notificationId])
        expect(door.requestCount()).toBe(0)
        expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin)
        expect(await page.evaluate(() => (window as typeof window & { __mobileNotificationQa: Bridge }).__mobileNotificationQa.documentLoads)).toBe(1)
        await expect(page.locator('[data-slot="sheet-content"]')).toHaveCount(0)
        await testInfo.attach("cached-navigation-evidence", { body: JSON.stringify({ simulation: "iPhone UA + Tauri command shim", mode, surface, targetId, messageId, messageDoorRequests: door.requestCount(), timeOrigin, documentLoads: 1, url: page.url() }), contentType: "application/json" })
        await testInfo.attach("chat", { body: await page.screenshot(), contentType: "image/png" })
      })
    }
  }

  test("ordinary channel msg permalink retains its message anchor", async ({ caseActors }, testInfo) => {
    const actors = await caseActors(["alice", "bob"])
    const { asUser } = actors
    const { serverId, channelId, channelMessageId, channelSeq } = await prepareCase1(actors)
    const laterIds: string[] = []
    for (let index = 0; index < DEFAULT_MESSAGE_PAGE_SIZE + 8; index += 1) {
      laterIds.push(await actors.seed.seedMessage("alice", channelId, `Later window message ${index}`))
    }
    const readPointer = laterIds[DEFAULT_MESSAGE_PAGE_SIZE]
    const checkpoint = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${channelId}/read`, {
      method: "PUT",
      headers: { Cookie: actors.sessionCookie("bob"), Origin: WEB_URL, "Content-Type": "application/json" },
      body: JSON.stringify({ lastReadMessageId: readPointer }),
    })
    expect(checkpoint.ok).toBe(true)
    const defaultResponse = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${channelId}/messages?entry=1`, { headers: { Cookie: actors.sessionCookie("bob"), [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } })
    expect(defaultResponse.ok, `entry precondition status ${defaultResponse.status}`).toBe(true)
    const defaultEntry = await defaultResponse.json() as CommunityConversationEntryRead
    expect(defaultEntry.selection).toEqual({ reason: "read_pointer", anchorMessageId: readPointer })
    expect(defaultEntry.messages.some(message => message.id === channelMessageId)).toBe(false)
    expect(readPointer).not.toBe(laterIds.at(-1))

    const { page } = await asUser("bob", devices["iPhone 13"])
    const targetTestId = tid.message(channelMessageId)
    await page.addInitScript((messageTestId) => {
      const state = { highlighted: false, className: null as string | null }
      ;(window as typeof window & { __msgHighlightObserver?: typeof state }).__msgHighlightObserver = state
      const selector = `[data-testid="${messageTestId}"] .group`
      const check = (): boolean => {
        const group = document.querySelector(selector)
        if (group instanceof HTMLElement && group.classList.contains("bg-primary/10")) {
          state.highlighted = true
          state.className = group.className
          return true
        }
        return false
      }
      if (!check()) {
        const observer = new MutationObserver(() => {
          if (check()) observer.disconnect()
        })
        observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] })
      }
    }, targetTestId)
    const entryResponse = page.waitForResponse(response => {
      const url = new URL(response.url())
      return response.request().method() === "GET" && url.pathname === `/api/community/channels/${channelId}/messages`
        && url.searchParams.get("entry") === "1" && url.searchParams.get("anchorSeq") === String(channelSeq)
    })
    const response = await page.goto(`/c/channels/${serverId}/${channelId}?seq=${channelSeq}`, { waitUntil: "domcontentloaded" })
    expect(response?.ok()).toBe(true)
    const html = await response!.text()
    expectPublicCommunityDocument(html)
    const explicitResponse = await entryResponse
    expect(explicitResponse.ok()).toBe(true)
    const explicitEntry = await explicitResponse.json() as CommunityConversationEntryRead
    expect(explicitEntry.selection).toEqual({ reason: "explicit_anchor", anchorMessageId: channelMessageId })
    expect(explicitEntry.surfaceReceipt).toEqual({ channelId, surfaceKind: "channel" })
    expect(explicitEntry.messages).toEqual(expect.arrayContaining([expect.objectContaining({ id: channelMessageId })]))
    expect(explicitEntry.messages.some(message => message.id === readPointer)).toBe(false)
    const target = page.getByTestId(targetTestId)
    await expect(target).toBeVisible()
    await expect.poll(() => page.evaluate((messageTestId) => {
      const observerState = (window as typeof window & {
        __msgHighlightObserver?: { highlighted: boolean; className: string | null }
      }).__msgHighlightObserver
      const group = document.querySelector(`[data-testid="${messageTestId}"] .group`)
      const liveClass = group instanceof HTMLElement ? group.className : null
      return {
        highlighted: Boolean(observerState?.highlighted || group?.classList.contains("bg-primary/10")),
        className: observerState?.className ?? liveClass,
      }
    }, targetTestId)).toEqual({
      highlighted: true,
      className: expect.stringMatching(/(?:^|\s)bg-primary\/10(?:\s|$)/),
    })
    const position = () => target.evaluate((node, scrollerId) => {
      const root = node.closest(`[data-testid="${scrollerId}"]`) as HTMLElement
      const rect = node.getBoundingClientRect()
      const viewport = root.getBoundingClientRect()
      return { inView: rect.top >= viewport.top && rect.bottom <= viewport.bottom, scrollTop: root.scrollTop, ready: root.querySelector("[data-read-position-ready]")?.getAttribute("data-read-position-ready") }
    }, tid.messageScroller)
    await expect.poll(position).toMatchObject({ inView: true, ready: "true" })
    await expect(page).toHaveURL(`${WEB_URL}/c/channels/${serverId}/${channelId}`)
    await expect(composerEditable(page)).toBeVisible({ timeout: 30_000 })
    await testInfo.attach("msg-anchor-evidence", { body: JSON.stringify({ status: response!.status(), htmlBytes: Buffer.byteLength(html), selection: explicitEntry.selection, surfaceReceipt: explicitEntry.surfaceReceipt, anchorId: channelMessageId, readPointer, latestId: laterIds.at(-1), defaultWindowIds: defaultEntry.messages.map(message => message.id), explicitWindowIds: explicitEntry.messages.map(message => message.id), position: await position(), url: page.url() }), contentType: "application/json" })
  })

  for (const surface of ["dm", "channel"] as const) {
    test(`ordinary ${surface} seq permalink retains message context`, async ({ caseActors }, testInfo) => {
      const actors = await caseActors(["alice", "bob"])
      const { asUser } = actors
      const { serverId, channelId, channelMessageId, dmId, dmMessageId, dmSeq, channelSeq } = await prepareCase1(actors)

      const { page } = await asUser("bob", devices["iPhone 13"])
      const targetId = surface === "dm" ? dmId : channelId
      const messageId = surface === "dm" ? dmMessageId : channelMessageId
      const targetSeq = surface === "dm" ? dmSeq : channelSeq
      const route = surface === "dm" ? `/c/me/${targetId}` : `/c/channels/${serverId}/${targetId}`
      const responsePromise = page.waitForResponse((response) => {
        const url = new URL(response.url())
        return url.pathname === `/api/community/channels/${targetId}/messages`
          && url.searchParams.get("anchorSeq") === String(targetSeq) && response.ok()
      })
      await page.goto(`${route}?seq=${targetSeq}`)
      const response = await responsePromise
      const payload = await response.json()
      const content = surface === "dm" ? "DM notification route evidence" : "Channel notification route evidence"
      expect(payload.messages).toEqual(expect.arrayContaining([expect.objectContaining({ id: messageId, content })]))
      const inScroller = page.getByTestId(tid.messageScroller).getByTestId(tid.message(messageId)).getByText(content, { exact: true })
      const inSheet = page.locator('[data-slot="sheet-content"] [data-anchor-row="1"]').getByText(content, { exact: true })
      await expect(inScroller.or(inSheet).first()).toBeVisible()
      await testInfo.attach("permalink-context", { body: JSON.stringify({ status: response.status(), messageId, url: page.url() }), contentType: "application/json" })
      await testInfo.attach("context", { body: await page.screenshot(), contentType: "image/png" })
    })
  }

  for (const kind of ["deleted", "revoked"] as const) {
    test(`${kind} target shows an unavailable message page with the normal Inbox action`, async ({ caseActors }, testInfo) => {
      const actors = await caseActors(["alice", "bob"])
      const { asUser, userId } = actors
      const { seedCategory, seedChannel, seedChannelMember, seedMessage } = actors.seed
      const { deleteAsAlice, serverId, captureMessageDoor } = await prepareCase1(actors)

      const categoryId = kind === "revoked" ? await seedCategory("alice", serverId, `private-${Date.now()}`, { private: true }) : undefined
      const targetId = await seedChannel("alice", serverId, `${kind}-${Date.now()}`, "text", categoryId)
      if (kind === "revoked") await seedChannelMember("alice", targetId, userId("bob"))
      const messageId = await seedMessage("alice", targetId, `${kind} target evidence`)
      await deleteAsAlice(kind === "deleted" ? `/api/community/channels/${targetId}` : `/api/community/channels/${targetId}/members/${userId("bob")}`)
      const { page } = await asUser("bob", devices["iPhone 13"])
      await installMobileBridge(page, null)
      const door = await captureMessageDoor(page, targetId, messageId)
      const route = `/c/channels/${serverId}`
      await page.goto(route)
      await expect(page.getByTestId(tid.inboxTrigger)).toBeVisible({ timeout: 30_000 })
      const activation = { notificationId: crypto.randomUUID(), targetId, messageId }
      await resumeActivation(page, activation)
      const { status } = await door.result
      expect([403, 404]).toContain(status)
      await expect(page).toHaveURL(`${WEB_URL}/c/messages/${messageId}`)
      const unavailableAlert = page.getByTestId(tid.messageRouteAlert(messageId))
      await expect(unavailableAlert).toHaveCount(1)
      await expect(unavailableAlert).toBeVisible()
      await expect(unavailableAlert).toHaveText("This conversation is unavailable.")
      await page.getByRole("button", { name: /^Open Inbox(?:, \d+ unread)?$/ }).click()
      await expect(page).toHaveURL(`${WEB_URL}/c/me`)
      await expect(page.getByTestId(tid.inboxTrigger)).toBeVisible()
      await expect(page.getByTestId(tid.inboxTrigger)).toHaveAttribute("aria-expanded", "true")
      const inbox = page.getByTestId(tid.userBarExtension)
      await expect(inbox).toHaveCount(1)
      await expect(inbox).toBeVisible()
      await expect(inbox.locator("xpath=ancestor::*[@inert or @aria-hidden='true']")).toHaveCount(0)
      await expect.poll(() => page.evaluate(() => (
        window as typeof window & { __mobileNotificationQa: Bridge }
      ).__mobileNotificationQa.dismissed)).toEqual([activation.notificationId])
      const inboxHref = page.url()
      const friendsLink = page.getByRole("link", { name: /^Friends(?:, \d+ new requests)?$/ })
      await friendsLink.click()
      await expect(page).toHaveURL(`${WEB_URL}/c/me`)
      await expect(page.getByTestId(tid.inboxTrigger)).toHaveAttribute("aria-expanded", "false")
      await expect(page.getByTestId(tid.userBarExtension)).toHaveCount(0)
      await friendsLink.click()
      await expect(page).toHaveURL(`${WEB_URL}/c/me/friends`)
      await expect.poll(() => page.evaluate(() => (
        window as typeof window & { __mobileNotificationQa: Bridge }
      ).__mobileNotificationQa.dismissed)).toEqual([activation.notificationId])
      await testInfo.attach("fallback-evidence", { body: JSON.stringify({ kind, status, inboxHref, url: page.url() }), contentType: "application/json" })
    })
  }
})

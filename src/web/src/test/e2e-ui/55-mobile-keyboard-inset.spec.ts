import { test, expect } from "./_fixtures/case-fixture"
import { composerEditable, gotoAfterUserWsAuth, ignoreNextDevToolsPointerCapture, installInputCapability } from "./_fixtures/actions"
import { DEFAULT_MOBILE_VIEWPORT, installMobileKeyboard } from "./_fixtures/mobile-keyboard"
import { tid } from "./_fixtures/testids"
import {
  seedScrollCase,
  waitForStableTail,
  type PostedMessageIdentity,
} from "./_fixtures/message-scroll-characterization"

test.describe("composer and viewport scroll anchors — mobile keyboard", () => {
  test("mobile keyboard inset mode drives alook:keyboard-change CSS variables across focus and Send", async ({ caseActors }) => {
    test.setTimeout(90_000)
    const actors = await caseActors(["alice", "bob", "carol"])
    const { serverId, composerChannelId } = await seedScrollCase(actors)
    const alice = await actors.asUser("alice")

    await installInputCapability(alice.page, false)
    const keyboard = await installMobileKeyboard(alice.page, {
      mode: "inset",
      width: DEFAULT_MOBILE_VIEWPORT.width,
      closedHeight: DEFAULT_MOBILE_VIEWPORT.height,
      insetHeight: 324,
      steps: 4,
      initialDelayMs: 16,
    })

    try {
      await gotoAfterUserWsAuth(alice.page, `/c/channels/${serverId}/${composerChannelId}`)
      const scroller = alice.page.getByTestId(tid.messageScroller)
      const editable = composerEditable(alice.page)
      const sendButton = alice.page.getByTestId(tid.composerSend)
      await expect(editable).toBeVisible()
      await waitForStableTail(scroller, "mobile-inset-initial-tail")
      await ignoreNextDevToolsPointerCapture(alice.page)

      await editable.click()
      await keyboard.waitForState("open")
      const openVars = await alice.page.evaluate(() => ({
        bottom: document.documentElement.style.getPropertyValue("--alook-keyboard-bottom"),
        progress: document.documentElement.style.getPropertyValue("--alook-keyboard-progress"),
      }))
      expect(openVars.bottom).toMatch(/vw$/)
      expect(openVars.bottom).not.toBe("0vw")
      expect(openVars.progress).toContain("calc(")

      const content = `mobile inset submit ${Date.now()}\nsecond line for inset close verification`
      await editable.fill(content)
      const post = alice.page.waitForResponse((response) => (
        response.request().method() === "POST"
        && new URL(response.url()).pathname === `/api/community/channels/${composerChannelId}/messages`
      ))
      await sendButton.click()
      const response = await post
      expect(response.status()).toBe(201)
      const result = await response.json() as { message: PostedMessageIdentity }
      await keyboard.waitForState("closed")
      const closedVars = await alice.page.evaluate(() => ({
        bottom: document.documentElement.style.getPropertyValue("--alook-keyboard-bottom"),
        progress: document.documentElement.style.getPropertyValue("--alook-keyboard-progress"),
      }))
      expect(closedVars.bottom).toBe("0vw")
      expect(closedVars.progress).toBe("")
      await waitForStableTail(scroller, "mobile-inset-after-close")
      await expect(alice.page.getByTestId(tid.message(result.message.id))).toBeVisible()
      await expect(alice.page.getByTestId(tid.scrollToPresent)).toBeHidden()
    } finally {
      await keyboard.dispose()
    }
  })
})

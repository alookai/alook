import type { Page } from "@playwright/test"
import { type CaseActors, expect } from "./_fixtures/case-fixture"
import { tid } from "./_fixtures/testids"

export const shellGroup = (page: Page) => page.locator('[data-slot="resizable-panel-group"][id="community-shell"]')
export const shellPanel = (page: Page, id: "sidebar" | "main") => (
  page.locator(`[data-slot="resizable-panel"][data-testid="${id}"]`)
)

export async function expectPanelToFillGroup(page: Page, id: "sidebar" | "main"): Promise<void> {
  const [groupRect, panelRect] = await Promise.all([
    shellGroup(page).boundingBox(),
    shellPanel(page, id).boundingBox(),
  ])
  expect(groupRect).not.toBeNull()
  expect(panelRect).not.toBeNull()
  expect(Math.abs(panelRect!.x - groupRect!.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(panelRect!.width - groupRect!.width)).toBeLessThanOrEqual(1)
}

export async function installMeLoadingProbe(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state = window as typeof window & { __wrongMeConversationLoadingSeen?: boolean }
    state.__wrongMeConversationLoadingSeen = false
    const inspect = () => {
      if (location.pathname.startsWith("/c/me/") && document.querySelector('[aria-label="Loading conversation"]')) {
        state.__wrongMeConversationLoadingSeen = true
      }
    }
    new MutationObserver(inspect).observe(document.documentElement, { childList: true, subtree: true })
    inspect()
  })
}

export async function expectNoWrongMeConversationLoading(page: Page): Promise<void> {
  expect(await page.evaluate(() => (
    window as typeof window & { __wrongMeConversationLoadingSeen?: boolean }
  ).__wrongMeConversationLoadingSeen)).toBe(false)
}

export async function expectSeqTargetVisible(page: Page, messageId: string, text: string): Promise<void> {
  const inScroller = page.getByTestId(tid.messageScroller).getByTestId(tid.message(messageId)).getByText(text)
  const inContextDialog = page.getByRole("dialog").getByText(text)
  await expect(inScroller.or(inContextDialog).first()).toBeVisible()
}


export async function prepareCase1(actors: CaseActors, repliesOutsideRoots = false) {
  const { userId } = actors
  const { seedServer, seedChannel, seedDm, seedMark, seedMessage, seedThread } = actors.seed
  const serverId: string = await seedServer("alice", `Mobile ${Date.now()}`)
  const channelId: string = await seedChannel("alice", serverId, "mobile-chan")
  const parentReplyTo = repliesOutsideRoots ? await seedMessage("alice", channelId, "mobile unpinned original") : undefined
  const parentMessageId = await seedMessage("alice", channelId, "mobile seq command target", parentReplyTo ? { replyToId: parentReplyTo } : undefined)
  const childChannelId: string = await seedThread("alice", parentMessageId, "mobile-child")
  const childReplyTo = repliesOutsideRoots ? await seedMessage("alice", childChannelId, "mobile unmarked original") : undefined
  const childMessageId = await seedMessage("alice", childChannelId, "mobile child seq target", childReplyTo ? { replyToId: childReplyTo } : undefined)
  await seedMark("alice", childChannelId, childMessageId)
  const dmId: string = await seedDm("alice", userId("bob"))
  return { serverId, channelId, childChannelId, dmId, parentMessageId, childMessageId, parentReplyTo, childReplyTo }
}

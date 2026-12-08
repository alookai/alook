import type { Page, Route } from "@playwright/test"
import { communityFixtureFetch } from "./_fixtures/business-contract"
import { expect, type CaseActors, type CaseResources } from "./_fixtures/case-fixture"
import { tid } from "./_fixtures/testids"
import { WEB_URL } from "./_setup/paths"

export async function prepareCase(actors: CaseActors) {
  const { sessionCookie } = actors
  async function setReadCheckpoint(channelId: string, messageId: string): Promise<void> {
    const response = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${channelId}/read`, {
      method: "PUT",
      headers: {
        Cookie: sessionCookie("alice"),
        "Content-Type": "application/json",
        Origin: WEB_URL,
      },
      body: JSON.stringify({ lastReadMessageId: messageId }),
    })
    expect(response.ok).toBe(true)
  }
  return { setReadCheckpoint }
}

export type Geometry = {
  scrollTop: number
  scrollHeight: number
  firstVisibleId: string | null
  firstVisibleOffset: number | null
}

export async function readGeometry(page: Page): Promise<Geometry> {
  return page.getByTestId(tid.messageScroller).evaluate((element) => {
    const root = element as HTMLElement
    const rootRect = root.getBoundingClientRect()
    const row = Array.from(root.querySelectorAll<HTMLElement>("[data-msg-id]"))
      .find((candidate) => {
        const rect = candidate.getBoundingClientRect()
        return rect.bottom > rootRect.top + 1 && rect.top < rootRect.bottom - 1
      }) ?? null
    const rect = row?.getBoundingClientRect() ?? null
    return {
      scrollTop: root.scrollTop,
      scrollHeight: root.scrollHeight,
      firstVisibleId: row?.dataset.msgId ?? null,
      firstVisibleOffset: rect ? rect.top - rootRect.top : null,
    }
  })
}

export async function waitForStableGeometry(page: Page): Promise<Geometry> {
  let previous = ""
  let stable: Geometry | null = null
  await expect.poll(async () => {
    await page.getByTestId(tid.messageScroller).evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    const next = await readGeometry(page)
    const signature = JSON.stringify(next)
    if (signature === previous) stable = next
    previous = signature
    return stable !== null
  }, { timeout: 20_000 }).toBe(true)
  return stable!
}

export async function readMessageOffset(page: Page, messageId: string): Promise<number | null> {
  return page.getByTestId(tid.messageScroller).evaluate((element, id) => {
    const root = element as HTMLElement
    const row = Array.from(root.querySelectorAll<HTMLElement>("[data-msg-id]"))
      .find((candidate) => candidate.dataset.msgId === id)
    return row ? row.getBoundingClientRect().top - root.getBoundingClientRect().top : null
  }, messageId)
}

export async function holdNextPage(page: Page, channelId: string, param: "cursor" | "since" | "anchor" | "anchorSeq", caseResources: CaseResources, cursor?: string) {
  let release!: () => void
  let resolveMatched!: () => void
  let consumed = false
  const gate = new Promise<void>((resolve) => { release = resolve })
  caseResources.own(release, async (captured) => { captured() })
  const matched = new Promise<void>((resolve) => { resolveMatched = resolve })
  caseResources.own(resolveMatched, async (captured) => { captured() })
  const pattern = `**/api/community/channels/${channelId}/messages**`
  const handler = async (route: Route) => {
    const url = new URL(route.request().url())
    if (!consumed && url.searchParams.has(param) && (cursor === undefined || url.searchParams.get(param) === cursor)) {
      consumed = true
      resolveMatched()
      await gate
    }
    await route.fallback()
  }
  await page.route(pattern, handler)
  return {
    matched,
    release,
    wasMatched: () => consumed,
    dispose: async () => {
      release()
      await page.unroute(pattern, handler)
    },
  }
}

export async function moveToEdge(page: Page, edge: "start" | "end"): Promise<void> {
  await page.getByTestId(tid.messageScroller).evaluate((element, target) => {
    element.scrollTop = target === "start" ? 0 : element.scrollHeight
    element.dispatchEvent(new Event("scroll"))
  }, edge)
}

export function expectAnchorPreserved(before: Geometry, retainedOffset: number | null, label: string): void {
  expect(retainedOffset, `${label}: retained message`).not.toBeNull()
  expect(
    Math.abs((retainedOffset ?? 0) - (before.firstVisibleOffset ?? 0)),
    `${label}: viewport offset`,
  ).toBeLessThanOrEqual(1)
}

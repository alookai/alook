import { communityFixtureFetch } from "./_fixtures/business-contract"
import type { Page, Request } from "@playwright/test"
import { expect, type CaseActors } from "./_fixtures/case-fixture"
import { WEB_URL } from "./_setup/paths"
import { tid } from "./_fixtures/testids"

export type SurfaceGeometry = {
  viewport: { width: number; height: number }
  userBar: { top: number; surfaceBottom: number; bottom: number; left: number; right: number; width: number }
  card: { top: number; bottom: number; left: number; right: number; width: number; height: number }
  borders: {
    expectedColor: string
    card: BorderGeometry
    userBar: BorderGeometry
  }
  seam: {
    cardTopLeft: string
    cardTopRight: string
    cardBottomLeft: string
    cardBottomRight: string
    userBarTopLeft: string
    userBarTopRight: string
    userBarBottomLeft: string
    userBarBottomRight: string
  }
  userBarOwnsCenter: boolean
  rootScrollTop: number
}

export type BorderGeometry = Record<"top" | "right" | "bottom" | "left", {
  width: string
  color: string
}>

export async function removeServerChannels(serverId: string, sessionCookie: CaseActors["sessionCookie"]) {
  const headers = { Cookie: sessionCookie("alice"), Origin: WEB_URL }
  const response = await communityFixtureFetch(`${WEB_URL}/api/community/servers/${serverId}/channels`, { headers })
  if (!response.ok) throw new Error(`list server channels failed (${response.status})`)
  const body = await response.json() as { channels: Array<{ id: string }> }
  for (const channel of body.channels) {
    const deleted = await communityFixtureFetch(`${WEB_URL}/api/community/channels/${channel.id}`, {
      method: "DELETE",
      headers,
    })
    if (!deleted.ok) throw new Error(`delete server channel failed (${deleted.status})`)
  }
}

export async function surfaceGeometry(page: Page): Promise<SurfaceGeometry> {
  return page.getByTestId(tid.userBarExtension).evaluate((card, ids) => {
    const userBar = document.querySelector<HTMLElement>(
      `[data-testid='${ids.userBar}']`,
    )
    const userBarSurface = userBar?.querySelector<HTMLElement>(
      "[data-slot='community-user-bar-base']",
    ) ?? null
    const inboxBarSurface = userBar?.querySelector<HTMLElement>(
      "[data-slot='community-inbox-bar']",
    ) ?? null
    if (!userBar || !userBarSurface) {
      throw new Error("missing User Bar Extension geometry")
    }
    const wrapperRect = userBar.getBoundingClientRect()
    const userRect = userBarSurface.getBoundingClientRect()
    const inboxRect = inboxBarSurface?.getBoundingClientRect() ?? null
    const topSurfaceStyle = inboxBarSurface ? getComputedStyle(inboxBarSurface) : getComputedStyle(userBarSurface)
    const cardRect = card.getBoundingClientRect()
    const cardStyle = getComputedStyle(card)
    const userBarStyle = getComputedStyle(userBarSurface)
    const reference = document.createElement("div")
    reference.className = "border border-border/40"
    reference.style.position = "fixed"
    reference.style.visibility = "hidden"
    ;(card.parentElement ?? document.body).appendChild(reference)
    const expectedColor = getComputedStyle(reference).borderTopColor
    reference.remove()
    const borders = (style: CSSStyleDeclaration) => ({
      top: { width: style.borderTopWidth, color: style.borderTopColor },
      right: { width: style.borderRightWidth, color: style.borderRightColor },
      bottom: { width: style.borderBottomWidth, color: style.borderBottomColor },
      left: { width: style.borderLeftWidth, color: style.borderLeftColor },
    })
    const hit = document.elementFromPoint(
      userRect.left + userRect.width / 2,
      userRect.top + userRect.height / 2,
    )
    return {
      viewport: { width: innerWidth, height: innerHeight },
      userBar: {
        top: inboxRect ? inboxRect.top : userRect.top,
        surfaceBottom: userRect.bottom,
        bottom: wrapperRect.bottom,
        left: userRect.left,
        right: userRect.right,
        width: userRect.width,
      },
      card: {
        top: cardRect.top,
        bottom: cardRect.bottom,
        left: cardRect.left,
        right: cardRect.right,
        width: cardRect.width,
        height: cardRect.height,
      },
      borders: {
        expectedColor,
        card: borders(cardStyle),
        userBar: {
          ...borders(userBarStyle),
          top: { width: topSurfaceStyle.borderTopWidth, color: topSurfaceStyle.borderTopColor },
        },
      },
      seam: {
        cardTopLeft: cardStyle.borderTopLeftRadius,
        cardTopRight: cardStyle.borderTopRightRadius,
        cardBottomLeft: cardStyle.borderBottomLeftRadius,
        cardBottomRight: cardStyle.borderBottomRightRadius,
        userBarTopLeft: topSurfaceStyle.borderTopLeftRadius,
        userBarTopRight: topSurfaceStyle.borderTopRightRadius,
        userBarBottomLeft: userBarStyle.borderBottomLeftRadius,
        userBarBottomRight: userBarStyle.borderBottomRightRadius,
      },
      userBarOwnsCenter: !!hit && userBar.contains(hit),
      rootScrollTop: document.scrollingElement?.scrollTop ?? 0,
    }
  }, {
    userBar: tid.userBar,
  })
}

export const FLOATING_INBOX_GAP_PX = 8

export function expectFramelessInboxContract(geometry: SurfaceGeometry) {
  expect(Math.abs(geometry.card.left - geometry.userBar.left)).toBeLessThanOrEqual(1)
  expect(Math.abs(geometry.card.right - geometry.userBar.right)).toBeLessThanOrEqual(1)
  expect(Math.abs(geometry.card.width - geometry.userBar.width)).toBeLessThanOrEqual(1)
  expect(geometry.borders.expectedColor).not.toBe("rgba(0, 0, 0, 0)")

  for (const side of ["top", "right", "bottom", "left"] as const) {
    expect(geometry.borders.card[side].width).toBe("0px")
  }
  for (const side of ["top", "right", "bottom", "left"] as const) {
    expect(geometry.borders.userBar[side].width).toBe("1px")
  }
  expect(Math.abs(geometry.card.bottom - (geometry.userBar.top - FLOATING_INBOX_GAP_PX))).toBeLessThanOrEqual(1)
}

export function observeWrites(page: Page) {
  const writes: string[] = []
  const listener = (request: Request) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) {
      writes.push(`${request.method()} ${new URL(request.url()).pathname}`)
    }
  }
  page.on("request", listener)
  return { writes, stop: () => page.off("request", listener) }
}

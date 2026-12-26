import { expect, test } from "./_fixtures/community-fixture"
import { expectMinTouchTarget } from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"

function motionCanvasGeometry(element: Element) {
  const canvas = element.firstElementChild
  if (!(canvas instanceof HTMLElement)) return null
  const stage = element.getBoundingClientRect()
  const painted = canvas.getBoundingClientRect()
  const transform = new DOMMatrix(getComputedStyle(canvas).transform)
  return {
    width: stage.width, height: stage.height, layoutWidth: (element as HTMLElement).clientWidth,
    canvasWidth: canvas.offsetWidth, canvasHeight: canvas.offsetHeight,
    scaleX: transform.a, scaleY: transform.d, skewX: transform.c, skewY: transform.b,
    paintedWidth: painted.width, paintedHeight: painted.height,
    left: painted.left - stage.left, top: painted.top - stage.top,
  }
}

test("landing gallery preserves order, responsive geometry, and keyboard selection across viewports", async ({ page }) => {
  test.slow()
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto("/")
  const order = await page.locator("#workspace, #use-cases, #testimonials, #product").evaluateAll(elements => elements.map(element => element.id))
  expect(order).toEqual(["workspace", "use-cases", "testimonials", "product"])
  await expect(page.getByRole("heading", { name: "Imagine your team and friends here" })).toHaveCount(1)

  for (const width of [1440, 640, 639, 320]) {
    await page.setViewportSize({ width, height: 900 })
    await page.evaluate(() => new Promise<void>((resolveValue) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolveValue()))
    }))
    const tabs = page.getByRole("tablist", { name: "Features" }).getByRole("tab")
    await tabs.first().scrollIntoViewIfNeeded()
    await expect(tabs).toHaveCount(8)
    for (const tab of await tabs.all()) {
      await tabs.first().evaluate(element => element.parentElement!.scrollIntoView({ block: "center" }))
      await tab.click()
      await expect(tab).toHaveAttribute("aria-selected", "true")
      await expect(page.locator("#product").getByRole("tabpanel")).toHaveCount(1)
      const bounds = await tab.boundingBox()
      if (width < 640) {
        const hitMetrics = await tab.evaluate((el) => {
          const rect = el.getBoundingClientRect()
          const afterHeight = parseFloat(getComputedStyle(el, "::after").height)
          const hitX = rect.left + rect.width / 2
          return {
            afterHeight,
            hitAbove: document.elementFromPoint(hitX, rect.top - 6)?.closest('[role="tab"]') === el,
            hitBelow: document.elementFromPoint(hitX, rect.bottom + 6)?.closest('[role="tab"]') === el,
          }
        })
        expectMinTouchTarget(hitMetrics.afterHeight)
        expect(hitMetrics.hitAbove).toBe(true)
        expect(hitMetrics.hitBelow).toBe(true)
      } else {
        expect(bounds!.height).toBeGreaterThanOrEqual(24)
        expect(bounds!.height).toBeLessThanOrEqual(34)
      }
      expect(bounds!.x).toBeGreaterThanOrEqual(0)
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      const stage = page.locator("#product").getByRole("tabpanel").locator(":scope > div").last()
      await stage.scrollIntoViewIfNeeded()
      await expect(stage.locator(`:scope > figure, :scope > div[aria-label], :scope > div:has([role=img]), :scope > div:has([data-testid='${tid.profileCard}'])`).first()).toBeVisible()
      const motion = stage.getByTestId(tid.landingMotionStage).first()
      if (await tab.textContent() === "Agent identity") {
        await expect(stage.getByTestId(tid.profileCard)).toBeVisible()
        await expect(motion).toHaveCount(0)
      } else {
        await expect(async () => {
          const geometry = await motion.evaluate(motionCanvasGeometry)
          expect(geometry).not.toBeNull()
          expect(geometry!.width).toBeGreaterThan(0)
          expect(geometry!.height).toBeGreaterThan(0)
          expect(geometry!.canvasWidth).toBe(1120)
          expect(geometry!.canvasHeight).toBeGreaterThan(0)
          expect(geometry!.scaleX).toBeCloseTo(geometry!.layoutWidth / 1120, 3)
          expect(geometry!.scaleY).toBeCloseTo(geometry!.scaleX, 3)
          expect(geometry!.skewX).toBe(0)
          expect(geometry!.skewY).toBe(0)
          expect(geometry!.paintedWidth).toBeCloseTo(geometry!.width, 0)
          expect(geometry!.paintedHeight).toBeCloseTo(geometry!.height, 0)
          expect(geometry!.left).toBeCloseTo(0, 0)
          expect(geometry!.top).toBeCloseTo(0, 0)

          const railTab = await motion.evaluate((stageEl, homeButtonTestId) => {
            const nav = stageEl.querySelector<HTMLElement>('[data-alook="server-rail"]')
            const tab = nav?.querySelector<HTMLElement>('[data-slot="community-server-rail-active-tab"]')
            const target = nav?.querySelector<HTMLElement>("[data-rail-active-tab-target]")
            const iconBox = target?.querySelector<HTMLElement>("[data-rail-active-tab-box]") ?? target
            const homeBtn = nav?.querySelector<HTMLElement>(`[data-testid="${homeButtonTestId}"]`)
            if (!nav || !tab || !target || !iconBox || !homeBtn) return null
            const navRect = nav.getBoundingClientRect()
            const tabRect = tab.getBoundingClientRect()
            const iconRect = iconBox.getBoundingClientRect()
            const homeRect = homeBtn.getBoundingClientRect()
            const scaleY = nav.offsetHeight > 0 ? navRect.height / nav.offsetHeight : 1
            return {
              kind: target.dataset.railActiveTabTarget ?? "server",
              isolation: getComputedStyle(nav).isolation,
              tabTopLocal: (tabRect.top - navRect.top) / scaleY,
              tabHeightLocal: tabRect.height / scaleY,
              iconTopLocal: (iconRect.top - navRect.top) / scaleY,
              iconHeightLocal: iconRect.height / scaleY,
              homeBottomLocal: (homeRect.bottom - navRect.top) / scaleY,
            }
          }, tid.homeButton)
          expect(railTab).not.toBeNull()
          expect(railTab!.isolation).toBe("isolate")
          expect(railTab!.tabHeightLocal).toBeCloseTo(railTab!.iconHeightLocal + 8, 0)
          expect(railTab!.tabTopLocal).toBeCloseTo(railTab!.iconTopLocal - 4, 0)
          if (railTab!.kind !== "home") {
            expect(railTab!.tabTopLocal).toBeGreaterThanOrEqual(railTab!.homeBottomLocal - 1)
          }
        }).toPass({ timeout: 10_000 })
        // every deferred media slot of a motion tab must hold live media (main #1168)
        const liveMedia = `[data-testid="${tid.landingMotionStage}"]:visible, [data-testid="${tid.landingMobileMotionStage}"]:visible`
        await expect.poll(async () => {
          if (!await stage.locator(liveMedia).count()) return false
          const slots = await stage.locator("[data-landing-deferred]:visible").all()
          // a slot is live once its motion stage is mounted; the phone stage may sit hidden between beats
          const mounted = `[data-testid="${tid.landingMotionStage}"], [data-testid="${tid.landingMobileMotionStage}"]`
          const liveCounts = await Promise.all(slots.map(slot => slot.locator(mounted).count()))
          return liveCounts.every(count => count > 0)
        }, { message: `Live gallery media at ${width}px for ${await tab.textContent()}` }).toBe(true)
      }
      if (await tab.textContent() === "Remote control") {
        const screenRatio = await motion.evaluate(element => {
          const canvas = element.firstElementChild!
          return canvas.getBoundingClientRect().width / element.getBoundingClientRect().width
        })
        expect(screenRatio).toBeCloseTo(1, 2)
        const phone = stage.getByTestId(tid.landingMobileMotionStage)
        const phoneRatio = await phone.evaluate(element => element.firstElementChild!.getBoundingClientRect().width / element.getBoundingClientRect().width)
        expect(phoneRatio).toBeCloseTo(1, 2)
      }
      const tabTops = await tabs.evaluateAll(elements => elements.map(element => element.getBoundingClientRect().top))
      expect(Math.max(...tabTops) - Math.min(...tabTops)).toBeLessThanOrEqual(1)
      await expect(page.getByRole("button", { name: /feature rotation/ })).toHaveCount(0)
      const geometry = await stage.evaluate(element => {
        const box = element.getBoundingClientRect()
        return { top: box.top + window.scrollY, height: box.height, children: [...element.children].map(child => {
          const rect = child.getBoundingClientRect()
          return { top: rect.top - box.top, bottom: rect.bottom - box.top }
        }) }
      })
      expect(geometry.children.every(child => child.top >= -1 && child.bottom <= geometry.height + 1), JSON.stringify({ width, tab: await tab.textContent(), geometry })).toBe(true)
    }
    await tabs.last().press("Home")
    await expect(tabs.first()).toBeFocused()
    await expect(tabs.first()).toHaveAttribute("aria-selected", "true")
  }
})


test("landing gallery mobile playback scales the complete original scene", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await page.goto("/", { waitUntil: "networkidle" })
  const stage = page.locator("#product").getByRole("tabpanel").locator(":scope > div").last()
  await stage.scrollIntoViewIfNeeded()
  const motion = stage.getByTestId(tid.landingMotionStage)
  await motion.scrollIntoViewIfNeeded()
  await expect.poll(async () => Number(await motion.getAttribute("data-beat"))).toBeGreaterThanOrEqual(3)
  const geometry = await motion.evaluate(motionCanvasGeometry)
  expect(geometry).not.toBeNull()
  expect(geometry!.width).toBeGreaterThan(0)
  expect(geometry!.height).toBeGreaterThan(0)
  expect(geometry!.canvasWidth).toBe(1120)
  expect(geometry!.canvasHeight).toBeGreaterThan(0)
  expect(geometry!.scaleX).toBeCloseTo(geometry!.layoutWidth / 1120, 3)
  expect(geometry!.scaleY).toBeCloseTo(geometry!.scaleX, 3)
  expect(geometry!.skewX).toBe(0)
  expect(geometry!.skewY).toBe(0)
  expect(geometry!.paintedWidth).toBeCloseTo(geometry!.width, 0)
  expect(geometry!.paintedHeight).toBeCloseTo(geometry!.height, 0)
  expect(geometry!.left).toBeCloseTo(0, 0)
  expect(geometry!.top).toBeCloseTo(0, 0)
  await expect.poll(async () => Number(await motion.getAttribute("data-beat"))).toBeGreaterThanOrEqual(6)
})


test("landing gallery reveals offscreen tabs with mouse drag and wheel", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto("/")
  const tabs = page.getByRole("tablist", { name: "Features" })
  const scroller = tabs.locator("..")
  await scroller.scrollIntoViewIfNeeded()
  const box = (await scroller.boundingBox())!
  const tabsBox = (await tabs.boundingBox())!
  const scrollerWidth = await scroller.evaluate(element => element.scrollWidth)
  expect(tabsBox.width).toBeGreaterThanOrEqual(scrollerWidth - 1)
  await page.mouse.move(box.x + box.width - 20, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + 20, box.y + box.height / 2, { steps: 10 })
  await page.mouse.up()
  expect(await scroller.evaluate(element => element.scrollLeft)).toBeGreaterThan(100)
  await expect(tabs.getByRole("tab", { selected: true })).toHaveText("Collaboration")
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.wheel(0, 1200)
  await expect.poll(() => scroller.evaluate(element => element.scrollLeft + element.clientWidth >= element.scrollWidth - 1)).toBe(true)
  await tabs.getByRole("tab", { name: "Slack & Telegram", exact: true }).click()
  await expect(tabs.getByRole("tab", { selected: true })).toHaveText("Slack & Telegram")
  await page.mouse.wheel(0, -1200)
  await expect.poll(() => scroller.evaluate(element => element.scrollLeft)).toBe(0)
  await tabs.getByRole("tab", { name: "Collaboration", exact: true }).click()
  await expect(tabs.getByRole("tab", { selected: true })).toHaveText("Collaboration")
  await page.locator("#product").evaluate(element => element.scrollIntoView({ block: "start" }))
  const stage = page.locator("#product").getByRole("tabpanel").locator(":scope > div").last()
  for (const element of [scroller, page.locator("#product").getByRole("tabpanel").getByRole("heading"), page.locator("#product").getByRole("tabpanel").locator(`[data-testid^="${tid.landingSectionCta("")}"]`), stage]) {
    const rect = await element.boundingBox()
    expect(rect!.y).toBeGreaterThanOrEqual(0)
    expect(rect!.y + rect!.height).toBeLessThanOrEqual(844)
  }
})


test("landing gallery slides between features and settles the latest selection", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await page.goto("/")
  const tabs = page.getByRole("tablist", { name: "Features" })
  await tabs.scrollIntoViewIfNeeded()
  const slide = page.getByTestId(tid.landingFeatureTransition)
  const observation = await slide.evaluateHandle(element => {
    const original = Element.prototype.animate
    const incoming: Animation[] = []
    const observer = function (this: Element, ...args: Parameters<Element["animate"]>) {
      const animation = original.apply(this, args)
      if (this === element.firstElementChild) {
        animation.pause()
        incoming.push(animation)
      }
      return animation
    }
    Element.prototype.animate = observer
    const release = () => {
      for (const animation of incoming) {
        if (animation.playState !== "idle" && animation.playState !== "finished") animation.play()
      }
    }
    return {
      async startGeometry() {
        const animation = incoming.at(-1)
        if (!animation) throw new Error("No incoming slide animation was observed")
        await animation.ready
        if (animation.playState !== "paused") throw new Error("Incoming slide is not paused")
        const content = element.firstElementChild
        if (!(content instanceof HTMLElement) || (animation.effect as KeyframeEffect).target !== content) {
          throw new Error("Incoming slide does not own the current content")
        }
        animation.currentTime = 0
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
        const frame = element.getBoundingClientRect()
        const current = content.getBoundingClientRect()
        const border = parseFloat(getComputedStyle(element).borderLeftWidth) || 0
        return { width: current.width, height: current.height, displacement: current.left - frame.left - border - content.offsetLeft }
      },
      release,
      restore() {
        if (Element.prototype.animate === observer) Element.prototype.animate = original
        release()
      },
    }
  })
  try {
    await tabs.getByRole("tab", { name: "Remote control", exact: true }).click()
    const forward = await observation.evaluate(observer => observer.startGeometry())
    expect(forward.width).toBeGreaterThan(0)
    expect(forward.height).toBeGreaterThan(0)
    expect(forward.displacement).toBeCloseTo(forward.width, 0)
    await observation.evaluate(observer => observer.release())
    await expect.poll(() => slide.evaluate(element => ({ count: element.children.length, inert: (element.firstElementChild as HTMLElement).inert })))
      .toEqual({ count: 1, inert: false })
    await tabs.getByRole("tab", { name: "Collaboration", exact: true }).click()
    const backward = await observation.evaluate(observer => observer.startGeometry())
    expect(backward.width).toBeGreaterThan(0)
    expect(backward.height).toBeGreaterThan(0)
    expect(backward.displacement).toBeCloseTo(-backward.width, 0)
    await tabs.getByRole("tab", { name: "Agent identity", exact: true }).click()
    await tabs.getByRole("tab", { name: "Memory", exact: true }).click()
    await observation.evaluate(observer => observer.release())
    await expect.poll(() => slide.evaluate(element => ({ count: element.children.length, inert: (element.firstElementChild as HTMLElement).inert })))
      .toEqual({ count: 1, inert: false })
    await expect(page.locator("#product").getByRole("tabpanel")).toHaveCount(1)
    await expect(tabs.getByRole("tab", { selected: true })).toHaveText("Memory")
    expect(await slide.evaluate(element => ({ count: element.children.length, inert: (element.firstElementChild as HTMLElement).inert }))).toEqual({ count: 1, inert: false })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  } finally {
    try { await observation.evaluate(observer => observer.restore()) }
    finally { await observation.dispose() }
  }
})


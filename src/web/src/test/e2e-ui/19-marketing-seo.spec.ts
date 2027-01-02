import { readFileSync } from "fs"
import { resolve } from "path"
import { expect, test } from "./_fixtures/community-fixture"
import { MIN_TOUCH_TARGET_BOUND, expectMinTouchTarget } from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"

const ACTIVE_E2E_LOCALES: readonly string[] = (
  JSON.parse(
    readFileSync(resolve(__dirname, "../../../project.inlang/settings.json"), "utf8"),
  ) as { locales: string[] }
).locales

test("homepage SSR keeps product demos out of the heading tree", async ({ page, request }) => {
  const response = await request.get("/")

  expect(response.ok()).toBe(true)
  const counts = await page.evaluate((html) => {
    const document = new DOMParser().parseFromString(html, "text/html")
    return {
      h1: document.querySelectorAll("h1").length,
      demoHeadings: document.querySelectorAll('[role="img"] :is(h1, h2, h3, h4, h5, h6)').length,
    }
  }, await response.text())

  expect(counts).toEqual({ h1: 1, demoHeadings: 0 })
})

test("homepage satisfies crawlable robots, indexability, image alt, and link text SEO guards", async ({ page, request }) => {
  const robotsResponse = await request.get("/robots.txt")
  expect(robotsResponse.status()).toBe(200)
  expect(robotsResponse.headers()["content-type"]).toContain("text/plain")
  const robotsBody = await robotsResponse.text()
  const robotsLines = robotsBody.split(/\r?\n/).map((line) => line.trim())
  expect(robotsLines).toContain("User-agent: *")
  expect(robotsLines).toContain("Allow: /")
  expect(robotsLines).not.toContain("Disallow: /")
  expect(robotsBody).toMatch(/^Sitemap:\s+https:\/\/alook\.ai\/sitemap\.xml$/m)

  const homeResponse = await request.get("/")
  expect(homeResponse.status()).toBe(200)
  expect(homeResponse.headers()["x-robots-tag"] ?? "").not.toMatch(/\bnoindex\b/i)

  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto("/")

  const seo = await page.evaluate(() => {
    const htmlLang = document.documentElement.getAttribute("lang")?.trim() ?? ""
    const title = document.title.trim()
    const description = document.querySelector('meta[name="description"]')?.getAttribute("content")?.trim() ?? ""
    const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute("href")?.trim() ?? ""
    const robotsMeta = Array.from(document.querySelectorAll('meta[name="robots"], meta[name="googlebot"]'))
      .map((meta) => meta.getAttribute("content") ?? "")

    const missingAltImages = Array.from(document.querySelectorAll("img"))
      .filter((img) => {
        if (img.hasAttribute("alt")) return false
        const decorative = img.getAttribute("aria-hidden") === "true"
          || img.getAttribute("role") === "presentation"
          || img.getAttribute("role") === "none"
        const labelled = Boolean(
          img.getAttribute("aria-label")?.trim()
          || img.getAttribute("aria-labelledby")?.trim(),
        )
        return !decorative && !labelled
      })
      .map((img) => img.getAttribute("src") ?? img.outerHTML.slice(0, 80))

    const anchors = Array.from(document.querySelectorAll("a"))
    const uncrawlableLinks = anchors
      .filter((anchor) => {
        const rawHref = anchor.getAttribute("href")?.trim() ?? ""
        if (!rawHref || rawHref === "#") return true
        return /^(?:javascript|vbscript):/i.test(rawHref)
      })
      .map((anchor) => ({
        href: anchor.getAttribute("href"),
        text: anchor.textContent?.trim() ?? "",
      }))

    const emptyTextLinks = anchors
      .filter((anchor) => {
        if (anchor.getAttribute("aria-hidden") === "true" || anchor.closest('[aria-hidden="true"]')) return false
        const ariaLabel = anchor.getAttribute("aria-label")?.trim() ?? ""
        const labelledBy = anchor.getAttribute("aria-labelledby")
          ?.split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
          .join(" ")
          .trim() ?? ""
        const text = anchor.textContent?.replace(/\s+/g, " ").trim() ?? ""
        const imgAlt = Array.from(anchor.querySelectorAll("img[alt]"))
          .map((img) => img.getAttribute("alt")?.trim() ?? "")
          .join(" ")
          .trim()
        const accessibleName = ariaLabel || labelledBy || text || imgAlt
        return accessibleName.length === 0
      })
      .map((anchor) => ({
        href: anchor.getAttribute("href"),
        html: anchor.outerHTML.slice(0, 120),
      }))

    return {
      htmlLang,
      title,
      description,
      canonical,
      robotsMeta,
      anchorCount: anchors.length,
      missingAltImages,
      uncrawlableLinks,
      emptyTextLinks,
    }
  })

  expect(seo.htmlLang).not.toBe("")
  expect(seo.title).not.toBe("")
  expect(seo.description).not.toBe("")
  expect(seo.canonical).toMatch(/^https:\/\/alook\.ai\/?$/)
  expect(seo.robotsMeta.every((value) => !/\bnoindex\b/i.test(value))).toBe(true)
  expect(seo.missingAltImages).toEqual([])
  expect(seo.anchorCount).toBeGreaterThan(0)
  expect(seo.uncrawlableLinks).toEqual([])
  expect(seo.emptyTextLinks).toEqual([])
})

test("homepage header, body, and footer share responsive content edges", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto("/")

  for (const viewport of [
    { width: 1440, height: 900, stacked: false },
    { width: 1100, height: 900, stacked: false },
    { width: 1099, height: 900, stacked: false },
    { width: 640, height: 900, stacked: false },
    { width: 390, height: 844, stacked: true },
    { width: 320, height: 844, stacked: true },
  ]) {
    await page.setViewportSize(viewport)
    await page.evaluate(() => new Promise<void>((resolveValue) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolveValue()))
    }))

    const rect = async (testId: string) => page.getByTestId(testId).evaluate((element) => {
      const box = element.getBoundingClientRect()
      return {
        left: box.left,
        right: box.right,
        top: box.top,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
      }
    })
    const social = page.getByTestId(tid.landingFooterSocial)
    const socialAnchors = social.locator("a")
    await expect(socialAnchors).toHaveCount(3)
    const expectedSocial = [
      { name: "GitHub", href: "https://github.com/alookai/alook" },
      { name: "Discord", href: "https://discord.com/invite/24PHyEHU3M" },
      { name: "Follow us on X", href: "https://x.com/alook_ai" },
    ]
    const actualSocial = []
    for (const expected of expectedSocial) {
      const link = social.getByRole("link", { name: expected.name, exact: true })
      await expect(link).toHaveCount(1)
      actualSocial.push({ name: expected.name, href: await link.getAttribute("href") })
    }
    expect(actualSocial).toEqual(expectedSocial)
    const socialTargets = await socialAnchors
      .evaluateAll((elements) => elements.map((element) => {
        const box = element.getBoundingClientRect()
        return { width: box.width, height: box.height }
      }))
    const geometry = {
      header: await rect(tid.landingHeaderContainer),
      main: await rect(tid.landingMainContainer),
      footer: await rect(tid.landingFooterContainer),
      brand: await rect(tid.landingFooterBrand),
      slogan: await rect(tid.landingFooterSlogan),
      navigation: await rect(tid.landingFooterNavigation),
      social: await rect(tid.landingFooterSocial),
      socialTargets,
      documentWidth: await page.evaluate(() => document.documentElement.scrollWidth),
      sloganContent: await page.getByTestId(tid.landingFooterSlogan).evaluate((element) => ({
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
      })),
      sloganWhiteSpace: await page
        .getByTestId(tid.landingFooterSlogan)
        .evaluate((element) => getComputedStyle(element).whiteSpace),
    }

    for (const surface of [geometry.main, geometry.footer]) {
      expect(Math.abs(surface.left - geometry.header.left)).toBeLessThanOrEqual(1)
      expect(Math.abs(surface.right - geometry.header.right)).toBeLessThanOrEqual(1)
    }
    expect(geometry.documentWidth).toBeLessThanOrEqual(viewport.width)
    expect(geometry.socialTargets).toHaveLength(3)
    expect(geometry.socialTargets.every((target) => target.width >= MIN_TOUCH_TARGET_BOUND && target.height >= MIN_TOUCH_TARGET_BOUND)).toBe(true)

    expect(geometry.brand.left).toBeGreaterThanOrEqual(geometry.footer.left - 1)
    expect(geometry.navigation.right).toBeLessThanOrEqual(geometry.footer.right + 1)

    if (viewport.stacked) {
      expect(geometry.brand.bottom).toBeLessThanOrEqual(geometry.slogan.top)
      expect(geometry.slogan.bottom).toBeLessThanOrEqual(geometry.social.top)
      expect(geometry.social.bottom).toBeLessThanOrEqual(geometry.navigation.top)
      expect(geometry.sloganWhiteSpace).toBe("normal")
      expect(geometry.sloganContent.scrollWidth).toBeLessThanOrEqual(geometry.sloganContent.clientWidth)
      expect(geometry.sloganContent.scrollHeight).toBeLessThanOrEqual(geometry.sloganContent.clientHeight)
    } else if (viewport.width >= 1100) {
      expect(Math.max(geometry.brand.right, geometry.slogan.right, geometry.social.right))
        .toBeLessThanOrEqual(geometry.navigation.left + 1)
      expect(geometry.brand.bottom).toBeLessThanOrEqual(geometry.slogan.top)
      expect(geometry.slogan.bottom).toBeLessThanOrEqual(geometry.social.top)
    } else {
      expect(Math.max(geometry.brand.bottom, geometry.slogan.bottom, geometry.social.bottom))
        .toBeLessThanOrEqual(geometry.navigation.top + 1)
    }
  }
})

test("homepage keeps Tutorials in the footer and collapses mobile header links", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("/")
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))

  const header = page.getByRole("navigation", { includeHidden: true }).filter({ has: page.getByTestId(tid.landingHeaderContainer) })
  await expect.poll(() => header.evaluate((element) => getComputedStyle(element).visibility)).toBe("visible")

  const siteAnchors = 'a:not([href="/"]):not([href="/sign-in"]):not([href="/c/me"]):not([href="https://github.com/alookai/alook"]):not([href="https://discord.com/invite/24PHyEHU3M"]):not([href="https://x.com/alook_ai"])'
  const inlineLinks = header.locator(`${siteAnchors}:not(details a)`)
  await expect(header.getByRole("link", { name: "Tutorials", exact: true, includeHidden: true })).toHaveCount(0)
  await expect(inlineLinks).toHaveCount(5)
  for (const link of await inlineLinks.all()) await expect(link).toBeHidden()

  const mobileMenu = header.locator("details")
  await mobileMenu.locator("summary").click()
  const mobileLinks = mobileMenu.locator(siteAnchors)
  await expect(mobileLinks).toHaveCount(5)
  const expectedLinks = [
    { href: "/usecases", label: "Use Cases" },
    { href: "/download", label: "Download" },
    { href: "/pricing", label: "Pricing" },
    { href: "/blog", label: "Blog" },
    { href: "/contact", label: "Contact" },
  ]
  const expectedFooterLinks = [
    { href: "/download", label: "Download" },
    { href: "/pricing", label: "Pricing" },
    { href: "/agents", label: "Agents" },
    { href: "/security", label: "Security" },
    { href: "/changelog", label: "Changelog" },
    { href: "/multiplayer-ai", label: "Multiplayer AI" },
    { href: "/chatgpt-group-chat", label: "ChatGPT Group Chat" },
    { href: "/ai-team-chat", label: "AI Team Chat" },
    { href: "/slack-alternative", label: "Slack Alternative" },
    { href: "/claude-group-chat", label: "Claude Group Chat" },
    { href: "/solutions", label: "All Solutions" },
    { href: "/usecases", label: "Use Cases" },
    { href: "/tutorials", label: "Tutorials" },
    { href: "/blog", label: "Blog" },
    { href: "/compare", label: "Compare" },
    { href: "/tools", label: "Free Tools" },
    { href: "/contact", label: "Contact" },
    { href: "/privacy", label: "Privacy Policy" },
    { href: "/terms", label: "Terms of Service" },
    { href: "/dpa", label: "Data Processing Addendum" },
    { href: "https://status.alook.ai", label: "System Status" },
  ]
  const linkContract = (elements: Element[]) => elements.map((element) => ({
    href: element.getAttribute("href"),
    label: element.textContent?.trim(),
  }))
  expect(await mobileLinks.evaluateAll(linkContract)).toEqual(expectedLinks)
  const footerLinks = page.getByTestId(tid.landingFooterNavigation).locator("a")
  expect(await footerLinks.evaluateAll(linkContract)).toEqual(expectedFooterLinks)
  const statusLink = page.getByTestId(tid.landingFooterNavigation).getByRole("link", { name: "System Status" })
  await expect(statusLink).toHaveAttribute("target", "_blank")
  await expect(statusLink).toHaveAttribute("rel", "noopener noreferrer")

  const styleContract = (element: Element) => {
    const style = getComputedStyle(element)
    return {
      color: style.color,
      fontFamily: style.fontFamily,
      fontSize: style.fontSize,
      letterSpacing: style.letterSpacing,
      paddingInlineEnd: style.paddingInlineEnd,
      paddingInlineStart: style.paddingInlineStart,
      textTransform: style.textTransform,
      transitionDuration: style.transitionDuration,
      transitionProperty: style.transitionProperty,
    }
  }
  // Header and footer links share one family, spacing, case and motion. The
  // footer is the quieter tier: muted ink and its own type size.
  const sharedContract = async (link: typeof footerLinks) => {
    const { color: _color, fontSize: _fontSize, ...shared } = await link.evaluate(styleContract)
    return shared
  }
  // Resolves a landing token where the link lives and compares it with the link's ink.
  const inkMatchesToken = (link: typeof footerLinks, token: string) => link.evaluate((element, name) => {
    const probe = document.createElement("span")
    probe.style.color = `var(${name})`
    element.parentElement!.appendChild(probe)
    try {
      return { actual: getComputedStyle(element).color, expected: getComputedStyle(probe).color }
    } finally {
      probe.remove()
    }
  }, token)
  const expectLinkTiers = async (headerLink: typeof footerLinks) => {
    expect(await sharedContract(headerLink)).toEqual(await sharedContract(footerLinks.first()))
    const header = await inkMatchesToken(headerLink, "--landing-text")
    expect(header.actual).toBe(header.expected)
    const footer = await inkMatchesToken(footerLinks.first(), "--landing-text-muted")
    expect(footer.actual).toBe(footer.expected)
    expect(footer.actual).not.toBe(header.actual)
  }
  await expectLinkTiers(mobileLinks.first())
  await mobileMenu.locator("summary").click()
  await expect(mobileMenu).toHaveJSProperty("open", false)

  await page.setViewportSize({ width: 768, height: 900 })
  for (const link of await inlineLinks.all()) await expect(link).toBeHidden()
  await expect(mobileMenu).toBeVisible()

  await page.setViewportSize({ width: 1024, height: 900 })
  for (const link of await inlineLinks.all()) await expect(link).toBeVisible()
  await expectLinkTiers(inlineLinks.first())
})

test("desktop landing keeps the embedded phone Back control on true mobile geometry", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto("/")

  await page.getByRole("tab", { name: "Remote control" }).click()
  await page.locator("#product").getByRole("tabpanel").locator(":scope > div").last().scrollIntoViewIfNeeded()
  await page.locator('[data-slot="phone-mockup-card"]').scrollIntoViewIfNeeded()
  const stage = page.getByTestId(tid.landingMobileMotionStage)
  await stage.scrollIntoViewIfNeeded()
  const back = stage.locator('button[aria-label="Back"]')
  await expect(back).toBeVisible()
  await expect.poll(() => stage.evaluate((stageElement) => {
    const canvas = stageElement.firstElementChild
    if (!(canvas instanceof HTMLElement)) return false
    return Math.abs(canvas.getBoundingClientRect().width - stageElement.getBoundingClientRect().width) < 0.5
  })).toBe(true)

  const metrics = await stage.evaluate((stageElement) => {
    const backElement = stageElement.querySelector<HTMLElement>('button[aria-label="Back"]')
    const identityElement = stageElement.querySelector<HTMLElement>('[data-slot="message-header-identity"]')
    const canvas = stageElement.firstElementChild as HTMLElement | null
    if (!backElement || !identityElement || !canvas) return null
    const backRect = backElement.getBoundingClientRect()
    const identityRect = identityElement.getBoundingClientRect()
    const scale = canvas.getBoundingClientRect().width / canvas.offsetWidth
    return {
      backDisplay: getComputedStyle(backElement).display,
      backOffset: [backElement.offsetWidth, backElement.offsetHeight],
      backRect: [backRect.width / scale, backRect.height / scale],
      identityGap: (identityRect.left - backRect.right) / scale,
    }
  })

  expect(metrics).not.toBeNull()
  expect(metrics?.backDisplay).not.toBe("none")
  expect(metrics?.backOffset).toEqual([44, 44])
  expect(metrics?.backRect[0]).toBeCloseTo(44, 1)
  expect(metrics?.backRect[1]).toBeCloseTo(44, 1)
  expect(metrics?.identityGap).toBeCloseTo(4, 1)
})

for (const width of [1440, 390]) {
  test(`contact preserves its layout after client navigation at ${width}px`, async ({ page, context, baseURL }, testInfo) => {
    await context.addCookies([{ name: "alook_analytics_consent", value: "v1.denied", url: baseURL! }])
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
    await page.emulateMedia({ reducedMotion: "reduce" })
    await page.goto("/contact")
    await page.evaluate(() => document.fonts.ready)

    const gusX = page.getByRole("link", { name: "X @im_gusye", exact: true })
    await expect(gusX).toBeVisible()
    await expect(gusX).toHaveAttribute("href", "https://x.com/im_gusye")
    await gusX.focus()
    await expect(gusX).toBeFocused()
    expectMinTouchTarget((await gusX.boundingBox())!.height)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await page.screenshot({ path: testInfo.outputPath("contact-gus-x.png"), fullPage: true })

    const contactLayout = () => page.locator("main").evaluate((main) => {
      const sheet = main.querySelector("section")!
      const style = (element: Element, properties: string[]) => {
        const computed = getComputedStyle(element)
        return Object.fromEntries(properties.map((property) => [property, computed.getPropertyValue(property)]))
      }
      return {
        background: getComputedStyle(main.parentElement!).backgroundColor,
        sheet: style(sheet, ["padding", "min-height", "max-width"]),
        paper: getComputedStyle(sheet, "::before").backgroundColor,
        headings: Array.from(main.querySelectorAll("h1, h2")).map((heading) =>
          style(heading, ["font-size", "line-height", "margin-top"])),
        links: Array.from(main.querySelectorAll("a")).map((link) => {
          const box = link.getBoundingClientRect()
          return [box.x, box.y + window.scrollY, box.width, box.height].map((value) => Math.round(value))
        }),
      }
    })
    const direct = await contactLayout()

    // Subpages share the home bar (QA #14); its logo is the way home.
    await page.getByRole("navigation", { name: "Site navigation" }).getByRole("link", { name: "Alook home", exact: true }).click()
    await expect(page).toHaveURL(/\/$/)
    await page.getByRole("heading", { level: 1 }).locator("xpath=ancestor::section").evaluate((hero) => window.scrollTo(0, hero.getBoundingClientRect().bottom + window.scrollY + 1))
    const nav = page.getByRole("navigation", { includeHidden: true }).filter({ has: page.getByTestId(tid.landingHeaderContainer) })
    await expect(nav).toBeVisible()
    if (width < 1024) await nav.locator("summary").click()
    await nav.getByRole("link", { name: "Contact", exact: true }).filter({ visible: true }).click()
    await expect(page).toHaveURL(/\/contact$/)
    await expect.poll(contactLayout).toEqual(direct)

    // Subpages share the home bar (QA #14); its logo is the way home.
    await page.getByRole("navigation", { name: "Site navigation" }).getByRole("link", { name: "Alook home", exact: true }).click()
    await expect(page).toHaveURL(/\/$/)
    await page.getByTestId(tid.landingFooterNavigation).getByRole("link", { name: "Contact", exact: true }).click()
    await expect(page).toHaveURL(/\/contact$/)
    await expect.poll(contactLayout).toEqual(direct)
    await page.goto("/pricing")
    const contact = page.getByRole("link", { name: "Contact us", exact: true })
    await expect(page.getByRole("heading", { name: "Free", exact: true }).locator("..").getByRole("button")).toBeEnabled()
    await expect(contact).toBeInViewport()
    await expect(async () => {
      const box = await contact.boundingBox()
      const plans = await page.getByRole("region", { name: "Alook plans" }).boundingBox()
      expect(box).not.toBeNull()
      expect(plans).not.toBeNull()
      expectMinTouchTarget(box!.height)
      expect(box!.y + box!.height).toBeLessThan(plans!.y)
    }).toPass({ timeout: 10_000 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await page.screenshot({ path: testInfo.outputPath("pricing-contact.png") })
    await contact.focus()
    await page.keyboard.press("Enter")
    await expect(page).toHaveURL(/\/contact$/)
    await expect(page.getByRole("heading", { name: "Let's talk", exact: true })).toBeVisible()
    await expect.poll(contactLayout).toEqual(direct)

    await page.route("**/api/pricing", (route) => route.fulfill({
      status: 503, contentType: "application/json", body: JSON.stringify({ error: "Unavailable" }),
    }))
    let releaseSession!: () => void
    const sessionHeld = new Promise<void>(resolve => { releaseSession = resolve })
    let sessionCaptured = false, sessionWasNull = false
    let sessionStatus = 0
    await page.route("**/api/auth/get-session", async route => {
      const response = await route.fetch()
      sessionStatus = response.status()
      sessionWasNull = await response.json() === null
      sessionCaptured = true
      await sessionHeld
      await route.fulfill({ response })
    })
    try {
      await page.goto("/pricing")
      await expect(page.getByRole("main").getByRole("alert")).toContainText("Couldn't load plans")
      const freeButton = page.getByRole("heading", { name: "Free", exact: true }).locator("..").getByRole("button")
      await expect(freeButton).toBeDisabled()
      await expect(freeButton).toHaveText("Start free")
      await expect(freeButton).toHaveAttribute("aria-busy", "true")
      await expect(contact).toBeInViewport()
      await expect.poll(() => sessionCaptured).toBe(true)
      expect(sessionStatus).toBe(200)
      expect(sessionWasNull).toBe(true)
      const originalContact = await contact.elementHandle()
      if (!originalContact) throw new Error("Missing public Contact link")
      await contact.focus()
      expect(await originalContact.evaluate(node => node === document.activeElement)).toBe(true)
      releaseSession()
      await expect(freeButton).not.toHaveAttribute("aria-busy")
      await expect(freeButton).toHaveText("Start free")
      await expect(freeButton).toBeDisabled()
      expect(await originalContact.evaluate(node => node.isConnected)).toBe(true)
      expect(await contact.evaluate((node, original) => node === original, originalContact)).toBe(true)
      expect(await originalContact.evaluate(node => node === document.activeElement)).toBe(true)
      await page.keyboard.press("Enter")
      await expect(page).toHaveURL(/\/contact$/)
      await expect(page.getByRole("heading", { name: "Let's talk", exact: true })).toBeVisible()
      await expect.poll(contactLayout).toEqual(direct)
    } finally {
      releaseSession()
      await page.unrouteAll({ behavior: "wait" })
    }

    const siteNav = page.getByRole("navigation", { name: "Site navigation" })
    if (width < 1024) await siteNav.locator("summary").click()
    await siteNav.getByRole("link", { name: "Download", exact: true }).filter({ visible: true }).click()
    await expect(page).toHaveURL(/\/download$/)
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Download Alook")
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", "https://alook.ai/download")
    const destinations = [
      { name: "App Store", url: "https://apps.apple.com/app/alook-ai/id6808140039" },
      { name: "Google Play", url: "https://play.google.com/store/apps/details?id=ai.alook.android" },
    ]
    const stores = page.getByRole("group", { name: "Store availability" })
    await expect(stores.getByRole("link")).toHaveCount(2)
    for (const destination of destinations) {
      const link = stores.getByRole("link", { name: destination.name, exact: true })
      await expect(link).toBeVisible()
      await expect(link).toHaveAttribute("href", destination.url)
    }
    const beta = page.locator("#mobile").getByRole("link", { name: "iPhone & iPad Public beta", exact: true })
    await expect(beta).toHaveAttribute("href", "https://testflight.apple.com/join/4fHgVBVF")
    const betaBox = await beta.boundingBox()
    const apkBox = await page.getByRole("heading", { name: "Android APK", exact: true }).boundingBox()
    expect(betaBox!.y + betaBox!.height).toBeLessThanOrEqual(apkBox!.y)

    await stores.getByRole("link", { name: "App Store", exact: true }).focus()
    await page.keyboard.press("Tab")
    const googlePlay = stores.getByRole("link", { name: "Google Play", exact: true })
    await expect(googlePlay).toBeFocused()
    expect(await googlePlay.evaluate(element => element.matches(":focus-visible"))).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await page.screenshot({ path: testInfo.outputPath("download-shared-header.png"), fullPage: true })
    for (const destination of destinations) {
      await page.route(destination.url, route => route.fulfill({ status: 200, contentType: "text/html", body: "<title>Store navigation target</title>" }))
      try {
        const link = page.getByRole("link", { name: destination.name, exact: true })
        await link.focus()
        await expect(link).toBeFocused()
        await page.keyboard.press("Enter")
        await expect(page).toHaveURL(destination.url)
        await expect(page).toHaveTitle("Store navigation target")
        await page.goBack()
        await expect(page).toHaveURL(/\/download$/)
        await expect(page.getByRole("heading", { level: 1 })).toContainText("Download Alook")
      } finally {
        await page.unroute(destination.url)
      }
    }
    const downloadNav = page.getByRole("navigation", { name: "Site navigation" })
    if (width < 1024) await downloadNav.locator("summary").click()
    await downloadNav.getByRole("link", { name: "Contact", exact: true }).filter({ visible: true }).focus()
    await page.keyboard.press("Enter")
    await expect(page).toHaveURL(/\/contact$/)
    await expect.poll(contactLayout).toEqual(direct)
  })
}


test("homepage initial scrollY=0 load stays within deterministic network and transfer budgets", async ({ page }) => {
  // Deterministic first-screen payload guard (no wall-clock ms assertions so CI never flakes):
  // blocks eager /demo iframe, offscreen Twitter avatars, below-fold posters/values, and bundle bloat.
  const MAX_SAME_ORIGIN_REQUESTS = 50
  const MAX_SAME_ORIGIN_TRANSFER_BYTES = 950 * 1024 // Measured Wave 1 scrollY=0 baseline: 904.6 KiB (pre-fix: >2,500 KiB)

  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Network.enable")

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport)
    await cdp.send("Network.clearBrowserCache")

    const requests = new Map<string, { url: string; bytes: number }>()
    const onRequest = (event: { requestId: string; request: { url: string } }) => {
      requests.set(event.requestId, { url: event.request.url, bytes: 0 })
    }
    const onFinished = (event: { requestId: string; encodedDataLength: number }) => {
      const entry = requests.get(event.requestId)
      if (entry) entry.bytes = event.encodedDataLength
    }
    cdp.on("Network.requestWillBeSent", onRequest)
    cdp.on("Network.loadingFinished", onFinished)

    try {
      await page.goto("/", { waitUntil: "load" })
      await page.waitForTimeout(800)

      const origin = new URL(page.url()).origin
      const all = [...requests.values()].filter((entry) => !entry.url.startsWith("data:"))
      const sameOrigin = all.filter((entry) => entry.url.startsWith(origin))
      const totalTransferBytes = sameOrigin.reduce((sum, entry) => sum + entry.bytes, 0)

      const demoRequests = all.filter((entry) => /\/demo(?:[/?#]|$)/.test(entry.url))
      const twitterAvatarRequests = all.filter((entry) => {
        try {
          const host = new URL(entry.url).hostname
          return host === "pbs.twimg.com" || host.endsWith(".pbs.twimg.com")
        } catch {
          return false
        }
      })
      const belowFoldAssetRequests = all.filter((entry) =>
        entry.url.includes("/landing/values/") || entry.url.includes("/landing/posters/"),
      )
      const useCaseImageRequests = all.filter((entry) => entry.url.includes("/usecases/"))
      const brandCjkFontRequests = all.filter((entry) => entry.url.includes("/fonts/zhi-mang-xing/"))
      const googleAdsRequests = all.filter((entry) => entry.url.includes("AW-"))
      const selfRscPrefetchRequests = sameOrigin.filter((entry) => {
        const parsed = new URL(entry.url)
        return parsed.pathname === "/" && parsed.searchParams.has("_rsc")
      })
      const forbiddenHeadPreloads = await page.evaluate(() =>
        Array.from(document.head.querySelectorAll('link[rel="preload"]'))
          .map((link) => link.getAttribute("href") ?? "")
          .filter((href) => {
            if (href.includes("/alook.svg") || href.includes("/typewriter-workspace.webp")) return true
            try {
              const host = new URL(href, window.location.origin).hostname
              return host === "googletagmanager.com" || host.endsWith(".googletagmanager.com")
            } catch {
              return false
            }
          }),
      )

      expect(demoRequests, `Unexpected eager /demo request at scrollY=0 (${viewport.width}px)`).toEqual([])
      expect(twitterAvatarRequests, `Unexpected eager Twitter avatar fetch at scrollY=0 (${viewport.width}px)`).toEqual([])
      expect(belowFoldAssetRequests, `Unexpected below-fold poster/value fetch at scrollY=0 (${viewport.width}px)`).toEqual([])
      expect(
        useCaseImageRequests,
        `Unexpected eager /usecases/ image fetched at scrollY=0 (${viewport.width}px)`,
      ).toEqual([])
      expect(
        brandCjkFontRequests,
        `Unexpected eager zhi-mang-xing font fetched at scrollY=0 (${viewport.width}px)`,
      ).toEqual([])
      expect(
        googleAdsRequests,
        `Unexpected Google Ads request fired at scrollY=0 (${viewport.width}px)`,
      ).toEqual([])
      expect(
        selfRscPrefetchRequests,
        `Unexpected /?_rsc self-prefetch at scrollY=0 (${viewport.width}px)`,
      ).toEqual([])
      expect(
        forbiddenHeadPreloads,
        `Unexpected footer/analytics/unconditional-LCP <link rel="preload"> in <head> (${viewport.width}px)`,
      ).toEqual([])
      expect(sameOrigin.length, `Same-origin request count at scrollY=0 (${viewport.width}px)`).toBeLessThanOrEqual(MAX_SAME_ORIGIN_REQUESTS)
      expect(
        totalTransferBytes,
        `Same-origin transfer ${(totalTransferBytes / 1024).toFixed(1)} KiB exceeded budget at scrollY=0 (${viewport.width}px)`,
      ).toBeLessThanOrEqual(MAX_SAME_ORIGIN_TRANSFER_BYTES)
    } finally {
      cdp.off("Network.requestWillBeSent", onRequest)
      cdp.off("Network.loadingFinished", onFinished)
    }
  }
})

test("homepage hero trust strip and interactive demo typing indicator keep clean non-overlapping geometry", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(viewport)
    await page.goto("/")

    const trustList = page.getByRole("list", { name: "Key highlights" })
    await expect(trustList).toBeVisible()
    await expect(trustList.getByRole("listitem")).toHaveCount(4)
    const trustBox = await trustList.boundingBox()
    expect(trustBox).not.toBeNull()
    expect(trustBox!.y + trustBox!.height).toBeLessThanOrEqual(viewport.height)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width)

    const workspace = page.locator("#workspace")
    await workspace.scrollIntoViewIfNeeded()
    const demoFrame = page.frameLocator("#workspace iframe")
    const accessorySlot = demoFrame.locator('[data-slot="community-composer-accessory-slot"]')
    if (viewport.width < 640) {
      await demoFrame.getByRole("button", { name: /general/i }).first().click()
    }
    await expect(accessorySlot).toBeVisible({ timeout: 15_000 })
    await expect(accessorySlot).toContainText("Alli")

    const overlap = await demoFrame.locator('[data-slot="community-conversation-surface"]').evaluate((surface) => {
      const slot = surface.querySelector<HTMLElement>('[data-slot="community-composer-accessory-slot"]')
      const scrollViewport = surface.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
      if (!slot || !scrollViewport) return null
      const slotRect = slot.getBoundingClientRect()
      const viewportRect = scrollViewport.getBoundingClientRect()
      return {
        slotTop: slotRect.top,
        viewportBottom: viewportRect.bottom,
        slotPosition: getComputedStyle(slot).position,
      }
    })
    expect(overlap).not.toBeNull()
    expect(overlap!.slotPosition).toBe("static")
    expect(overlap!.viewportBottom).toBeLessThanOrEqual(overlap!.slotTop + 1)
  }
})

test("homepage enforces composited animations, offscreen pause, single-theme LCP image, and zoomable viewport", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.emulateMedia({ reducedMotion: "no-preference", colorScheme: "light" })

  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Network.enable")

  const collectImageRequests = async (
    colorScheme: "light" | "dark",
    runAfterLoad?: () => Promise<void>,
  ) => {
    await page.emulateMedia({ reducedMotion: "no-preference", colorScheme })
    await cdp.send("Network.clearBrowserCache")
    const urls: string[] = []
    const onRequest = (event: { request: { url: string } }) => {
      urls.push(event.request.url)
    }
    cdp.on("Network.requestWillBeSent", onRequest)
    try {
      await page.goto("/", { waitUntil: "load" })
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }))
      if (runAfterLoad) await runAfterLoad()
      const currentSrc = await page.locator(".tw-workspace-art img").first().evaluate((el) => {
        const img = el as HTMLImageElement
        return img.currentSrc || img.getAttribute("src") || ""
      })
      return { urls, currentSrc }
    } finally {
      cdp.off("Network.requestWillBeSent", onRequest)
    }
  }

  const lightRun = await collectImageRequests("light", async () => {
    const viewportMeta = await page.locator('meta[name="viewport"]').getAttribute("content") ?? ""
    expect(viewportMeta).not.toMatch(/user-scalable\s*=\s*no/i)
    expect(viewportMeta).not.toMatch(/maximum-scale\s*=\s*1(?:[^\d.]|$)/i)

    const gesturePrevented = await page.evaluate(() => {
      const event = new Event("gesturestart", { cancelable: true })
      document.dispatchEvent(event)
      return event.defaultPrevented
    })
    expect(gesturePrevented).toBe(false)

    await expect.poll(() => page.evaluate(() =>
      document.getAnimations().filter((anim) => anim instanceof CSSAnimation && anim.playState === "running").length,
    )).toBeGreaterThan(0)

    const nonComposited = await page.evaluate(() => {
      const allowed = new Set(["transform", "opacity", "translate", "scale", "rotate", "clipPath"])
      const ignored = new Set(["offset", "easing", "composite", "computedOffset"])
      const issues: Array<{ name: string; properties: string[] }> = []
      for (const anim of document.getAnimations()) {
        if (anim.playState !== "running") continue
        if (!(anim instanceof CSSAnimation)) continue
        if (!(anim.effect instanceof KeyframeEffect)) continue
        const props = new Set<string>()
        for (const frame of anim.effect.getKeyframes()) {
          for (const key of Object.keys(frame)) {
            if (!ignored.has(key) && !allowed.has(key)) props.add(key)
          }
        }
        if (props.size > 0) {
          issues.push({
            name: anim.animationName || "unknown",
            properties: [...props],
          })
        }
      }
      return issues
    })
    expect(nonComposited).toEqual([])

    await page.locator("#testimonials").scrollIntoViewIfNeeded()
    await expect.poll(() => page.evaluate(() => {
      const hero = document.querySelector(".hero-section")
      if (!hero) return { hasHero: false, pausedAttr: null, runningInHero: -1 }
      const runningInHero = document.getAnimations().filter((anim) => {
        if (anim.playState !== "running") return false
        if (!(anim instanceof CSSAnimation)) return false
        if (!(anim.effect instanceof KeyframeEffect)) return false
        const target = anim.effect.target
        return target instanceof Element && hero.contains(target)
      }).length
      return {
        hasHero: true,
        pausedAttr: hero.getAttribute("data-hero-motion-paused"),
        runningInHero,
      }
    })).toEqual({ hasHero: true, pausedAttr: "true", runningInHero: 0 })
  })

  expect(lightRun.currentSrc).toContain("/typewriter-workspace.webp")
  expect(lightRun.urls.filter((url) => url.includes("typewriter-workspace-dark.webp"))).toEqual([])

  await page.evaluate(() => localStorage.removeItem("theme"))
  const darkRun = await collectImageRequests("dark")
  expect(darkRun.currentSrc).toContain("/typewriter-workspace-dark.webp")
  expect(
    darkRun.urls.filter((url) => url.includes("/typewriter-workspace.webp")),
  ).toEqual([])

  const toggle = page.locator("main").getByRole("button", { name: "Switch to light theme" })
  await toggle.click()
  await expect.poll(() => page.locator(".tw-workspace-art img").first().evaluate((el) => {
    const img = el as HTMLImageElement
    return img.currentSrc || img.getAttribute("src") || ""
  })).toContain("/typewriter-workspace.webp")
})

test("homepage hero keeps non-overlapping typewriter, inline CTAs, no scroll cue, and mobile flurry hidden across short and desktop viewports", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  const viewports = [
    { width: 430, height: 740, mobile: true },
    { width: 430, height: 932, mobile: true },
    { width: 390, height: 844, mobile: true },
    { width: 390, height: 580, mobile: true },
    { width: 375, height: 550, mobile: true },
    { width: 1440, height: 900, mobile: false },
  ] as const

  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height })
    await page.goto("/")
    await page.waitForSelector(".hero-section")
    await page.evaluate(() => document.fonts.ready)
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))

    const g = await page.evaluate(() => {
      const hero = document.querySelector(".hero-section")!
      const box = (el: Element | null) => el?.getBoundingClientRect() ?? null
      const heroB = box(hero)!
      const sublineB = box(hero.querySelector(".hero-intro p"))!
      const paperB = box(hero.querySelector(".tw-paper, .tw-workspace-frame, .tw-paper-workspace"))!
      const machineB = box(hero.querySelector(".tw-machine"))!
      const ctaLinks = Array.from(hero.querySelectorAll(".hero-cta-row a"))
      const downloadB = box(ctaLinks[0] ?? null)!
      const webB = box(ctaLinks[1] ?? null)!
      const badgeB = box(hero.querySelector('.hero-cta-row [data-slot="gold-badge"]'))!
      const s2B = box(document.getElementById("workspace-heading")?.closest("section") ?? null)!
      const flurry = hero.querySelector('.hero-artwork > [aria-hidden="true"]')
      return {
        vw: window.innerWidth,
        vh: window.innerHeight,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        heroHeight: heroB.height,
        sublineBottom: sublineB.bottom,
        paperTop: paperB.top,
        machineBottom: machineB.bottom,
        badgeTop: badgeB.top,
        downloadTop: downloadB.top,
        downloadLeft: downloadB.left,
        webTop: webB.top,
        webRight: webB.right,
        hasScrollCue: hero.querySelector(":scope > a") !== null,
        flurryDisplay: flurry ? getComputedStyle(flurry).display : null,
        section2Top: s2B.top,
      }
    })

    const tag = `${viewport.width}x${viewport.height}`
    expect(g.overflow, `${tag} horizontal overflow`).toBe(0)
    expect(g.hasScrollCue, `${tag} scroll cue removed`).toBe(false)
    expect(Math.abs(g.downloadTop - g.webTop), `${tag} inline CTAs`).toBeLessThanOrEqual(4)
    expect(g.downloadLeft, `${tag} download CTA inside left edge`).toBeGreaterThanOrEqual(0)
    expect(g.webRight, `${tag} web CTA inside right edge`).toBeLessThanOrEqual(g.vw)

    if (viewport.mobile) {
      expect(g.heroHeight, `${tag} hero fills viewport`).toBeGreaterThanOrEqual(g.vh - 1)
      expect(g.heroHeight, `${tag} hero fits inside viewport`).toBeLessThanOrEqual(g.vh + 2)
      expect(g.section2Top, `${tag} section 2 below hero`).toBeGreaterThanOrEqual(g.vh - 1)
      expect(g.paperTop - g.sublineBottom, `${tag} paper clearance below subline`).toBeGreaterThanOrEqual(12)
      expect(g.badgeTop, `${tag} Less setup badge below machine`).toBeGreaterThanOrEqual(g.machineBottom)
      expect(g.flurryDisplay, `${tag} mobile flurry hidden`).toBe("none")
    } else {
      expect(g.flurryDisplay, `${tag} desktop flurry visible`).not.toBe("none")
    }
  }
})

test(
  "public marketing, comparison, agent, and tool routes stay overflow- and overlap-free at 375/390/430",
  async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })

  const heroCampaignRoutes = [
    "/multiplayer-ai",
    "/chatgpt-group-chat",
    "/discord-alternative",
    "/ai-team-chat",
    "/slack-alternative",
  ] as const

  const publicRoutes = [
    "/contact",
    "/solutions",
    "/compare",
    "/agents",
    "/agents/claude-code",
    "/tools",
    "/tools/agents-md-generator",
    "/dpa",
  ] as const

  const mobileViewports = [
    { width: 375, height: 667 },
    { width: 390, height: 844 },
    { width: 430, height: 932 },
  ] as const

  const visitMobileRoutes = async (
    routes: readonly string[],
    readySelector: string,
    verify: (tag: string) => Promise<void>,
  ) => {
    for (const route of routes) {
      for (const vp of mobileViewports) {
        await page.setViewportSize(vp)
        const res = await page.goto(route)
        expect(res?.status(), `${route} HTTP status`).toBeLessThan(400)
        await page.waitForSelector(readySelector)
        await page.evaluate(() => document.fonts.ready)
        await page.evaluate(() => new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        }))
        await verify(`${route} @ ${vp.width}x${vp.height}`)
      }
    }
  }

  await visitMobileRoutes(heroCampaignRoutes, ".hero-section", async (tag) => {
    const geom = await page.evaluate(() => {
      const hero = document.querySelector(".hero-section")
      const box = (el: Element | null) => el?.getBoundingClientRect() ?? null
      const h1B = box(hero?.querySelector("h1") ?? document.querySelector("h1"))
      const sublineB = box(hero?.querySelector(".hero-intro p") ?? null)
      const paperB = box(hero?.querySelector(".tw-paper, .tw-workspace-frame, .tw-paper-workspace") ?? null)
      const machineB = box(hero?.querySelector(".tw-machine") ?? null)
      const badgeB = box(hero?.querySelector('.hero-cta-row [data-slot="gold-badge"]') ?? null)
      const ctaBoxes = Array.from(hero?.querySelectorAll(".hero-cta-row a") ?? [])
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0)
      return {
        vw: window.innerWidth,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        hasScrollCue: hero?.querySelector(":scope > a") !== null,
        h1Height: h1B?.height ?? 0,
        sublineBottom: sublineB?.bottom ?? null,
        paperTop: paperB?.top ?? null,
        machineBottom: machineB?.bottom ?? null,
        badgeTop: badgeB?.top ?? null,
        ctaBoxes: ctaBoxes.map((r) => ({
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          height: r.height,
        })),
      }
    })

    expect(geom.overflow, `${tag} horizontal overflow`).toBeLessThanOrEqual(0)
    expect(geom.hasScrollCue, `${tag} no scroll cue`).toBe(false)
    expect(geom.h1Height, `${tag} visible h1`).toBeGreaterThan(0)
    if (geom.sublineBottom !== null && geom.paperTop !== null) {
      expect(geom.paperTop, `${tag} hero paper below subline`).toBeGreaterThanOrEqual(geom.sublineBottom - 1)
    }
    if (geom.machineBottom !== null && geom.badgeTop !== null) {
      expect(geom.badgeTop, `${tag} badge below machine`).toBeGreaterThanOrEqual(geom.machineBottom - 1)
    }
    for (const cta of geom.ctaBoxes) {
      expect(cta.left, `${tag} CTA inside left edge`).toBeGreaterThanOrEqual(0)
      expect(cta.right, `${tag} CTA inside right edge`).toBeLessThanOrEqual(geom.vw + 1)
      expect(cta.height, `${tag} CTA >= 44px touch height`).toBeGreaterThanOrEqual(44)
    }
    for (let i = 0; i < geom.ctaBoxes.length; i += 1) {
      for (let j = i + 1; j < geom.ctaBoxes.length; j += 1) {
        const a = geom.ctaBoxes[i]!
        const b = geom.ctaBoxes[j]!
        const overlaps = a.left < b.right - 1 && a.right > b.left + 1
          && a.top < b.bottom - 1 && a.bottom > b.top + 1
        expect(overlaps, `${tag} hero CTAs do not overlap`).toBe(false)
      }
    }
  })

  await visitMobileRoutes(publicRoutes, "main h1, h1", async (tag) => {
    const geom = await page.evaluate(() => {
      const vw = window.innerWidth
      const vh = window.innerHeight
      const h1 = document.querySelector("main h1") ?? document.querySelector("h1")
      const header = Array.from(document.querySelectorAll("header")).find((el) => (
        !el.closest("main") && (!h1 || !el.contains(h1)) && el.getBoundingClientRect().height > 0
      )) ?? null
      const headerB = header?.getBoundingClientRect() ?? null
      const h1B = h1?.getBoundingClientRect() ?? null
      const foldActions = Array.from(document.querySelectorAll("main a, main button"))
        .filter((el) => {
          const style = getComputedStyle(el)
          if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false
          const r = el.getBoundingClientRect()
          return r.width > 1 && r.height > 1 && r.top >= 0 && r.bottom <= vh
        })
        .map((el) => el.getBoundingClientRect())
      let actionOverlapCount = 0
      for (let i = 0; i < foldActions.length; i += 1) {
        for (let j = i + 1; j < foldActions.length; j += 1) {
          const a = foldActions[i]!
          const b = foldActions[j]!
          if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2
            && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2) {
            actionOverlapCount += 1
          }
        }
      }
      const bareUrlLinks = Array.from(document.querySelectorAll("main a[href]"))
        .map((el) => (el.textContent ?? "").trim())
        .filter((text) => /^https?:\/\//i.test(text))
      return {
        vw,
        overflow: document.documentElement.scrollWidth - vw,
        headerBottom: headerB && headerB.height > 0 ? headerB.bottom : null,
        h1Top: h1B?.top ?? null,
        h1Left: h1B?.left ?? null,
        h1Right: h1B?.right ?? null,
        h1Height: h1B?.height ?? 0,
        actionOverlapCount,
        bareUrlLinks,
      }
    })

    expect(geom.overflow, `${tag} horizontal overflow`).toBeLessThanOrEqual(0)
    expect(geom.h1Height, `${tag} visible h1`).toBeGreaterThan(0)
    expect(geom.h1Left ?? 0, `${tag} h1 inside left edge`).toBeGreaterThanOrEqual(-1)
    expect(geom.h1Right ?? 0, `${tag} h1 inside right edge`).toBeLessThanOrEqual(geom.vw + 1)
    if (geom.headerBottom !== null && geom.h1Top !== null) {
      expect(geom.h1Top, `${tag} h1 below fixed header`).toBeGreaterThanOrEqual(geom.headerBottom - 1)
    }
    expect(geom.actionOverlapCount, `${tag} no overlapping above-the-fold CTAs`).toBe(0)
    expect(geom.bareUrlLinks, `${tag} descriptive link text (no bare URLs)`).toEqual([])
  })
})

test("localized homepage routes and /sign-in stay collision-free, overflow-free, and SEO-consistent across all 5 locales", async ({
  page,
  context,
  baseURL,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  const localeRoutes: ReadonlyArray<{
    locale: string
    homePath: string
    expectedLang: string
    expectedCanonical: string
    expectedOgLocale: string
  }> = [
    {
      locale: "en",
      homePath: "/",
      expectedLang: "en",
      expectedCanonical: "https://alook.ai",
      expectedOgLocale: "en_US",
    },
    {
      locale: "zh-CN",
      homePath: "/zh-cn",
      expectedLang: "zh-Hans",
      expectedCanonical: "https://alook.ai/zh-cn",
      expectedOgLocale: "zh_CN",
    },
    {
      locale: "zh-TW",
      homePath: "/zh-tw",
      expectedLang: "zh-Hant",
      expectedCanonical: "https://alook.ai/zh-tw",
      expectedOgLocale: "zh_TW",
    },
    {
      locale: "ja",
      homePath: "/ja",
      expectedLang: "ja",
      expectedCanonical: "https://alook.ai/ja",
      expectedOgLocale: "ja_JP",
    },
    {
      locale: "ko",
      homePath: "/ko",
      expectedLang: "ko",
      expectedCanonical: "https://alook.ai/ko",
      expectedOgLocale: "ko_KR",
    },
  ]
  const activeSet = new Set(ACTIVE_E2E_LOCALES)
  const activeRoutes = localeRoutes.filter((entry) => activeSet.has(entry.locale))

  // English root `/` MUST stay deterministic English even when alook_locale=zh-CN cookie is set.
  await context.addCookies([{ name: "alook_locale", value: "zh-CN", url: baseURL! }])
  const consoleErrors: string[] = []
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text())
  })
  await page.goto("/")
  expect(await page.evaluate(() => document.documentElement.lang)).toBe("en")
  await context.clearCookies()

  for (const entry of activeRoutes) {
    for (const viewport of [
      { width: 1280, height: 800, desktop: true },
      { width: 390, height: 844, desktop: false },
    ]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      const res = await page.goto(entry.homePath)
      expect(res?.status(), `${entry.homePath} status`).toBe(200)
      await page.evaluate(() => document.fonts.ready)
      const homeGeom = await page.evaluate(() => {
        const h1 = document.querySelector<HTMLElement>(".hero-section h1")
        const artwork = document.querySelector<HTMLElement>(".hero-section .hero-artwork")
        if (!h1 || !artwork) return null
        const walker = document.createTreeWalker(h1, NodeFilter.SHOW_TEXT)
        const rects: DOMRect[] = []
        let node = walker.nextNode()
        while (node) {
          if ((node.textContent ?? "").trim().length > 0) {
            const range = document.createRange()
            range.selectNodeContents(node)
            for (const r of Array.from(range.getClientRects())) {
              if (r.width > 0.5 && r.height > 0.5) rects.push(r)
            }
          }
          node = walker.nextNode()
        }
        const badge = h1.querySelector<HTMLElement>("[data-provider]")
        if (badge) rects.push(badge.getBoundingClientRect())
        const hreflangs = Array.from(
          document.querySelectorAll('link[rel="alternate"][hreflang]'),
        ).map((el) => el.getAttribute("hreflang") ?? "")
        return {
          lang: document.documentElement.lang,
          canonical: document.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? "",
          ogLocale: document.querySelector('meta[property="og:locale"]')?.getAttribute("content") ?? "",
          hreflangs,
          maxRight: rects.reduce((acc, r) => Math.max(acc, r.right), 0),
          minLeft: rects.reduce((acc, r) => Math.min(acc, r.left), Number.POSITIVE_INFINITY),
          artworkLeft: artwork.getBoundingClientRect().left,
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        }
      })
      expect(homeGeom, `${entry.locale} ${viewport.width}px hero`).not.toBeNull()
      expect(homeGeom!.lang, `${entry.homePath} html lang`).toBe(entry.expectedLang)
      expect(homeGeom!.canonical, `${entry.homePath} canonical`).toBe(entry.expectedCanonical)
      expect(homeGeom!.ogLocale, `${entry.homePath} og:locale`).toBe(entry.expectedOgLocale)
      expect(homeGeom!.hreflangs, `${entry.homePath} 6-way hreflang`).toEqual(
        expect.arrayContaining(["en", "zh-Hans", "zh-Hant", "ja", "ko", "x-default"]),
      )
      expect(
        homeGeom!.overflow,
        `${entry.locale} ${viewport.width}px ${entry.homePath} overflow`,
      ).toBeLessThanOrEqual(1)
      expect(homeGeom!.minLeft, `${entry.locale} ${viewport.width}px h1 left`).toBeGreaterThanOrEqual(-1)
      if (viewport.desktop) {
        expect(
          homeGeom!.maxRight,
          `${entry.locale} desktop h1 vs artwork`,
        ).toBeLessThanOrEqual(homeGeom!.artworkLeft + 1)
      } else {
        expect(
          homeGeom!.maxRight,
          `${entry.locale} mobile h1 right`,
        ).toBeLessThanOrEqual(viewport.width + 1)
      }

      await context.addCookies([{ name: "alook_locale", value: entry.locale, url: baseURL! }])
      await page.goto("/sign-in")
      await page.evaluate(() => document.fonts.ready)
      const signInOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      )
      expect(
        signInOverflow,
        `${entry.locale} ${viewport.width}px /sign-in overflow`,
      ).toBeLessThanOrEqual(1)
      await context.clearCookies()
    }
  }

  expect(
    consoleErrors.filter((msg) => /Hydration|418|425/i.test(msg)),
    "zero React hydration errors across localized homes",
  ).toEqual([])
})

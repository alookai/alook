import assert from "node:assert/strict"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { renderPublicPageResponse } from "../../web/src/lib/community/server/public-page-html.server"

const webRequire = createRequire(resolve(import.meta.dirname, "../../web/package.json"))
const { chromium } = webRequire("@playwright/test") as typeof import("@playwright/test")

interface SmokeInput {
  app: string
  parentPort: number
  docsDirectUrl: string
  docsContentOrigin: string
  pageDirectUrl: string
  pageContentOrigin: string
  pageArtifactId: string
  staticPublicShareUrl?: string
  privateStaticDirectUrl?: string
  fallbackOpenAction: string
  fallbackOpenAssertion: string
  fallbackEmbedUrl: string
}

const rawInput = process.env.ALOOK_PAGE_BROWSER_SMOKE
if (!rawInput) {
  throw new Error("Missing ALOOK_PAGE_BROWSER_SMOKE env payload")
}
const input = JSON.parse(rawInput) as SmokeInput
const parentOrigin = `http://alook-native.localhost:${input.parentPort}`
const token = "P".repeat(43)

async function writeWebResponse(res: import("node:http").ServerResponse, webRes: Response): Promise<void> {
  res.statusCode = webRes.status
  webRes.headers.forEach((value, key) => {
    res.setHeader(key, value)
  })
  res.end(Buffer.from(await webRes.arrayBuffer()))
}

const server = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url ?? "/", parentOrigin).pathname
    if (pathname === "/alook.svg") {
      res.setHeader("content-type", "image/svg+xml")
      res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"></svg>')
      return
    }
    if (pathname === "/public-docs-direct") {
      const response = renderPublicPageResponse({
        token,
        title: "Native Docs",
        pageOrigin: input.app,
        directUrl: input.docsDirectUrl,
        contentOrigin: input.docsContentOrigin,
        openAction: null,
        openAssertion: null,
        embedUrl: input.docsDirectUrl,
      })
      await writeWebResponse(res, response)
      return
    }
    if (pathname === "/public-page-direct") {
      const response = renderPublicPageResponse({
        token,
        title: "Native Page",
        pageOrigin: input.app,
        directUrl: input.pageDirectUrl,
        contentOrigin: input.pageContentOrigin,
        openAction: null,
        openAssertion: null,
        embedUrl: input.pageDirectUrl,
      })
      await writeWebResponse(res, response)
      return
    }
    if (pathname === "/public-page-fallback-post") {
      const response = renderPublicPageResponse({
        token,
        title: "Native Page",
        pageOrigin: input.app,
        directUrl: null,
        contentOrigin: null,
        openAction: input.fallbackOpenAction,
        openAssertion: input.fallbackOpenAssertion,
        embedUrl: input.fallbackEmbedUrl,
      })
      await writeWebResponse(res, response)
      return
    }
    if (pathname === "/in-app-private-static-ok" && input.privateStaticDirectUrl) {
      res.setHeader("content-type", "text/html; charset=utf-8")
      res.end(`<!doctype html><html><body><iframe data-testid="in-app-frame" src="${input.privateStaticDirectUrl}" sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox" referrerpolicy="strict-origin" style="width:100%;height:100vh;border:0"></iframe></body></html>`)
      return
    }
    if (pathname === "/in-app-private-static-no-referrer" && input.privateStaticDirectUrl) {
      res.setHeader("content-type", "text/html; charset=utf-8")
      res.end(`<!doctype html><html><body><iframe data-testid="in-app-frame" src="${input.privateStaticDirectUrl}" sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" style="width:100%;height:100vh;border:0"></iframe></body></html>`)
      return
    }
    res.statusCode = 404
    res.end("Not found")
  } catch (error) {
    res.statusCode = 500
    res.end(String(error))
  }
})

await new Promise<void>((resolve) => server.listen(input.parentPort, "127.0.0.1", resolve))

const browser = await chromium.launch({
  headless: true,
  args: ["--host-resolver-rules=MAP *.localhost 127.0.0.1"],
})

try {
  // 1. Public docs zero-Shell direct embed: renders editor DOM with 0 errors, 0 OPTIONS, 0 _api/* HTTP fetches, 0 Shell hops.
  {
    const context = await browser.newContext()
    const page = await context.newPage()
    const consoleErrors: string[] = []
    const pageErrors: string[] = []
    const badResponses: string[] = []
    const requests: Array<{ method: string; url: string }> = []
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text())
    })
    page.on("pageerror", (err) => pageErrors.push(err.message))
    page.on("request", (req) => requests.push({ method: req.method(), url: req.url() }))
    page.on("response", (res) => {
      if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`)
    })

    await page.goto(`${parentOrigin}/public-docs-direct`, { waitUntil: "domcontentloaded" })
    const outerFrame = page.frameLocator('[data-testid="public-page-frame"]')
    await outerFrame.locator(".ProseMirror, [contenteditable], main, h1").first().waitFor({ state: "visible", timeout: 15_000 })
    await page.locator('[data-testid="public-page-loading"]').waitFor({ state: "hidden", timeout: 10_000 })

    const optionsReqs = requests.filter((r) => r.method === "OPTIONS")
    const apiReqs = requests.filter((r) => r.url.includes("/_api/"))
    const shellReqs = requests.filter((r) => r.url.includes("/alook/open/") || r.url.includes("/alook/session") || r.url.includes("/a/art_"))
    const appOriginReqs = requests.filter((r) => r.url.startsWith(`${input.app}/`))
    assert.deepEqual(consoleErrors, [], `docs console errors: ${consoleErrors.join("; ")}`)
    assert.deepEqual(pageErrors, [], `docs page errors: ${pageErrors.join("; ")}`)
    assert.deepEqual(badResponses, [], `docs HTTP >= 400: ${badResponses.join("; ")}`)
    assert.deepEqual(optionsReqs, [], `docs must emit 0 OPTIONS preflights: ${JSON.stringify(optionsReqs)}`)
    assert.deepEqual(apiReqs, [], `public docs zero-Shell preload must emit 0 _api/* HTTP fetches: ${JSON.stringify(apiReqs)}`)
    assert.deepEqual(shellReqs, [], `public docs direct embed must skip outer Shell: ${JSON.stringify(shellReqs)}`)
    assert.deepEqual(appOriginReqs, [], `public docs must load shared assets same-origin with 0 page.alook.ai requests: ${JSON.stringify(appOriginReqs)}`)
    await context.close()
    console.log("Real Chromium public docs zero-Shell direct embed (0 errors, 0 OPTIONS, 0 _api/*, 0 page.alook.ai fetches): PASS")
  }

  // 2. Public type:page zero-Shell direct embed: renders inside nested --<opaque> sandbox iframe with 0 CSP/frame-ancestors errors.
  {
    const context = await browser.newContext()
    const page = await context.newPage()
    const consoleErrors: string[] = []
    const pageErrors: string[] = []
    const badResponses: string[] = []
    const requests: Array<{ method: string; url: string }> = []
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text())
    })
    page.on("pageerror", (err) => pageErrors.push(err.message))
    page.on("request", (req) => requests.push({ method: req.method(), url: req.url() }))
    page.on("response", (res) => {
      if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`)
    })

    await page.goto(`${parentOrigin}/public-page-direct`, { waitUntil: "domcontentloaded" })
    const deadline = Date.now() + 15_000
    let opaqueRendered = false
    while (Date.now() < deadline) {
      const opaqueFrame = page.frames().find((f) => f.url().includes("--") && f.url().includes("/_f/"))
      if (opaqueFrame) {
        const text = await opaqueFrame.locator("body").textContent().catch(() => "")
        if (text && text.includes("Native Page") && text.includes("Updated without reimport.")) {
          opaqueRendered = true
          break
        }
      }
      await page.waitForTimeout(100)
    }
    assert.equal(opaqueRendered, true, `type:page opaque sandbox iframe did not render body; frames=${JSON.stringify(page.frames().map((f) => f.url()))}; console=${JSON.stringify(consoleErrors)}`)
    await page.locator('[data-testid="public-page-loading"]').waitFor({ state: "hidden", timeout: 10_000 })

    const commentAssets = requests.filter((r) => r.url.includes("comments.js") || r.url.includes("comments.css"))
    const frameSessionReqs = requests.filter((r) => r.url.includes("api/frame/session"))
    assert.deepEqual(consoleErrors, [], `type:page console errors: ${consoleErrors.join("; ")}`)
    assert.deepEqual(pageErrors, [], `type:page page errors: ${pageErrors.join("; ")}`)
    assert.deepEqual(badResponses, [], `type:page HTTP >= 400: ${badResponses.join("; ")}`)
    assert.deepEqual(commentAssets, [], `type:page must not load dead comments assets: ${JSON.stringify(commentAssets)}`)
    assert.deepEqual(frameSessionReqs, [], `type:page must inline __FRAME_SESSION without fetching api/frame/session: ${JSON.stringify(frameSessionReqs)}`)
    await context.close()
    console.log("Real Chromium public capability type:page direct embed + nested --<opaque> sandbox (0 CSP errors, 0 comments/session fetches): PASS")
  }

  // 2b. Public static type:page via alook.page apex on alook-page-host: 1 single iframe straight to --<opaque>/_f/<ver>/ (0 shell.html, 0 shell.js, 0 runtime.js).
  if (input.staticPublicShareUrl) {
    const context = await browser.newContext()
    const page = await context.newPage()
    const consoleErrors: string[] = []
    const pageErrors: string[] = []
    const badResponses: string[] = []
    const requests: Array<{ method: string; url: string }> = []
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text())
    })
    page.on("pageerror", (err) => pageErrors.push(err.message))
    page.on("request", (req) => requests.push({ method: req.method(), url: req.url() }))
    page.on("response", (res) => {
      if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`)
    })

    await page.goto(input.staticPublicShareUrl, { waitUntil: "domcontentloaded" })
    const staticFrame = page.frameLocator('[data-testid="public-page-frame"]')
    await staticFrame.locator("#static-body").waitFor({ state: "visible", timeout: 15_000 })
    const bodyText = await staticFrame.locator("#static-body").textContent()
    assert.equal(bodyText, "Zero-hop static sandbox v1.")
    const computedColor = await staticFrame.locator("body").evaluate((el) => getComputedStyle(el).color)
    assert.equal(computedColor, "rgb(17, 24, 39)", "Static direct page must load versioned style.css")
    await page.locator('[data-testid="public-page-loading"]').waitFor({ state: "hidden", timeout: 10_000 })

    const childFrames = page.frames().filter((f) => f !== page.mainFrame())
    assert.equal(childFrames.length, 1, `Static type:page must render in 1 single sandbox iframe (no nested shell frame), got ${JSON.stringify(childFrames.map((f) => f.url()))}`)
    assert.match(childFrames[0]!.url(), /--[a-z2-7]{24}\..*\/_f\/[^/]+\/$/)
    const shellOrRuntimeReqs = requests.filter((r) =>
      r.url.includes("/page/")
      || r.url.includes("shell.js")
      || r.url.includes("runtime.js")
      || r.url.includes("api/frame/session"),
    )
    assert.deepEqual(consoleErrors, [], `static type:page console errors: ${consoleErrors.join("; ")}`)
    assert.deepEqual(pageErrors, [], `static type:page page errors: ${pageErrors.join("; ")}`)
    assert.deepEqual(badResponses, [], `static type:page HTTP >= 400: ${badResponses.join("; ")}`)
    assert.deepEqual(shellOrRuntimeReqs, [], `static type:page must skip Frame Shell & runtime.js: ${JSON.stringify(shellOrRuntimeReqs)}`)
    await context.close()
    console.log("Real Chromium public static type:page via alook.page apex (1 single --<opaque> iframe, 0 shell/runtime fetches, CSS applied): PASS")
  }

  // 2c. Real Chromium cross-origin in-app embed (OpenArtifactSheet) of private static type:page:
  //     positive control with referrerpolicy="strict-origin" -> 200 OK & rendered;
  //     negative control with referrerpolicy="no-referrer" -> 403 Forbidden.
  if (input.privateStaticDirectUrl) {
    {
      const context = await browser.newContext()
      const page = await context.newPage()
      const consoleErrors: string[] = []
      const pageErrors: string[] = []
      const badResponses: string[] = []
      let frameStatus: number | null = null
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text())
      })
      page.on("pageerror", (err) => pageErrors.push(err.message))
      page.on("response", (res) => {
        if (res.url() === input.privateStaticDirectUrl) frameStatus = res.status()
        if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`)
      })
      await page.goto(`${parentOrigin}/in-app-private-static-ok`, { waitUntil: "domcontentloaded" })
      const frame = page.frameLocator('[data-testid="in-app-frame"]')
      await frame.locator("#static-body").waitFor({ state: "visible", timeout: 15_000 })
      assert.equal(await frame.locator("#static-body").textContent(), "Zero-hop static sandbox v1.")
      assert.equal(await frame.locator("body").evaluate((el) => getComputedStyle(el).color), "rgb(17, 24, 39)")
      assert.equal(frameStatus, 200, `In-app strict-origin static type:page must return 200, got ${String(frameStatus)}`)
      assert.deepEqual(consoleErrors, [], `in-app static type:page console errors: ${consoleErrors.join("; ")}`)
      assert.deepEqual(pageErrors, [], `in-app static type:page page errors: ${pageErrors.join("; ")}`)
      assert.deepEqual(badResponses, [], `in-app static type:page HTTP >= 400: ${badResponses.join("; ")}`)
      await context.close()
    }
    {
      const context = await browser.newContext()
      const page = await context.newPage()
      let noReferrerStatus: number | null = null
      page.on("response", (res) => {
        if (res.url() === input.privateStaticDirectUrl) noReferrerStatus = res.status()
      })
      await page.goto(`${parentOrigin}/in-app-private-static-no-referrer`, { waitUntil: "load" })
      assert.equal(noReferrerStatus, 403, `In-app no-referrer static type:page must be rejected with 403, got ${String(noReferrerStatus)}`)
      const rendered = await page.frameLocator('[data-testid="in-app-frame"]').locator("#static-body").count()
      assert.equal(rendered, 0, "403 no-referrer iframe must not render page body")
      await context.close()
    }
    console.log("Real Chromium in-app cross-origin private static type:page (strict-origin=200 rendered, no-referrer=403 blocked): PASS")
  }

  // 3. Cross-origin fallback POST /alook/open/:id via real renderPublicPageResponse: verifies Referrer-Policy sends real Origin (not null) -> 200 & renders.
  {
    const context = await browser.newContext()
    const page = await context.newPage()
    const consoleErrors: string[] = []
    const pageErrors: string[] = []
    const badResponses: string[] = []
    let openPostOrigin: string | null = null
    let openPostStatus: number | null = null
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text())
    })
    page.on("pageerror", (err) => pageErrors.push(err.message))
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url() === input.fallbackOpenAction) {
        openPostOrigin = req.headers()["origin"] ?? null
      }
    })
    page.on("response", (res) => {
      if (res.request().method() === "POST" && res.url() === input.fallbackOpenAction) {
        openPostStatus = res.status()
      }
      if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`)
    })

    await page.goto(`${parentOrigin}/public-page-fallback-post`, { waitUntil: "domcontentloaded" })
    const deadline = Date.now() + 15_000
    let fallbackRendered = false
    while (Date.now() < deadline) {
      const opaqueFrame = page.frames().find((f) => f.url().includes("--") && f.url().includes("/_f/"))
      if (opaqueFrame) {
        const text = await opaqueFrame.locator("body").textContent().catch(() => "")
        if (text && text.includes("Native Page")) {
          fallbackRendered = true
          break
        }
      }
      await page.waitForTimeout(100)
    }
    assert.equal(openPostOrigin, parentOrigin, `Expected cross-origin POST /alook/open Origin=${parentOrigin} (not null), got ${String(openPostOrigin)}`)
    assert.equal(openPostStatus, 200, `Expected cross-origin POST /alook/open HTTP 200, got ${String(openPostStatus)}`)
    assert.equal(fallbackRendered, true, `Fallback POST /alook/open did not render inner page; console=${JSON.stringify(consoleErrors)}`)
    assert.deepEqual(consoleErrors, [], `fallback POST console errors: ${consoleErrors.join("; ")}`)
    assert.deepEqual(pageErrors, [], `fallback POST page errors: ${pageErrors.join("; ")}`)
    assert.deepEqual(badResponses, [], `fallback POST HTTP >= 400: ${badResponses.join("; ")}`)
    await context.close()
    console.log("Real Chromium cross-origin POST /alook/open fallback via real renderPublicPageResponse (real Origin, HTTP 200, rendered): PASS")
  }
} finally {
  await browser.close()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

import { devices, type Browser, type BrowserContext, type Page, type Request, type TestInfo } from "@playwright/test"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { expect, test, type CaseActors, type CaseResources } from "../../_fixtures/case-fixture"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { desktopOnboardingCompletedKey } from "@/lib/community/desktop-onboarding"
import { webDesktopDownloadPromptDismissedKey } from "@/lib/community/web-desktop-download-prompt"
import { composerEditable, gotoAfterUserWsAuth, sendMessage } from "../../_fixtures/actions"
import { proxyCommunityWebSockets } from "../../_fixtures/community-ws-proxy"
import { tid } from "../../_fixtures/testids"
import { WEB_URL } from "../../_setup/paths"
import {
  attachQa, createQaPhaseOwner, executingWorkerIdentity,
  expectReleasePrecache, observeCandidate, ownD1WsProbe, ownedBusiness,
  readNativeResource, releaseAssets, releaseDelta, requiredQaManifest,
  rootWorker, updateRoot, withinQaDeadline,
} from "../../_fixtures/public-static-qa"

test("@phase-capability Main and stable WS share bidirectional D1 and retain their actual connections", async ({ caseActors, caseResources }, testInfo) => {
  const phase = createQaPhaseOwner(caseResources, testInfo)
  await phase.switchTo("N")
  const actors = await caseActors(["alice"])
  const business = await ownedBusiness(actors, "alice", caseResources)
  const machine = await ownD1WsProbe(actors, caseResources, testInfo)
  const before = await machine.writeAndRead("before")
  const message = await business.write("phase capability before switch")
  const connections = business.proxy.connectionCount()
  expect(connections).toBe(1)
  await phase.switchTo("Nplus1")
  const after = await machine.writeAndRead("after")
  expect(await business.read(message.id)).toMatchObject({ id: message.id, seq: message.seq, content: message.content })
  const next = await business.write("phase capability after switch")
  expect(next.seq).toBeGreaterThan(message.seq)
  expect(business.proxy.connectionCount()).toBe(connections)
  await attachQa(testInfo, "real-bidirectional-d1-and-continuous-ws", { before, after, messages: [message, next], humanConnectionCount: connections, connectionFrames: business.proxy.connectionFrames })
  await machine.close()
  await phase.close()
})

test("real legacy N page adopts the verified same-protocol Nplus1 build without closing and retains text and mention draft", async ({ caseActors, caseResources }, testInfo) => {
  const phase = createQaPhaseOwner(caseResources, testInfo)
  await phase.switchTo("N")
  const actors = await caseActors(["alice", "bob"])
  const business = await ownedBusiness(actors, "alice", caseResources)
  await actors.seed.seedJoinServer("alice", "bob", business.serverId)
  const message = await business.write("legacy page retained message")
  await rootWorker(business.page)
  const manifest = requiredQaManifest()
  const from = manifest.releases.N, to = manifest.releases.Nplus1
  expect(to.mainBuildId).not.toBe(from.mainBuildId)
  const beforeIdentity = await executingWorkerIdentity(business.page, caseResources, testInfo, "activated")
  expect(beforeIdentity.sha256).toBe(from.swSha256)
  const ownBuild = () => business.page.locator('meta[name="alook-web-build"]')
  expect(await ownBuild().count()).toBe(0)
  const probe = () => probeWorkerVersion(business.page)
  const legacy = await probe()
  expect(legacy?.schemaVersion).toBeGreaterThan(0)
  expect(legacy?.buildId).toBeUndefined()
  const editable = composerEditable(business.page)
  await editable.click()
  await editable.pressSequentially(`@${actors.userName("bob")}`)
  await business.page.getByRole("option").filter({ hasText: actors.userName("bob") }).click()
  await business.page.keyboard.type(" build draft")
  await expect(editable.locator(".mention-highlight")).toHaveText(`@${actors.userName("bob")}`)
  const draftKey = `c-composer-draft:${actors.userId("alice")}:${business.serverId}/${business.channelId}`
  const readDraft = () => business.page.evaluate(key => localStorage.getItem(key), draftKey)
  const draft = await readDraft()
  expect(draft).toContain('"type":"mention"')
  expect(draft).toContain(actors.userId("bob"))
  expect(draft).toContain("build draft")
  const me = await business.context.newPage()
  await me.goto("/c/me")
  expect(await me.locator('meta[name="alook-web-build"]').count()).toBe(0)
  const beforeNative = await expectReleasePrecache(business.page, "N")
  const delta = releaseDelta(releaseAssets("N"), releaseAssets("Nplus1"))
  expect(delta.added.length + delta.deleted.length + delta.changed.length).toBeGreaterThan(0)
  const unexpectedSends: string[] = []
  const onRequest = (request: Request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === `/api/community/channels/${business.channelId}/messages`) unexpectedSends.push(request.method())
  }
  business.context.on("request", onRequest)
  const candidate = observeCandidate(business.context, caseResources)
  await phase.switchTo("Nplus1")
  await updateRoot(business.page)
  await withinQaDeadline(candidate.promise, caseResources.deadline)
  await expect(ownBuild()).toHaveAttribute("content", to.mainBuildId)
  await expect(me.locator('meta[name="alook-web-build"]')).toHaveAttribute("content", to.mainBuildId)
  const activated = await executingWorkerIdentity(business.page, caseResources, testInfo, "activated")
  expect(activated.sha256).toBe(to.swSha256)
  expect(activated.versionId).not.toBe(beforeIdentity.versionId)
  const current = await probe()
  expect(current).toEqual({ schemaVersion: legacy!.schemaVersion, buildId: to.mainBuildId })
  expect(new URL(business.page.url()).pathname).toBe(`/c/channels/${business.serverId}/${business.channelId}`)
  await expect(business.page.getByText(message.content, { exact: true }).first()).toBeVisible()
  expect(await business.read(message.id)).toMatchObject({ id: message.id, seq: message.seq, content: message.content })
  await expect(editable).toContainText("build draft")
  await expect(editable.locator(".mention-highlight")).toHaveText(`@${actors.userName("bob")}`)
  expect(await readDraft()).toBe(draft)
  expect(unexpectedSends).toEqual([])
  business.context.off("request", onRequest)
  await business.page.getByTestId(tid.userSettingsOpen).click()
  await business.page.getByTestId(tid.settingsTab("advanced")).click()
  const version = business.page.getByTestId(tid.settingsWebVersion).locator("[data-web-build-id]")
  await expect(version).toHaveAttribute("data-web-build-id", to.mainBuildId)
  await expect(version).toHaveText(`Build ${to.mainBuildId}`)
  const afterNative = await expectReleasePrecache(business.page, "Nplus1")
  const nativeEntry = (snapshot: typeof beforeNative, url: string) => Object.entries(snapshot.caches).filter(([name]) => name.startsWith("alook-public-precache-")).flatMap(([, entries]) => entries).find(entry => new URL(entry.url).pathname === url)
  const changedKeys = delta.changed.map(url => {
    const before = nativeEntry(beforeNative, url)!, after = nativeEntry(afterNative, url)!
    expect(after.url).not.toBe(before.url)
    expect(after.sha256).not.toBe(before.sha256)
    const previousRevision = releaseAssets("N").find(asset => asset.url === url)!.revision
    const nextRevision = releaseAssets("Nplus1").find(asset => asset.url === url)!.revision
    expect(nextRevision).not.toBe(previousRevision)
    return { url, previousRevision, nextRevision, before, after }
  })
  for (const url of delta.unchanged) expect(nativeEntry(afterNative, url)?.url).toBe(nativeEntry(beforeNative, url)?.url)
  for (const url of delta.deleted) expect(nativeEntry(afterNative, url)).toBeUndefined()
  for (const path of [...delta.added.slice(0, 1), ...delta.changed, ...delta.unchanged.slice(0, 1)]) {
    const asset = releaseAssets("Nplus1").find(asset => asset.url === path)!
    expect(await readNativeResource(business.page, path)).toMatchObject({ bytes: asset.bytes, sha256: asset.sha256, fromServiceWorker: true })
  }
  const shell = releaseAssets("Nplus1").find(asset => asset.url.startsWith("/community-shell/"))
  expect(shell).toBeTruthy()
  const response = await business.page.request.get(new URL(shell!.url, business.page.url()).href)
  expect(response.status()).toBe(200)
  const cacheControl = response.headers()["cache-control"]
  for (const value of ["public", "immutable", "no-transform"]) expect(cacheControl).toContain(value)
  const shellBody = await response.body()
  expect(createHash("sha256").update(shellBody).digest("hex")).toBe(shell!.url.split("/").at(-1))
  await attachQa(testInfo, "real-legacy-open-page-build-update", {
    from: { mainBuildId: from.mainBuildId, pageBuildField: "absent", worker: legacy, identity: beforeIdentity },
    to: { mainBuildId: to.mainBuildId, pageBuildId: await ownBuild().getAttribute("content"), worker: current, identity: activated },
    draftSha256: createHash("sha256").update(draft!).digest("hex"), unexpectedSends, message,
    delta, changedKeys, beforeNative, afterNative, shell: { url: shell!.url, bytes: shellBody.length, cacheControl, sha256: createHash("sha256").update(shellBody).digest("hex") },
    changedRevisionStatus: changedKeys.length ? "actual emitted revisions, complete native keys and bound bytes differ" : "NOT_PROVEN: this real pair has no same-URL changed body",
  })
  await candidate.close()
  await phase.close()
})

// NOTE: Earlier builds prior to this fix also emit `<meta name="alook-web-build">`.
// Therefore, `N` in the dual-release QA manifest MUST be explicitly built with
// this fix to exercise `fixed -> next` (distinct from `old -> fixed`, where
// already-open tabs running pre-fix bundles retain their old Reload/deferral code).
test("modern two-build pair preserves unsent attachment in a visible dirty tab while updating only the accepting hidden clean tab without manual update", async ({ caseActors, caseResources }, testInfo) => {
  const phase = createQaPhaseOwner(caseResources, testInfo)
  await phase.switchTo("N")
  const manifest = requiredQaManifest()
  const from = manifest.releases.N, to = manifest.releases.Nplus1
  expect(to.mainBuildId).not.toBe(from.mainBuildId)
  const actors = await caseActors(["alice"])
  const serverId = await actors.seed.seedServer("alice", `modern-sw-qa-${Date.now()}`)
  const channelId = await actors.seed.seedChannel("alice", serverId, "modern-sw-qa")
  const { page: dirtyTab, context } = await actors.asNaturalUser("alice", { width: 1280, height: 900 })
  await proxyCommunityWebSockets(context)
  await gotoAfterUserWsAuth(dirtyTab, `${WEB_URL}/c/channels/${serverId}/${channelId}`)
  await rootWorker(dirtyTab)

  const initialBuild = await dirtyTab.locator('meta[name="alook-web-build"]').getAttribute("content")
  test.skip(!initialBuild, "Requires a modern build-stamped N release in the dual-release QA manifest")
  expect(initialBuild).toBe(from.mainBuildId)

  const probeWorker = probeWorkerVersion

  const beforeIdentity = await executingWorkerIdentity(dirtyTab, caseResources, testInfo, "activated")
  expect(beforeIdentity.sha256).toBe(from.swSha256)
  const beforeProbe = await probeWorker(dirtyTab)
  expect(beforeProbe?.buildId).toBe(from.mainBuildId)

  await dirtyTab.getByTestId(tid.composerFileInput).setInputFiles({
    name: "pending-note.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("keep unsent attachment"),
  })
  await expect(dirtyTab.getByText("pending-note.txt")).toBeVisible()

  const cleanTab = await context.newPage()
  const cleanMainFrame = cleanTab.mainFrame()
  const visibilityEvents: Array<{ hidden: boolean; visibility: string; trusted: boolean }> = []
  await cleanTab.exposeBinding(
    "__alookQaRecordVisibility",
    (source, sample: { hidden: boolean; visibility: string; trusted: boolean }) => {
      if (source.page === cleanTab && source.frame === cleanMainFrame) {
        visibilityEvents.push(sample)
      }
    },
  )
  await cleanTab.goto(`${WEB_URL}/c/me/friends`)
  await expect.poll(() => new URL(cleanTab.url()).pathname).toBe("/c/me/friends")
  await expect(cleanTab.locator('meta[name="alook-web-build"]')).toHaveAttribute("content", from.mainBuildId)
  await expect.poll(() => cleanTab.evaluate(() => document.visibilityState)).toBe("visible")
  await cleanTab.evaluate(() => {
    const record = Reflect.get(window, "__alookQaRecordVisibility") as
      | ((sample: { hidden: boolean; visibility: string; trusted: boolean }) => void)
      | undefined
    document.addEventListener(
      "visibilitychange",
      event => {
        record?.({ hidden: document.hidden, visibility: document.visibilityState, trusted: event.isTrusted })
      },
      { capture: true },
    )
  })

  await phase.switchTo("Nplus1")
  // Trigger passive update discovery on the visible clean tab without calling updateRoot manually,
  // then switch focus to the dirty tab so cleanTab naturally transitions to hidden.
  await cleanTab.evaluate(() => { window.dispatchEvent(new Event("online")) })
  await dirtyTab.bringToFront()
  await expect.poll(() => dirtyTab.evaluate(() => document.visibilityState)).toBe("visible")
  await expect.poll(() =>
    visibilityEvents.some(event => event.hidden && event.visibility === "hidden" && event.trusted),
  ).toBe(true)

  await expect(cleanTab.locator('meta[name="alook-web-build"]')).toHaveAttribute("content", to.mainBuildId, { timeout: 30_000 })
  await expect.poll(() => cleanTab.evaluate(() => document.hidden)).toBe(true)
  await expect(dirtyTab.locator('meta[name="alook-web-build"]')).toHaveAttribute("content", from.mainBuildId)
  await expect(dirtyTab.getByText("pending-note.txt")).toBeVisible()

  const afterIdentity = await executingWorkerIdentity(cleanTab, caseResources, testInfo, "activated")
  expect(afterIdentity.sha256).toBe(to.swSha256)
  expect(afterIdentity.versionId).not.toBe(beforeIdentity.versionId)
  const afterProbe = await probeWorker(cleanTab)
  expect(afterProbe?.buildId).toBe(to.mainBuildId)

  // Verify the updated clean route is usable after returning to the foreground.
  await cleanTab.bringToFront()
  await expect.poll(() => cleanTab.evaluate(() => document.visibilityState)).toBe("visible")
  await expect.poll(() => new URL(cleanTab.url()).pathname).toBe("/c/me/friends")
  await expect(cleanTab.getByTestId(tid.userBarName)).toHaveText(actors.userName("alice"))
  await expect(cleanTab.getByTestId(tid.userSettingsOpen)).toBeVisible()

  await attachQa(testInfo, "modern-two-build-hidden-clean-vs-dirty-attachment", {
    releaseRequirement: "N must be a build containing this fix (alook-web-build alone also exists on earlier pre-fix builds); distinguishes fixed->next from old->fixed.",
    fromBuildId: from.mainBuildId,
    toBuildId: to.mainBuildId,
    beforeWorker: { sha256: beforeIdentity.sha256, versionId: beforeIdentity.versionId, probe: beforeProbe },
    afterWorker: { sha256: afterIdentity.sha256, versionId: afterIdentity.versionId, probe: afterProbe },
    cleanTabBuild: await cleanTab.locator('meta[name="alook-web-build"]').getAttribute("content"),
    dirtyTabBuild: await dirtyTab.locator('meta[name="alook-web-build"]').getAttribute("content"),
  })
  await cleanTab.close()
  await phase.close()
})

const webBuild = (page: Page) => page.locator('meta[name="alook-web-build"]')

function probeWorkerVersion(page: Page) {
  return page.evaluate(() => new Promise<{ schemaVersion: number; buildId?: string } | null>(resolve => {
    const controller = navigator.serviceWorker.controller
    if (!controller) { resolve(null); return }
    const channel = new MessageChannel()
    const timer = setTimeout(() => finish(null), 1500)
    const finish = (value: { schemaVersion: number; buildId?: string } | null) => {
      clearTimeout(timer)
      channel.port1.close()
      channel.port2.close()
      resolve(value)
    }
    channel.port1.onmessage = event => finish(event.data)
    controller.postMessage({ type: "alook:worker-version" }, [channel.port2])
  }))
}

function probeActiveWorkerVersion(page: Page) {
  return page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration("/")
    const active = registration?.active
    if (!active || active.state !== "activated" || registration.installing || registration.waiting) return null
    return await new Promise<{ schemaVersion: number; buildId?: string } | null>(resolve => {
      const channel = new MessageChannel()
      const timer = setTimeout(() => finish(null), 1500)
      const finish = (value: { schemaVersion: number; buildId?: string } | null) => {
        clearTimeout(timer)
        channel.port1.close()
        channel.port2.close()
        resolve(value)
      }
      channel.port1.onmessage = event => finish(event.data)
      active.postMessage({ type: "alook:worker-version" }, [channel.port2])
    })
  })
}

type IngressFaultSpec = {
  id: string
  schemaBump426?: { method: string; pathname: string; schemaVersion: number; buildId: string; contractHeader: string }
  upgradeDelayMs?: number
  observePrefixes?: string[]
}

type IngressFaultReceipt = {
  id: string | null
  returned426: number
  returnedBumpedVersion: number
  slowUpgradeNavigations: number
  slowUpgradeDelayMs: number
  observedHits: string[]
}

function trackPageErrors(page: Page): string[] {
  const errors: string[] = []
  const webkitUnloadCancel = new RegExp(
    "localhost:\\d+\\/(?:sw\\.js|version\\.json|api\\/auth\\/get-session|"
    + "api\\/community\\/|api\\/privacy\\/analytics-consent|api\\/public\\/spotlights)"
    + ".* due to access control checks\\.$",
    "i",
  )
  page.on("pageerror", error => {
    const message = error instanceof Error ? error.message : String(error)
    if (!webkitUnloadCancel.test(message)) errors.push(message)
  })
  return errors
}

function ownIngressFaults(resources: CaseResources) {
  const controlDir = requiredQaManifest().controlDirectory
  const faultsPath = resolve(controlDir, "faults.json")
  const receiptPath = resolve(controlDir, "fault-receipt.json")
  const clear = () => {
    rmSync(faultsPath, { force: true })
    rmSync(receiptPath, { force: true })
  }
  clear()
  const owner = resources.own({}, async () => { clear() })
  return {
    set: (spec: IngressFaultSpec) => {
      rmSync(receiptPath, { force: true })
      const tmp = `${faultsPath}.${process.pid}.tmp`
      writeFileSync(tmp, `${JSON.stringify(spec)}\n`, { mode: 0o600 })
      renameSync(tmp, faultsPath)
    },
    readReceipt: (): IngressFaultReceipt | null => (
      existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, "utf8")) as IngressFaultReceipt : null
    ),
    clear,
    close: owner.close,
  }
}

async function precachedShellPaths(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const found: string[] = []
    for (const name of await caches.keys()) {
      const cache = await caches.open(name)
      for (const req of await cache.keys()) {
        const pathname = new URL(req.url).pathname
        if (pathname.startsWith("/community-shell/")) found.push(pathname)
      }
    }
    return [...new Set(found)]
  })
}

async function verifyPostUpgradeHomeAndCacheFirst(input: {
  page: Page
  context: BrowserContext
  channelUrl: string
  toBuildId: string
  faults: ReturnType<typeof ownIngressFaults>
  faultPrefix: string
  expectNoTryAgain: (page: Page) => Promise<void>
  pageErrors: string[]
}) {
  const { page, context, channelUrl, toBuildId, faults, faultPrefix, expectNoTryAgain, pageErrors } = input
  const channelPathname = new URL(channelUrl).pathname
  const homeResponse = await page.goto(`${WEB_URL}/`, { waitUntil: "domcontentloaded" })
  expect(homeResponse?.status()).toBe(200)
  await expect(page.locator("h1").first()).toBeVisible({ timeout: 15_000 })

  faults.set({ id: `${faultPrefix}-warm-revisit-${Date.now()}`, observePrefixes: [channelPathname, "/community-shell/"] })
  const revisit = await page.goto(channelUrl, { waitUntil: "domcontentloaded" })
  const warmRevisitNetworkHits = faults.readReceipt()?.observedHits ?? []
  faults.clear()
  expect(revisit?.status()).toBe(200)
  if (context.browser()?.browserType().name() === "chromium") {
    expect(revisit?.fromServiceWorker()).toBe(true)
  }
  expect(warmRevisitNetworkHits).toEqual([])
  await expect(webBuild(page)).toHaveAttribute("content", toBuildId)
  await expect(composerEditable(page)).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId(tid.businessSchemaUpdate)).toHaveCount(0)
  expect(await probeWorkerVersion(page)).toEqual({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: toBuildId })
  await expectNoTryAgain(page)
  expect(pageErrors).toEqual([])
  return warmRevisitNetworkHits
}

async function openPersistentWebKitUser(browser: Browser, actors: CaseActors, resources: CaseResources): Promise<{ page: Page; context: BrowserContext }> {
  const profileDir = mkdtempSync(resolve(tmpdir(), "alook-update-webkit-"))
  const context = await browser.browserType().launchPersistentContext(profileDir, { ...devices["iPhone 14"] })
  resources.own({ context, profileDir }, async ({ context: ownedContext, profileDir: dir }) => {
    try { await ownedContext.close() } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  const cookies = actors.sessionCookie("alice").split(";").map(part => part.trim()).filter(Boolean).map(part => {
    const eq = part.indexOf("=")
    return { name: part.slice(0, eq), value: part.slice(eq + 1), url: WEB_URL }
  })
  await context.addCookies(cookies)
  await context.addInitScript(
    ({ webDismissalKey, desktopCompletedKey }: { webDismissalKey: string; desktopCompletedKey: string }) => {
      try {
        localStorage.setItem(webDismissalKey, "1")
        localStorage.setItem(desktopCompletedKey, "1")
      } catch {}
    },
    {
      webDismissalKey: webDesktopDownloadPromptDismissedKey(actors.userId("alice")),
      desktopCompletedKey: desktopOnboardingCompletedKey(actors.userId("alice")),
    },
  )
  const page = context.pages()[0] ?? await context.newPage()
  return { page, context }
}

async function updateGateCase(
  caseActors: (roles: ["alice"]) => Promise<CaseActors>,
  caseResources: CaseResources,
  testInfo: TestInfo,
  initialRelease: "N" | "Nplus1" | "PrevRelease" = "N",
  browser?: Browser,
) {
  const phase = createQaPhaseOwner(caseResources, testInfo)
  await phase.switchTo(initialRelease)
  const releases = requiredQaManifest().releases as Record<
    "N" | "Nplus1" | "PrevRelease",
    { mainBuildId: string; swSha256: string; tag?: string; schemaVersion?: number }
  >
  const { N: from, Nplus1: to, PrevRelease: prev } = releases
  const initial = releases[initialRelease]
  if (!initial) throw new Error(`Missing release ${initialRelease} in QA manifest`)
  const actors = await caseActors(["alice"])
  const serverId = await actors.seed.seedServer("alice", `update-gate-${Date.now()}`)
  const channels = [await actors.seed.seedChannel("alice", serverId, "draft"), await actors.seed.seedChannel("alice", serverId, "view")]
  const channelUrl = (index: 0 | 1) => `${WEB_URL}/c/channels/${serverId}/${channels[index]}`
  const open = async (natural: boolean, options: { waitForWsAuth?: boolean } = {}) => {
    const { page, context } = natural
      ? await actors.asNaturalUser("alice", { width: 1280, height: 900 })
      : browser?.browserType().name() === "webkit"
        ? await openPersistentWebKitUser(browser, actors, caseResources)
        : await actors.asUser("alice")
    await context.addInitScript(() => new MutationObserver(() => {
      const text = document.body?.innerText ?? ""
      if (text.includes("Try again")) sessionStorage.setItem("update-gate:try-again", "seen")
      if (text.includes("Couldn't finish updating")) sessionStorage.setItem("update-gate:failed-overlay", "seen")
    }).observe(document, { childList: true, subtree: true, characterData: true }))
    await proxyCommunityWebSockets(context)
    if (options.waitForWsAuth === false) {
      await page.goto(channelUrl(0), { waitUntil: "domcontentloaded" })
    } else {
      await gotoAfterUserWsAuth(page, channelUrl(0))
    }
    await rootWorker(page)
    await expect(webBuild(page)).toHaveAttribute("content", initial.mainBuildId)
    return { page, context }
  }
  const expectNoTryAgain = async (page: Page) => expect(await page.evaluate(() => ({
    tryAgain: sessionStorage.getItem("update-gate:try-again"),
    failedOverlay: sessionStorage.getItem("update-gate:failed-overlay"),
  }))).toEqual({ tryAgain: null, failedOverlay: null })
  const draftKey = `c-composer-draft:${actors.userId("alice")}:${serverId}/${channels[0]}`
  return { phase, from, to, prev, channels, channelUrl, draftKey, open, expectNoTryAgain }
}

test("@update-gate warm open stays 0ms Cache-First, and hidden plus cold N tabs land on Nplus1 with the leftover draft byte-identical", async ({ caseActors, caseResources }, testInfo) => {
  const gate = await updateGateCase(caseActors, caseResources, testInfo)
  const { page, context } = await gate.open(true)
  let warmInFlight = 0
  let lastWarmAssetAt = Date.now()
  const isStaticPath = (url: string) => {
    try { return /^\/(?:_next\/static|community-shell)\//.test(new URL(url).pathname) } catch { return false }
  }
  const onWarmReq = (request: Request) => {
    if (!isStaticPath(request.url())) return
    warmInFlight += 1
    lastWarmAssetAt = Date.now()
  }
  const onWarmDone = (request: Request) => {
    if (!isStaticPath(request.url())) return
    warmInFlight = Math.max(0, warmInFlight - 1)
    lastWarmAssetAt = Date.now()
  }
  context.on("request", onWarmReq)
  context.on("requestfinished", onWarmDone)
  context.on("requestfailed", onWarmDone)
  try {
    await page.goto(gate.channelUrl(0), { waitUntil: "load" })
    await expect(composerEditable(page)).toBeVisible({ timeout: 15_000 })
    await expect.poll(async () => {
      if (warmInFlight > 0 || Date.now() - lastWarmAssetAt < 500) return ["warming"]
      return page.evaluate(async () => {
        const urls = new Set(
          performance.getEntriesByType("resource")
            .map(entry => entry.name)
            .filter(url => /^\/(?:_next\/static|community-shell)\//.test(new URL(url).pathname)),
        )
        const missing: string[] = []
        for (const url of urls) {
          if (!(await caches.match(url, { ignoreSearch: true }))) missing.push(url)
        }
        return missing
      })
    }, { timeout: 15_000 }).toEqual([])
  } finally {
    context.off("request", onWarmReq)
    context.off("requestfinished", onWarmDone)
    context.off("requestfailed", onWarmDone)
  }
  const requests: Array<{ request: Request; beforeDcl: boolean }> = []
  let domContentLoaded = false
  const onRequest = (request: Request) => { requests.push({ request, beforeDcl: !domContentLoaded }) }
  context.on("request", onRequest)
  page.once("domcontentloaded", () => { domContentLoaded = true })
  const warm = await page.goto(gate.channelUrl(0), { waitUntil: "domcontentloaded" })
  context.off("request", onRequest)
  expect(warm?.fromServiceWorker()).toBe(true)
  const warmNetwork: string[] = []
  for (const { request, beforeDcl } of requests) {
    if (!beforeDcl || (request.url() !== gate.channelUrl(0) && !/^\/(?:_next\/static|community-shell)\//.test(new URL(request.url()).pathname))) continue
    if (request.serviceWorker() || !(await request.response())?.fromServiceWorker()) warmNetwork.push(request.url())
  }
  expect(warmNetwork).toEqual([])
  const warmTiming = await page.evaluate(() => (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming).domContentLoadedEventEnd)

  const editable = composerEditable(page)
  await editable.click()
  await page.keyboard.type("leftover draft across deploy")
  const readDraft = (target: Page) => target.evaluate(key => localStorage.getItem(key), gate.draftKey)
  await expect.poll(() => readDraft(page)).toContain("leftover draft across deploy")
  await page.goto(gate.channelUrl(1))
  await expect(composerEditable(page)).toBeVisible({ timeout: 15_000 })
  const draft = await readDraft(page)
  const cold = await context.newPage()
  await cold.goto("about:blank")
  await cold.bringToFront()
  await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe("hidden")
  await gate.phase.switchTo("Nplus1")
  const isAutoReloadRaceError = (error: unknown) => /Execution context was destroyed|Cannot find context|Real update requires an existing active root registration/i.test(String(error))
  await updateRoot(page).catch(error => { if (!isAutoReloadRaceError(error)) throw error })
  const settledWorkerBuild = () => page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration("/")
    const active = registration?.active
    if (!active || active.state !== "activated" || registration.installing || registration.waiting) {
      return `pending:active=${active?.state ?? "none"},installing=${registration?.installing?.state ?? "none"},waiting=${registration?.waiting?.state ?? "none"}`
    }
    const channel = new MessageChannel()
    return new Promise<string | null>(resolve => {
      setTimeout(() => resolve("timeout:worker-version"), 1_000)
      channel.port1.onmessage = event => resolve(event.data?.buildId ?? null)
      active.postMessage({ type: "alook:worker-version" }, [channel.port2])
    })
  }).catch(error => {
    if (!isAutoReloadRaceError(error)) throw error
    return "race:reloading"
  })
  await expect.poll(settledWorkerBuild, { timeout: 15_000 }).toBe(gate.to.mainBuildId)

  await cold.goto(gate.channelUrl(0))
  await expect(webBuild(cold)).toHaveAttribute("content", gate.to.mainBuildId, { timeout: 15_000 })
  await expect(composerEditable(cold)).toContainText("leftover draft across deploy")
  await page.bringToFront()
  await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe("visible")
  await expect(webBuild(page)).toHaveAttribute("content", gate.to.mainBuildId, { timeout: 15_000 })
  expect(await readDraft(page)).toBe(draft)
  expect(await readDraft(cold)).toBe(draft)
  await gate.expectNoTryAgain(page)
  await gate.expectNoTryAgain(cold)
  await attachQa(testInfo, "update-gate-instant-open-and-resume", { warmTiming, warmNetwork, draftSha256: createHash("sha256").update(draft!).digest("hex"), from: gate.from.mainBuildId, to: gate.to.mainBuildId })
  await gate.phase.close()
})

test("@update-gate explicit reload lands on Nplus1 in one navigation", async ({ caseActors, caseResources }, testInfo) => {
  const gate = await updateGateCase(caseActors, caseResources, testInfo)
  const { page } = await gate.open(false)
  await gate.phase.switchTo("Nplus1")
  let mainFrameNavigations = 0
  page.on("request", request => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) mainFrameNavigations += 1 })
  await page.reload()
  expect(await page.evaluate(() => document.querySelector('meta[name="alook-web-build"]')?.getAttribute("content"))).toBe(gate.to.mainBuildId)
  await expect(page.getByTestId(tid.userSettingsOpen)).toBeVisible()
  expect(await page.evaluate(() => [location.href, (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming).type])).toEqual([gate.channelUrl(0), "reload"])
  expect(mainFrameNavigations).toBe(1)
  await gate.expectNoTryAgain(page)
  await gate.phase.close()
})

test("@update-gate a deleted N lazy chunk recovers onto Nplus1 automatically with zero clicks and no Try again dead-end", async ({ caseActors, caseResources }, testInfo) => {
  const gate = await updateGateCase(caseActors, caseResources, testInfo)
  const { page, context } = await gate.open(false)
  await gate.phase.switchTo("Nplus1")
  const missingChunks: string[] = []
  context.on("response", response => { if (response.status() === 404 && new URL(response.url()).pathname.startsWith("/_next/static/chunks/")) missingChunks.push(response.url()) })
  await page.getByTestId(tid.userSettingsOpen).click()
  await expect(webBuild(page)).toHaveAttribute("content", gate.to.mainBuildId, { timeout: 20_000 })
  await page.getByTestId(tid.userSettingsOpen).click()
  await expect(page.getByTestId(tid.settingsTab("advanced"))).toBeVisible()
  expect(missingChunks.length).toBeGreaterThan(0)
  await gate.expectNoTryAgain(page)
  await attachQa(testInfo, "update-gate-stale-lazy-chunk", { missingChunks })
  await gate.phase.close()
})

test("@update-gate offline update and chunk attempt preserves usable page and draft without reload loops and recovers once back online", async ({ caseActors, caseResources }, testInfo) => {
  const gate = await updateGateCase(caseActors, caseResources, testInfo)
  const { page, context } = await gate.open(false)
  const draftText = "draft keeps the page from auto-updating"
  await composerEditable(page).click()
  await page.keyboard.type(draftText)
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), gate.draftKey)).toContain(draftText)
  const persistedDraft = await page.evaluate(key => localStorage.getItem(key), gate.draftKey)

  await gate.phase.switchTo("Nplus1")
  await context.setOffline(true)
  let offlineNavigations = 0
  const onNav = (frame: unknown) => { if (frame === page.mainFrame()) offlineNavigations += 1 }
  page.on("framenavigated", onNav)
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"))
    window.dispatchEvent(new Event("pageshow"))
  })
  await page.waitForTimeout(1_500)
  page.off("framenavigated", onNav)

  expect(offlineNavigations).toBe(0)
  await expect(page.getByTestId(tid.daemonUpdateBadge)).toHaveCount(0)
  await expect(webBuild(page)).toHaveAttribute("content", gate.from.mainBuildId)
  await expect(composerEditable(page)).toContainText(draftText)

  // Back online: switching to another channel makes the document clean and recovers smoothly onto Nplus1 with draft preserved
  await context.setOffline(false)
  await page.goto(gate.channelUrl(1))
  await expect(composerEditable(page)).toBeVisible({ timeout: 15_000 })
  await page.evaluate(() => {
    window.dispatchEvent(new Event("pageshow"))
    window.dispatchEvent(new Event("online"))
  })
  await expect(webBuild(page)).toHaveAttribute("content", gate.to.mainBuildId, { timeout: 20_000 })
  await rootWorker(page)
  await expect.poll(() => probeWorkerVersion(page), { timeout: 15_000 }).toEqual({
    schemaVersion: BUSINESS_SCHEMA_VERSION,
    buildId: gate.to.mainBuildId,
  })
  await gotoAfterUserWsAuth(page, gate.channelUrl(0))
  await expect(composerEditable(page)).toBeVisible({ timeout: 15_000 })
  await expect(composerEditable(page)).toContainText(draftText, { timeout: 15_000 })
  expect(await page.evaluate(key => localStorage.getItem(key), gate.draftKey)).toBe(persistedDraft)
  await gate.expectNoTryAgain(page)
  await gate.phase.close()
})

test("@update-gate @update-webkit 426 schema bump with unregister failure and 2.5s slow network upgrades cleanly onto Nplus1 and preserves home and cache-first /c", async ({ browser, caseActors, caseResources }, testInfo) => {
  const gate = await updateGateCase(caseActors, caseResources, testInfo, "N", browser)
  const faults = ownIngressFaults(caseResources)
  const nextSchemaVersion = BUSINESS_SCHEMA_VERSION + 1
  const messagesPathname = `/api/community/channels/${gate.channels[0]}/messages`
  const nextShellPath = releaseAssets("Nplus1").find(asset => asset.url.startsWith("/community-shell/"))?.url
  expect(nextShellPath).toBeTruthy()

  const { page, context } = await gate.open(false)
  const pageErrors = trackPageErrors(page)
  await expect(composerEditable(page)).toBeVisible({ timeout: 15_000 })
  expect(await probeWorkerVersion(page)).toEqual({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: gate.from.mainBuildId })

  await page.evaluate(() => {
    Reflect.set(window, "__alookQaUnregisterCalls", 0)
    Object.defineProperty(ServiceWorkerRegistration.prototype, "unregister", {
      configurable: true,
      writable: true,
      value: async function () {
        Reflect.set(window, "__alookQaUnregisterCalls", Number(Reflect.get(window, "__alookQaUnregisterCalls") ?? 0) + 1)
        return false
      },
    })
  })

  await gate.phase.switchTo("Nplus1")
  faults.set({
    id: `426-upgrade-${Date.now()}`,
    schemaBump426: {
      method: "POST",
      pathname: messagesPathname,
      schemaVersion: nextSchemaVersion,
      buildId: gate.to.mainBuildId,
      contractHeader: COMMUNITY_CONTRACT_HEADER,
    },
    upgradeDelayMs: 2_500,
  })

  await sendMessage(page, "trigger 426 schema upgrade")

  await expect(webBuild(page)).toHaveAttribute("content", gate.to.mainBuildId, { timeout: 30_000 })
  const upgradeReceipt = faults.readReceipt()
  expect(upgradeReceipt?.returned426).toBeGreaterThanOrEqual(1)
  expect(upgradeReceipt?.returnedBumpedVersion).toBeGreaterThanOrEqual(1)
  expect(upgradeReceipt?.slowUpgradeNavigations).toBeGreaterThanOrEqual(1)
  expect(upgradeReceipt?.slowUpgradeDelayMs).toBeGreaterThanOrEqual(2_400)
  await expect(composerEditable(page)).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId(tid.businessSchemaUpdate)).toHaveCount(0)
  await gate.expectNoTryAgain(page)

  await expect.poll(() => probeActiveWorkerVersion(page), { timeout: 20_000 }).toEqual({
    schemaVersion: BUSINESS_SCHEMA_VERSION,
    buildId: gate.to.mainBuildId,
  })
  await expect.poll(() => precachedShellPaths(page), { timeout: 15_000 }).toContain(nextShellPath!)

  const warmRevisitNetworkHits = await verifyPostUpgradeHomeAndCacheFirst({
    page,
    context,
    channelUrl: gate.channelUrl(0),
    toBuildId: gate.to.mainBuildId,
    faults,
    faultPrefix: "426",
    expectNoTryAgain: gate.expectNoTryAgain,
    pageErrors,
  })

  await attachQa(testInfo, "update-gate-426-unregister-slow-network", {
    browser: context.browser()?.browserType().name() ?? "unknown",
    viewport: page.viewportSize(),
    from: gate.from.mainBuildId,
    to: gate.to.mainBuildId,
    upgradeReceipt,
    warmRevisitNetworkHits,
  })
  await faults.close()
  await gate.phase.close()
})

test("@update-gate @update-webkit compiled out/sw.js honors legacy v0.1.102 alook:current-document wire protocol", async ({ browser, caseActors, caseResources }, testInfo) => {
  const gate = await updateGateCase(caseActors, caseResources, testInfo, "Nplus1", browser)
  const { page, context } = await gate.open(false)
  const pageErrors = trackPageErrors(page)
  await expect(composerEditable(page)).toBeVisible({ timeout: 15_000 })
  expect(await probeWorkerVersion(page)).toEqual({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: gate.to.mainBuildId })

  const mismatchedReply = await page.evaluate(nextVersion => new Promise<{ navigating?: boolean } | null>(resolve => {
    const controller = navigator.serviceWorker.controller
    if (!controller) { resolve(null); return }
    const channel = new MessageChannel()
    const timer = setTimeout(() => finish(null), 1500)
    const finish = (value: { navigating?: boolean } | null) => {
      clearTimeout(timer)
      channel.port1.close()
      channel.port2.close()
      resolve(value)
    }
    channel.port1.onmessage = event => finish(event.data)
    controller.postMessage({ type: "alook:current-document", schemaVersion: nextVersion, explicitRetry: true }, [channel.port2])
  }), BUSINESS_SCHEMA_VERSION + 1)
  expect(mismatchedReply).toEqual({ navigating: false })

  const expectedMarker = `${BUSINESS_SCHEMA_VERSION}:${gate.to.mainBuildId}`
  const navigated = page.waitForEvent("framenavigated", {
    predicate: frame => frame === page.mainFrame(),
    timeout: 15_000,
  })
  const observedUrls: string[] = []
  page.on("framenavigated", frame => {
    if (frame === page.mainFrame()) observedUrls.push(frame.url())
  })
  const requestUrls: string[] = []
  context.on("request", request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) requestUrls.push(request.url())
  })

  const replyPromise = page.evaluate(({ schemaVersion, buildId }) => new Promise<{ navigating?: boolean } | null>(resolve => {
    const controller = navigator.serviceWorker.controller
    if (!controller) { resolve(null); return }
    const channel = new MessageChannel()
    const timer = setTimeout(() => finish(null), 5000)
    const finish = (value: { navigating?: boolean } | null) => {
      clearTimeout(timer)
      channel.port1.close()
      channel.port2.close()
      resolve(value)
    }
    channel.port1.onmessage = event => {
      try { sessionStorage.setItem("update-gate:legacy-sw-reply", JSON.stringify(event.data)) } catch {}
      finish(event.data)
    }
    controller.postMessage(
      { type: "alook:current-document", schemaVersion, buildId, explicitRetry: true },
      [channel.port2],
    )
  }), { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: gate.to.mainBuildId }).catch(error => {
    if (/Execution context was destroyed|Cannot find context/i.test(String(error))) return "navigated-before-reply" as const
    throw error
  })

  const [reply] = await Promise.all([replyPromise, navigated])
  await expect(webBuild(page)).toHaveAttribute("content", gate.to.mainBuildId, { timeout: 15_000 })
  await expect(composerEditable(page)).toBeVisible({ timeout: 15_000 })
  const persistedReply = await page.evaluate(() => sessionStorage.getItem("update-gate:legacy-sw-reply"))
  const parsedReply = persistedReply ? JSON.parse(persistedReply) as { navigating?: boolean } : reply
  expect(
    parsedReply === "navigated-before-reply" || (typeof parsedReply === "object" && parsedReply?.navigating === true),
    `Expected { navigating: true } or live client.navigate() teardown, got ${JSON.stringify(parsedReply)}`,
  ).toBe(true)
  expect([...observedUrls, ...requestUrls].some(url => new URL(url).searchParams.get("__alook_schema_update") === expectedMarker)).toBe(true)
  await expect(page.getByTestId(tid.businessSchemaUpdate)).toHaveCount(0)
  await gate.expectNoTryAgain(page)
  expect(pageErrors).toEqual([])

  await attachQa(testInfo, "update-gate-legacy-current-document", {
    browser: context.browser()?.browserType().name() ?? "unknown",
    viewport: page.viewportSize(),
    to: gate.to.mainBuildId,
    mismatchedReply,
    reply,
    persistedReply,
    observedUrls,
    requestUrls,
  })
  await gate.phase.close()
})

test("@update-gate @update-webkit real previous published release upgrades cleanly onto Nplus1 under 2.5s slow network with session, draft, home, and cache-first /c intact", async ({ browser, caseActors, caseResources }, testInfo) => {
  const gate = await updateGateCase(caseActors, caseResources, testInfo, "PrevRelease", browser)
  const faults = ownIngressFaults(caseResources)
  expect(gate.prev).toBeTruthy()
  expect(gate.prev.mainBuildId).not.toBe(gate.to.mainBuildId)
  const sameSchema = (gate.prev.schemaVersion ?? BUSINESS_SCHEMA_VERSION) === BUSINESS_SCHEMA_VERSION
  const nextShellPath = releaseAssets("Nplus1").find(asset => asset.url.startsWith("/community-shell/"))?.url
  expect(nextShellPath).toBeTruthy()
  const channelPathname = new URL(gate.channelUrl(0)).pathname

  const { page, context } = await gate.open(false, { waitForWsAuth: sameSchema })
  const pageErrors = trackPageErrors(page)

  const beforeWorker = await probeWorkerVersion(page)
  expect(beforeWorker).toEqual({
    schemaVersion: gate.prev.schemaVersion ?? BUSINESS_SCHEMA_VERSION,
    buildId: gate.prev.mainBuildId,
  })

  const draftText = "prev-release upgrade draft"
  let persistedDraft: string | null = null
  if (sameSchema) {
    const editable = composerEditable(page)
    await expect(editable).toBeVisible({ timeout: 15_000 })
    await editable.click()
    await page.keyboard.type(draftText)
    await editable.evaluate(el => (el as HTMLElement).blur())
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("contenteditable") ?? null)).not.toBe("true")
    await expect.poll(() => page.evaluate(key => localStorage.getItem(key), gate.draftKey)).toContain(draftText)
    persistedDraft = await page.evaluate(key => localStorage.getItem(key), gate.draftKey)
  } else {
    persistedDraft = JSON.stringify({ text: draftText })
    await page.evaluate(({ key, value }) => localStorage.setItem(key, value), { key: gate.draftKey, value: persistedDraft })
  }

  faults.set({
    id: `prev-release-upgrade-${Date.now()}`,
    upgradeDelayMs: 2_500,
  })
  await gate.phase.switchTo("Nplus1")

  let navigatedFromMobileRail = false
  if (sameSchema) {
    const isMobileViewport = (page.viewportSize()?.width ?? 1280) < 768
    if (isMobileViewport) {
      await page.getByRole("banner").getByRole("button", { name: "Back" }).click()
      navigatedFromMobileRail = true
    }
    const onTargetBuild = () => webBuild(page).getAttribute("content").catch(() => null).then(id => id === gate.to.mainBuildId)
    const badge = page.getByTestId(tid.daemonUpdateBadge)
    // Dual-era PrevRelease handling: legacy <= v0.1.113 shows AppUpdatePanel via daemonUpdateBadge;
    // Phase 2 PrevRelease removed AppUpdatePanel and auto-switches cleanly on reopen/reload while preserving persisted drafts.
    let sawLegacyBadge = false
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline) {
      if (await onTargetBuild()) break
      await page.evaluate(() => window.dispatchEvent(new Event("focus"))).catch(() => {})
      if (await badge.isVisible().catch(() => false)) {
        sawLegacyBadge = true
        break
      }
      await page.waitForTimeout(250)
    }
    if (sawLegacyBadge && !(await onTargetBuild())) {
      await badge.click({ timeout: 10_000 }).catch(async error => {
        if (!(await onTargetBuild())) throw error
      })
      if (!(await onTargetBuild())) {
        await page.getByTestId(tid.serverRailDaemonUpdatePopover).getByRole("button", { name: "Reload", exact: true }).click({ timeout: 10_000 }).catch(async error => {
          if (!(await onTargetBuild())) throw error
        })
      }
    } else if (!(await onTargetBuild())) {
      await page.evaluate(() => {
        window.dispatchEvent(new Event("pagehide"))
        window.dispatchEvent(new Event("pageshow"))
        window.dispatchEvent(new Event("online"))
      }).catch(() => {})
    }
  } else {
    await page.evaluate(() => window.dispatchEvent(new Event("focus")))
  }

  await expect(webBuild(page)).toHaveAttribute("content", gate.to.mainBuildId, { timeout: 30_000 })
  const upgradeReceipt = faults.readReceipt()
  expect(upgradeReceipt?.slowUpgradeNavigations).toBeGreaterThanOrEqual(1)
  expect(upgradeReceipt?.slowUpgradeDelayMs).toBeGreaterThanOrEqual(2_400)
  await expect(page.getByTestId(tid.businessSchemaUpdate)).toHaveCount(0)
  await gate.expectNoTryAgain(page)

  await expect.poll(() => probeActiveWorkerVersion(page), { timeout: 20_000 }).toEqual({
    schemaVersion: BUSINESS_SCHEMA_VERSION,
    buildId: gate.to.mainBuildId,
  })
  await expect.poll(() => precachedShellPaths(page), { timeout: 15_000 }).toContain(nextShellPath!)

  if (navigatedFromMobileRail || new URL(page.url()).pathname !== channelPathname) {
    await page.goto(gate.channelUrl(0), { waitUntil: "domcontentloaded" })
  }
  await expect(composerEditable(page)).toBeVisible({ timeout: 15_000 })
  if (sameSchema) {
    await expect(composerEditable(page)).toContainText(draftText)
  }
  expect(await page.evaluate(key => localStorage.getItem(key), gate.draftKey)).toBe(persistedDraft)

  const warmRevisitNetworkHits = await verifyPostUpgradeHomeAndCacheFirst({
    page,
    context,
    channelUrl: gate.channelUrl(0),
    toBuildId: gate.to.mainBuildId,
    faults,
    faultPrefix: "prev-release",
    expectNoTryAgain: gate.expectNoTryAgain,
    pageErrors,
  })

  await attachQa(testInfo, "update-gate-prev-release-to-head", {
    browser: context.browser()?.browserType().name() ?? "unknown",
    viewport: page.viewportSize(),
    prevTag: gate.prev.tag ?? "unknown",
    prevSchemaVersion: gate.prev.schemaVersion ?? null,
    from: gate.prev.mainBuildId,
    to: gate.to.mainBuildId,
    upgradeReceipt,
    warmRevisitNetworkHits,
  })
  await faults.close()
  await gate.phase.close()
})

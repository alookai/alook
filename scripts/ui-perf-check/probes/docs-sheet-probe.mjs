import { settleFrames } from '../lib.mjs'
import { PERF_DOC_TARGET_BYTES } from './dataset-seeder.mjs'
import { waitForPainted, withAlookCdpTrace } from './shell-and-channel-probes.mjs'

function round2(n) {
  return Math.round(n * 100) / 100
}

export const DOCS_SHEET_BUDGET = {
  maxOpenToPaintMs: 260,
  maxCoverRequests: 0,
  maxIframeCount: 0,
  maxTiptapReadChunks: 0,
  maxMicromarkReadChunks: 0,
}

export function analyzeDocsSheetProbe({
  docBytes = 0,
  openToPaintMs = 0,
  sheetMountMs = 0,
  readerDomMs = 0,
  coverRequests = [],
  iframeCount = 0,
  tiptapReadChunks = [],
  micromarkReadChunks = [],
  budget = DOCS_SHEET_BUDGET,
}) {
  const hazards = []
  if (openToPaintMs > budget.maxOpenToPaintMs) {
    hazards.push({
      ruleId: 'runtime-docs-open-budget',
      category: 'docs-latency',
      severity: 'error',
      surface: 'docs_sheet',
      reason: `Opening ${Math.round(docBytes / 1024)}KB Doc took ${round2(openToPaintMs)}ms to paint (budget: ≤ ${budget.maxOpenToPaintMs}ms; sheet=${round2(sheetMountMs)}ms, dom=${round2(readerDomMs)}ms).`,
    })
  }
  if (coverRequests.length > budget.maxCoverRequests) {
    hazards.push({
      ruleId: 'runtime-docs-cover-fetch',
      category: 'docs-isolation',
      severity: 'error',
      surface: 'docs_sheet',
      reason: `Docs card/sheet fired ${coverRequests.length} /cover request(s) (${coverRequests[0]}), expected ${budget.maxCoverRequests}.`,
    })
  }
  if (iframeCount > budget.maxIframeCount) {
    hazards.push({
      ruleId: 'runtime-docs-read-iframe',
      category: 'docs-isolation',
      severity: 'error',
      surface: 'docs_sheet',
      reason: `Docs Read mode mounted ${iframeCount} iframe(s), expected ${budget.maxIframeCount}.`,
    })
  }
  if (tiptapReadChunks.length > budget.maxTiptapReadChunks) {
    hazards.push({
      ruleId: 'runtime-docs-read-tiptap-leak',
      category: 'docs-isolation',
      severity: 'error',
      surface: 'docs_sheet',
      reason: `Docs Read mode eagerly loaded ${tiptapReadChunks.length} Tiptap/ProseMirror chunk(s) (${tiptapReadChunks[0]}), expected ${budget.maxTiptapReadChunks}.`,
    })
  }
  if (micromarkReadChunks.length > budget.maxMicromarkReadChunks) {
    hazards.push({
      ruleId: 'runtime-docs-read-micromark-leak',
      category: 'docs-isolation',
      severity: 'error',
      surface: 'docs_sheet',
      reason: `Docs Read mode loaded ${micromarkReadChunks.length} browser-side micromark/remark parser chunk(s) (${micromarkReadChunks[0]}), expected ${budget.maxMicromarkReadChunks}.`,
    })
  }

  return {
    surface: 'docs_sheet',
    docBytes,
    openToPaintMs: round2(openToPaintMs),
    sheetMountMs: round2(sheetMountMs),
    readerDomMs: round2(readerDomMs),
    coverRequestCount: coverRequests.length,
    iframeCount,
    tiptapReadChunkCount: tiptapReadChunks.length,
    micromarkReadChunkCount: micromarkReadChunks.length,
    budget,
    hazards,
  }
}

export async function runDocsSheetProbe({
  page,
  cdp,
  dataset,
  coveredSurfaces,
  scenarioTraces,
  waitForPaintedFn = waitForPainted,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
}) {
  const docsCh = dataset?.serverA?.docsCh
  const docsPageId = dataset?.serverA?.docsPageId
  if (!docsCh || !docsPageId) return null

  const docsRow = page.locator(`[data-testid="community-channel-row-${docsCh}"]`).first()
  const largeRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.largeCh}"]`).first()
  if (!(await docsRow.count())) return null

  const coverRequests = []
  const tiptapReadChunks = []
  const micromarkReadChunks = []
  const pendingReads = []

  const onRequest = (req) => {
    const url = req.url()
    if (url.includes(`/api/community/pages/${docsPageId}/cover`) || url.includes('/cover')) {
      coverRequests.push(url)
    }
  }
  const onResponse = (res) => {
    const url = res.url()
    if (!url.endsWith('.js') || res.status() !== 200) return
    pendingReads.push(
      res.text().then((body) => {
        if (body.includes('ProseMirror')) tiptapReadChunks.push(url)
        if (body.includes('subtokenize') || body.includes('mdast-util-from-markdown')) {
          micromarkReadChunks.push(url)
        }
      }).catch(() => {}),
    )
  }

  page.on?.('request', onRequest)
  page.on?.('response', onResponse)

  const readerLoc = page.locator('[data-testid="community-doc-reader"]').first()
  const sheetLoc = page.locator('[data-testid="community-open-artifact-sheet"]').first()
  const ensureClosed = async () => {
    if (await sheetLoc.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape')
      await sheetLoc.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
      await settleFramesFn(page, 2)
    }
  }

  let docsSheetProbe = null
  try {
    await docsRow.click()
    const cardLoc = page.locator(`[data-testid="community-open-artifact-card-${docsPageId}"]`).first()
    await cardLoc.waitFor({ state: 'visible', timeout: 20000 })
    await settleFramesFn(page, 2)

    const measureSingleOpen = async () => {
      await ensureClosed()
      const metricsPromise = page.evaluate(() => {
        return new Promise((resolve) => {
          let t0 = -1
          let sheetAt = -1
          let domAt = -1
          const onPointerDown = () => {
            t0 = performance.now()
          }
          window.addEventListener('pointerdown', onPointerDown, { capture: true, once: true })
          const finish = () => {
            const origin = t0 >= 0 ? t0 : performance.now()
            resolve({
              sheetMountMs: sheetAt >= 0 ? sheetAt : 0,
              readerDomMs: domAt >= 0 ? domAt : 0,
              openToPaintMs: performance.now() - origin,
            })
          }
          const check = () => {
            const origin = t0 >= 0 ? t0 : performance.now()
            if (sheetAt < 0 && document.querySelector('[data-testid="community-open-artifact-sheet"]')) {
              sheetAt = performance.now() - origin
            }
            if (domAt < 0 && document.querySelector('[data-testid="community-doc-reader"]')) {
              domAt = performance.now() - origin
              requestAnimationFrame(() => {
                requestAnimationFrame(finish)
              })
              return true
            }
            return false
          }
          const obs = new MutationObserver(() => {
            if (check()) obs.disconnect()
          })
          obs.observe(document.body, { childList: true, subtree: true })
          setTimeout(() => {
            obs.disconnect()
            finish()
          }, 15000)
        })
      })

      const box = await cardLoc.boundingBox()
      if (box) {
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
      } else {
        await cardLoc.click()
      }
      const metrics = await metricsPromise
      await readerLoc.waitFor({ state: 'visible', timeout: 10000 })
      const iframeCount = await page.locator('[data-testid="community-open-artifact-frame"]').count()
      await settleFramesFn(page, 2)
      await ensureClosed()
      return { ...metrics, iframeCount }
    }

    coveredSurfaces.add('docs_sheet')
    let measured = null
    const { analysis } = await withCdpTraceFn(
      cdp,
      page,
      'docs_sheet_open_50kb',
      async () => {
        measured = await measureSingleOpen()
      },
      { beforeRetry: ensureClosed },
    )
    scenarioTraces.push(analysis)

    await Promise.all(pendingReads)
    const buildProbeResult = (sample) => analyzeDocsSheetProbe({
      docBytes: dataset.serverA.docsBytes ?? PERF_DOC_TARGET_BYTES,
      openToPaintMs: sample.openToPaintMs,
      sheetMountMs: sample.sheetMountMs,
      readerDomMs: sample.readerDomMs,
      coverRequests,
      iframeCount: sample.iframeCount,
      tiptapReadChunks,
      micromarkReadChunks,
    })

    docsSheetProbe = buildProbeResult(measured)
    const isLatencyOnlyBreach =
      docsSheetProbe.hazards.length > 0
      && docsSheetProbe.hazards.every(h => h.ruleId === 'runtime-docs-open-budget')
    if (isLatencyOnlyBreach) {
      const samples = [measured]
      for (let i = 0; i < 2; i++) {
        samples.push(await measureSingleOpen())
      }
      await Promise.all(pendingReads)
      samples.sort((a, b) => a.openToPaintMs - b.openToPaintMs)
      docsSheetProbe = buildProbeResult(samples[Math.floor(samples.length / 2)])
    }

    // Exercise PageSharePopover + PageShareToChatDialog after docs_sheet_open_50kb settles.
    await cardLoc.click()
    await readerLoc.waitFor({ state: 'visible', timeout: 10000 })
    const shareTrigger = page.locator('[data-testid="community-open-artifact-share-trigger"]').first()
    if (await shareTrigger.count()) {
      await shareTrigger.click()
      const sendToChatBtn = page.locator('[data-page-share-send-trigger]').first()
      await sendToChatBtn.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      if (await sendToChatBtn.count()) {
        await sendToChatBtn.click()
        const shareDialog = page.locator('[data-page-share-dialog]').first()
        await shareDialog.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
        await page.keyboard.press('Escape')
        await shareDialog.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {})
      }
    }
    await ensureClosed()
  } finally {
    page.off?.('request', onRequest)
    page.off?.('response', onResponse)
    await ensureClosed()
    if (await largeRow.count()) {
      await largeRow.click()
      await waitForPaintedFn(page, dataset.serverA.largeCh, 5)
      await settleFramesFn(page, 2)
    }
  }

  return docsSheetProbe
}

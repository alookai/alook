import {
  analyzeNavigationLeak,
  sampleCdpMetrics,
  settleFrames,
} from '../lib.mjs'
import { LEAK_PROBE_STEADY_BUDGET } from '../config.mjs'
import { withAlookCdpTrace } from './shell-and-channel-probes.mjs'

export async function runFeedbackPopoverProbe({
  page,
  cdp,
  coveredSurfaces,
  scenarioTraces,
  leakProbes,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
  sampleCdpMetricsFn = sampleCdpMetrics,
}) {
  const triggerBtn = page.locator('[data-testid="community-server-rail-feedback"]:visible').first()
  if ((await triggerBtn.count()) === 0) {
    throw new Error(
      'Expected [data-testid="community-server-rail-feedback"]:visible for feedback_popover probe (fail-closed)',
    )
  }

  const popover = page.locator('[data-testid="community-server-rail-feedback-popover"]').first()
  const textarea = popover.locator('textarea').first()
  const ensureClosed = async () => {
    if (await popover.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape')
      await popover.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
      await settleFramesFn(page, 2)
    }
  }

  await triggerBtn.click()
  await textarea.waitFor({ state: 'visible', timeout: 8000 })
  await settleFramesFn(page, 2)
  await page.keyboard.press('Escape')
  await popover.waitFor({ state: 'hidden', timeout: 5000 })
  await settleFramesFn(page, 2)

  coveredSurfaces.add('feedback_popover')
  const { analysis } = await withCdpTraceFn(
    cdp,
    page,
    'feedback_popover_toggle',
    async () => {
      await triggerBtn.click()
      await textarea.waitFor({ state: 'visible', timeout: 8000 })
      await settleFramesFn(page, 2)
      await page.keyboard.type('Crisp rail feel', { delay: 10 })
      await settleFramesFn(page, 2)
      await page.keyboard.press('Escape')
      await popover.waitFor({ state: 'hidden', timeout: 5000 })
      await settleFramesFn(page, 2)
    },
    { beforeRetry: ensureClosed },
  )
  scenarioTraces.push(analysis)

  const feedbackSamples = []
  for (let c = 1; c <= 4; c++) {
    await triggerBtn.click()
    await textarea.waitFor({ state: 'visible', timeout: 8000 })
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden', timeout: 5000 })
    await settleFramesFn(page, 2)
    const m = await sampleCdpMetricsFn(cdp)
    feedbackSamples.push({ cycle: c, ...m })
  }
  leakProbes.push(
    analyzeNavigationLeak({
      cycleName: 'feedback_popover_open_close',
      samples: feedbackSamples,
      budget: LEAK_PROBE_STEADY_BUDGET,
    }),
  )
}

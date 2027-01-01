import { settleFrames } from '../lib.mjs'
import { withAlookCdpTrace } from './shell-and-channel-probes.mjs'

const ROW_TRIGGER_SEL = '[data-testid="security-block-row-trigger"]:visible'
const DIALOG_SEL = '[data-testid="security-block-details-dialog"]'

export async function runPrivacyTabProbes({
  page,
  cdp,
  baseUrl = null,
  coveredSurfaces,
  scenarioTraces,
  exerciseDialog,
  createLiveBotFixtureFn,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
}) {
  const devicesTab = page.locator('[data-testid="privacy-tab-devices"]:visible').first()
  if ((await devicesTab.count()) > 0) {
    await devicesTab.click()
    await settleFramesFn(page, 2)
    const helpTriggerSel = 'button[aria-label="How device protection works"]:visible'
    const helpDialogSel = '[data-testid="device-protection-help-dialog"]'
    if ((await page.locator(helpTriggerSel).first().count()) > 0) {
      await exerciseDialog(helpTriggerSel, helpDialogSel)
      coveredSurfaces.add('device_protection_help_dialog')
      const { analysis: helpAnalysis } = await withCdpTraceFn(cdp, page, 'device_protection_help_dialog', () =>
        exerciseDialog(helpTriggerSel, helpDialogSel),
      )
      scenarioTraces.push(helpAnalysis)
    }
    let fixture = null
    try {
      if (baseUrl && typeof createLiveBotFixtureFn === 'function') {
        fixture = await createLiveBotFixtureFn({
          baseUrl,
          hostname: 'perf-security-host',
          botName: 'PerfSecurityBot',
          onBotReady: ({ owner, socket, machineId }) => {
            socket.send(JSON.stringify({
              type: 'owner:security_block',
              item: {
                eventId: 'perf-sec-block-1',
                occurredAt: Date.now(),
                machineId,
                machineLabel: 'Perf Security Host',
                category: 'message',
                hint: 'unexpected',
                count: 1,
                referenceId: 'blk_perf01',
                targetLabel: 'Chat message · #general',
              },
            }))
            return {
              cleanup: () => owner.req('POST', '/api/community/owner-security/blocks/clear').catch(() => {}),
            }
          },
        })
        const trigger = page.locator(ROW_TRIGGER_SEL).first()
        if (typeof trigger.waitFor === 'function') {
          await trigger.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {})
        }
        await settleFramesFn(page, 2)
      }
      if ((await page.locator(ROW_TRIGGER_SEL).first().count()) > 0) {
        await exerciseDialog(ROW_TRIGGER_SEL, DIALOG_SEL)
        coveredSurfaces.add('security_block_details_dialog')
        const { analysis } = await withCdpTraceFn(cdp, page, 'security_block_details_dialog', () =>
          exerciseDialog(ROW_TRIGGER_SEL, DIALOG_SEL),
        )
        scenarioTraces.push(analysis)
      }
    } finally {
      await fixture?.cleanup?.()
    }
  }

  const triggersTab = page.locator('[data-testid="privacy-tab-triggers"]:visible').first()
  if ((await triggersTab.count()) > 0) {
    await triggersTab.click()
    await settleFramesFn(page, 2)
    const triggerSel = '[data-testid="local-triggers-info-trigger"]:visible'
    const popoverSel = '[data-testid="local-triggers-info-popover"]'
    if ((await page.locator(triggerSel).first().count()) > 0) {
      await exerciseDialog(triggerSel, popoverSel)
      coveredSurfaces.add('local_triggers_info_popover')
      const { analysis: popoverAnalysis } = await withCdpTraceFn(cdp, page, 'local_triggers_info_popover', () =>
        exerciseDialog(triggerSel, popoverSel),
      )
      scenarioTraces.push(popoverAnalysis)
    }
  }
}

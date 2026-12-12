export async function runWorkThreadsProbe({
  page,
  cdp,
  coveredSurfaces,
  scenarioTraces,
  settleFramesFn,
  withCdpTraceFn,
}) {
  const threadsTab = page.locator('[role="tab"]:has-text("Threads")').first()
  if (!(await threadsTab.count())) return
  const addProjectBtn = page.locator('[data-testid="work-add-project-button"]').first()
  const threadRow = page.locator('[data-testid^="work-thread-row-"]').first()

  const runSteps = async () => {
    await threadsTab.click()
    await page.waitForFunction(() => window.location.pathname.startsWith('/c/me/threads'), undefined, { timeout: 15000 })
    await settleFramesFn(page, 2)
    if (await addProjectBtn.count()) {
      await addProjectBtn.click()
      await settleFramesFn(page, 2)
      await page.keyboard.press('Escape')
      await settleFramesFn(page, 2)
    }
    if (await threadRow.count()) {
      await threadRow.click()
      await settleFramesFn(page, 2)
    }
  }

  // Warm the /c/me/threads route + AddWorkProjectDialog overlay before tracing
  await runSteps()
  const dmsTab = page.locator('[role="tab"]:has-text("DMs")').first()
  if (await dmsTab.count()) {
    await dmsTab.click()
    await settleFramesFn(page, 2)
  }

  coveredSurfaces.add('work_threads')
  const { analysis } = await withCdpTraceFn(cdp, page, 'work_threads', runSteps)
  scenarioTraces.push(analysis)
}

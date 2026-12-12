export async function seedWorkThreads(owner) {
  const existing = await owner.req('GET', '/api/work/threads')
  const threads = [...(existing.threads ?? [])]
  const needed = [
    { title: 'PerfCheck Thread A', runtime: 'claude' },
    { title: 'PerfCheck Thread B', runtime: 'codex' },
  ]
  for (const spec of needed) {
    if (threads.some(t => t.title === spec.title)) continue
    const created = await owner.req('POST', '/api/work/threads', spec)
    if (created?.thread) threads.push(created.thread)
  }
  const wt1 = threads.find(t => t.title === 'PerfCheck Thread A') ?? threads[0] ?? null
  const wt2 = threads.find(t => t.title === 'PerfCheck Thread B') ?? threads[1] ?? null
  return { wt1: wt1?.channelId ?? null, wt2: wt2?.channelId ?? null }
}

export async function runWorkThreadsProbe({
  page,
  cdp,
  dataset,
  coveredSurfaces,
  scenarioTraces,
  settleFramesFn,
  withCdpTraceFn,
}) {
  const threadsTab = page.locator('[role="tab"]:has-text("Threads")').first()
  if (!(await threadsTab.count())) return
  const addProjectBtn = page.locator('[data-testid="work-add-project-button"]').first()
  const wt1Id = dataset?.workThreads?.wt1
  const wt2Id = dataset?.workThreads?.wt2
  const wt1Row = wt1Id ? page.locator(`[data-testid="work-thread-row-${wt1Id}"]`).first() : page.locator('[data-testid^="work-thread-row-"]').first()
  const wt2Row = wt2Id ? page.locator(`[data-testid="work-thread-row-${wt2Id}"]`).first() : null

  const runSteps = async () => {
    await threadsTab.click()
    await page.waitForFunction(() => window.location.pathname.startsWith('/c/me/threads'), undefined, { timeout: 15000 })
    await settleFramesFn(page, 2)
    if (await addProjectBtn.count()) {
      const dialog = page.locator('[role="dialog"]').first()
      await addProjectBtn.click()
      await dialog.waitFor({ state: 'visible', timeout: 10000 })
      await settleFramesFn(page, 2)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: 10000 })
      await settleFramesFn(page, 2)
    }
    if (await wt1Row.count()) {
      await wt1Row.click()
      await settleFramesFn(page, 2)
    }
    if (wt2Row && (await wt2Row.count())) {
      await wt2Row.click()
      await settleFramesFn(page, 2)
      if (await wt1Row.count()) {
        await wt1Row.click()
        await settleFramesFn(page, 2)
      }
    }
  }

  // Warm /c/me/threads, AddWorkProjectDialog, and dual work-thread switching before tracing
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

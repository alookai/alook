import { createRequire } from 'node:module'
import { resolve } from 'node:path'

export const PERF_WORK_MACHINE_HOST = 'perf-offline-host'
export const PERF_WORK_MACHINE_RUNTIMES = [
  { id: 'claude', status: 'healthy' },
  { id: 'codex', status: 'healthy' },
  { id: 'codex-cli', status: 'healthy' },
]
export const PERF_HEAVY_TOOL_COUNT = 22
export const PERF_HEAVY_EDIT_CALL_ID = 'perf-tool-03'
export const PERF_HEAVY_CMD_CALL_ID = 'perf-tool-04'
export const PERF_STREAM_FRAME_COUNT = 36
export const PERF_STREAM_FRAME_INTERVAL_MS = 18

const HEAVY_REASONING_TEXT = [
  'Auditing the Work Threads virtualized sidebar, live streaming reducer, and two-tier tool-call rendering pipeline across desktop and mobile viewports.',
  'Checking that 30+ projects and 120+ threads stay O(1) bounded under @tanstack/react-virtual, that 60fps work:stream text_delta and tool_upsert frames avoid full-tree style invalidation or observer thrash,',
  'and that expanding grouped tool summaries, unified diff previews, and command output panels inside heavy WorkTurnBlocks preserves zero cumulative layout shift.',
].join(' ')

const HEAVY_FINAL_MARKDOWN = [
  '### Work Threads Performance Audit Summary',
  '',
  'Verified O(1) virtualized sidebar mounting, batched streaming updates, and two-tier tool-call disclosure.',
  '',
  '```ts',
  'export interface PerfBudgetCheck {',
  '  surface: "work_threads_sidebar" | "work_threads_streaming" | "work_threads_heavy_turn"',
  '  mountedRows: number',
  '  clsScore: number',
  '}',
  '',
  'export function isBoundedSidebar(smallRows: number, largeRows: number, deltaItems: number): boolean {',
  '  return deltaItems >= 100 && (largeRows - smallRows) / deltaItems <= 0.5',
  '}',
  '```',
  '',
  '| Surface | Target Invariant | Status |',
  '| --- | --- | --- |',
  '| Sidebar Virtual List | `rowsPerExtraItem <= 0.5` at 120+ items | Verified |',
  '| 60fps Streaming Burst | 36 frames (`text_delta` + `tool_upsert` + `work:session`) | Verified |',
  '| Heavy `WorkTurnBlocks` | 2-tier tool expand + scroll with `CLS === 0` | Verified |',
].join('\n')

function delay(ms) {
  return new Promise(r => setTimeout(r, ms))
}

export function buildHeavyWorkTurnPayload() {
  const toolCalls = Array.from({ length: PERF_HEAVY_TOOL_COUNT }, (_, idx) => {
    const num = String(idx + 1).padStart(2, '0')
    const callId = `perf-tool-${num}`
    const mod = idx % 4
    if (mod === 0) {
      return {
        kind: 'tool_call',
        callId,
        name: 'Read',
        category: 'read',
        target: `src/web/src/components/community/work/module-${num}.tsx`,
        status: 'completed',
        durationMs: 14 + idx * 3,
      }
    }
    if (mod === 1) {
      return {
        kind: 'tool_call',
        callId,
        name: 'Grep',
        category: 'search',
        target: `useVirtualizer.*work-threads-${num}`,
        status: 'completed',
        durationMs: 21 + idx * 2,
      }
    }
    if (mod === 2) {
      return {
        kind: 'tool_call',
        callId,
        name: 'Edit',
        category: 'edit',
        target: `src/web/src/components/community/work/work-sidebar-${num}.tsx`,
        diff: {
          added: 6,
          removed: 2,
          preview: [
            `@@ -42,6 +42,10 @@ export function WorkSidebarRow${num}() {`,
            `   const ref = useRef<HTMLDivElement | null>(null)`,
            `-  return <div className="legacy-row">{title}</div>`,
            `-  // unvirtualized fallback removed`,
            `+  const virtual = useVirtualizer({ count: items.length, overscan: 6 })`,
            `+  return (`,
            `+    <div ref={ref} data-slot="work-thread-row">`,
            `+      {virtual.getVirtualItems().map(renderRow)}`,
            `+    </div>`,
            `+  )`,
          ].join('\n'),
        },
        status: 'completed',
        durationMs: 38 + idx * 4,
      }
    }
    return {
      kind: 'tool_call',
      callId,
      name: 'Bash',
      category: 'command',
      target: `pnpm --filter @alook/web exec vitest run work-threads-${num}.dom.test.tsx`,
      outputPreview: [
        `RUN  v3.2.4 /workspace/src/web`,
        ` ✓ work-threads-${num}.dom.test.tsx (12 tests) 84ms`,
        ` Test Files  1 passed (1)`,
        `      Tests  12 passed (12)`,
      ].join('\n'),
      status: 'completed',
      durationMs: 112 + idx * 5,
    }
  })

  return {
    status: 'completed',
    blocks: [
      { kind: 'reasoning', text: HEAVY_REASONING_TEXT },
      ...toolCalls,
      { kind: 'text', text: HEAVY_FINAL_MARKDOWN },
    ],
    finalText: HEAVY_FINAL_MARKDOWN,
    resolvedModel: 'claude-sonnet-4-6',
    resolvedEffort: 'high',
    gitBranch: 'main',
    usage: {
      inputTokens: 18420,
      outputTokens: 2190,
      cacheReadTokens: 12400,
      contextTokens: 20610,
      contextWindow: 200000,
      contextPercent: 10.3,
    },
  }
}

export async function waitForMachineStatus({
  fetchMachinesFn,
  machineId,
  expectedStatus,
  timeoutMs = 10000,
  intervalMs = 200,
}) {
  if (!machineId || typeof fetchMachinesFn !== 'function') return false
  const deadline = Date.now() + timeoutMs
  while (true) {
    const res = await fetchMachinesFn().catch(() => ({ machines: [] }))
    if ((res?.machines ?? []).some(m => m?.id === machineId && m?.status === expectedStatus)) {
      return true
    }
    if (Date.now() >= deadline) return false
    await delay(intervalMs)
  }
}

export async function pairPerfWorkMachine(owner, machineId = null, { fetchFn = fetch } = {}) {
  let targetMachineId = machineId
  if (!targetMachineId) {
    const listRes = await owner.req('GET', '/api/community/machines?view=list').catch(() => ({ machines: [] }))
    const machines = listRes?.machines ?? []
    const preferred = machines.find(m => m?.hostname === PERF_WORK_MACHINE_HOST) ?? machines[0] ?? null
    targetMachineId = preferred?.id ?? null
  }

  let tokenId
  if (targetMachineId) {
    const reconnect = await owner.req('POST', `/api/community/machines/${targetMachineId}/reconnect`)
    tokenId = reconnect?.tokenId
    if (!tokenId) {
      throw new Error(`[work-threads-probe] Failed to create reconnect token for machine ${targetMachineId}`)
    }
  } else {
    const pair = await owner.req('POST', '/api/community/machines/pair')
    tokenId = pair?.tokenId
    if (!tokenId) {
      throw new Error(`[work-threads-probe] Failed to create pairing token for ${PERF_WORK_MACHINE_HOST}`)
    }
  }

  const activateRes = await fetchFn(`${owner.baseUrl}/api/community/daemon/activate`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${tokenId}`,
      'content-type': 'application/json',
      origin: owner.baseUrl,
    },
    body: JSON.stringify({
      hostname: PERF_WORK_MACHINE_HOST,
      platform: 'darwin',
      arch: 'arm64',
      ...(targetMachineId ? { expectedMachineId: targetMachineId } : {}),
      runtimeReport: PERF_WORK_MACHINE_RUNTIMES,
    }),
  })
  if (!activateRes.ok) {
    throw new Error(`[work-threads-probe] Failed to activate ${PERF_WORK_MACHINE_HOST}: ${activateRes.status}`)
  }
  const activated = await activateRes.json()
  if (!activated?.machineId || !activated?.credential) {
    throw new Error('[work-threads-probe] Activation response missing machineId or credential')
  }
  if (targetMachineId && activated.machineId !== targetMachineId) {
    throw new Error(`[work-threads-probe] Expected reconnected machine ${targetMachineId}, got ${activated.machineId}`)
  }
  return {
    machineId: activated.machineId,
    credential: activated.credential,
  }
}

export async function connectWorkMockDaemon({
  baseUrl,
  root,
  machineId,
  credential,
  waitOnlineFn = null,
  WebSocketImpl = null,
}) {
  const WS = WebSocketImpl ?? createRequire(resolve(root, 'src/daemon/package.json'))('ws').WebSocket
  const wsOpenState = WS.OPEN ?? 1
  const wsClosedState = WS.CLOSED ?? 3
  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/api/ws/community-machine`
  const socket = new WS(wsUrl, {
    headers: { authorization: `Bearer ${credential}` },
  })

  const queuedSends = new Map()
  const waiters = new Map()

  const deliverWorkSend = (frame) => {
    const cid = frame.channelId
    const waiterList = waiters.get(cid)
    if (waiterList && waiterList.length > 0) {
      const next = waiterList.shift()
      if (waiterList.length === 0) waiters.delete(cid)
      clearTimeout(next.timer)
      next.resolve(frame)
      return
    }
    const q = queuedSends.get(cid) ?? []
    q.push(frame)
    queuedSends.set(cid, q)
  }

  let opened = false
  let lastError = null
  let resolveOpen
  let rejectOpen
  const openPromise = new Promise((res, rej) => {
    resolveOpen = res
    rejectOpen = rej
  })

  const onError = (err) => {
    lastError = err instanceof Error ? err : new Error(String(err))
    if (!opened) rejectOpen(lastError)
  }
  const onCloseBeforeOpen = (code, reason) => {
    if (!opened) {
      const reasonText = reason ? String(reason) : ''
      rejectOpen(lastError ?? new Error(`[work-threads-probe] Mock daemon WS closed before open (code=${code}${reasonText ? `, reason=${reasonText}` : ''})`))
    }
  }
  const onOpen = () => {
    opened = true
    socket.off?.('close', onCloseBeforeOpen)
    resolveOpen()
  }

  socket.on('error', onError)
  socket.once('open', onOpen)
  socket.once('close', onCloseBeforeOpen)

  socket.on('message', (raw) => {
    let msg
    try {
      msg = JSON.parse(String(raw))
    } catch {
      return
    }
    if (msg?.type === 'ping') {
      if (socket.readyState === wsOpenState) {
        socket.send(JSON.stringify({ type: 'pong', ts: msg.ts }))
      }
      return
    }
    if (msg?.type === 'machine:heartbeat' && typeof msg.nonce === 'string' && msg.nonce.length > 0) {
      if (socket.readyState === wsOpenState) {
        socket.send(JSON.stringify({ type: 'machine_heartbeat_ack', nonce: msg.nonce }))
      }
      return
    }
    if (msg?.type === 'work:check_cwd' && msg.requestId) {
      if (socket.readyState === wsOpenState) {
        socket.send(JSON.stringify({
          type: 'work:check_cwd_result',
          requestId: msg.requestId,
          ok: true,
          exists: true,
          isGitRepo: true,
          gitBranch: 'main',
        }))
      }
      return
    }
    if (msg?.type === 'work:send' && msg.channelId) {
      deliverWorkSend(msg)
    }
  })

  await openPromise

  socket.send(JSON.stringify({
    type: 'ready',
    hostname: PERF_WORK_MACHINE_HOST,
    platform: 'darwin',
    arch: 'arm64',
    osRelease: '24.0',
    daemonVersion: '0.1.84',
    runtimeReport: PERF_WORK_MACHINE_RUNTIMES,
    runningAgents: [],
    capabilities: ['control-heartbeat-v1'],
  }))

  if (typeof waitOnlineFn === 'function') {
    for (let i = 0; i < 30; i++) {
      if (await waitOnlineFn(machineId)) break
      await delay(100)
    }
  }

  return {
    machineId,
    sendFrame(frame) {
      if (socket.readyState !== wsOpenState) {
        throw new Error(`[work-threads-probe] Mock daemon WS not open when sending ${frame?.type}`)
      }
      socket.send(JSON.stringify(frame))
    },
    waitForWorkSend(channelId, timeoutMs = 15000) {
      const existing = queuedSends.get(channelId)
      if (existing && existing.length > 0) {
        const frame = existing.shift()
        if (existing.length === 0) queuedSends.delete(channelId)
        return Promise.resolve(frame)
      }
      return new Promise((resolveWait, rejectWait) => {
        const entry = {
          resolve: resolveWait,
          timer: setTimeout(() => {
            const list = waiters.get(channelId) ?? []
            const idx = list.indexOf(entry)
            if (idx >= 0) list.splice(idx, 1)
            if (list.length === 0) waiters.delete(channelId)
            rejectWait(new Error(`[work-threads-probe] Timed out waiting for work:send on ${channelId}`))
          }, timeoutMs),
        }
        const list = waiters.get(channelId) ?? []
        list.push(entry)
        waiters.set(channelId, list)
      })
    },
    async close() {
      for (const [, list] of waiters) {
        for (const w of list) clearTimeout(w.timer)
      }
      waiters.clear()
      queuedSends.clear()
      if (socket.readyState === wsClosedState) return
      let finish
      const closed = new Promise(resolveClose => {
        let timer
        finish = () => {
          clearTimeout(timer)
          socket.off?.('close', finish)
          resolveClose()
        }
        socket.once('close', finish)
        timer = setTimeout(finish, 3000)
        timer.unref?.()
      })
      try {
        socket.close()
      } catch {
        finish()
      }
      await closed
    },
  }
}

export async function seedHeavyWorkTurn({ owner, daemon, channelId }) {
  const existingMsgs = (await owner.req('GET', `/api/community/channels/${channelId}/messages?limit=10`).catch(() => ({ messages: [] }))).messages ?? []
  const alreadySeeded = existingMsgs.some(m =>
    Array.isArray(m?.embeds)
    && m.embeds.some(e => e?.kind === 'work_turn' && Array.isArray(e.blocks) && e.blocks.length >= PERF_HEAVY_TOOL_COUNT + 2),
  )
  if (alreadySeeded) return { seeded: false, alreadyPresent: true }

  const workSendPromise = daemon.waitForWorkSend(channelId, 15000)
  const sendRes = await owner.req('POST', `/api/work/threads/${channelId}/send`, {
    content: 'Audit virtualized sidebar scaling, 60fps streaming bursts, and heavy 2-tier tool blocks.',
  })
  const workSend = await workSendPromise
  const turnId = workSend?.turnId ?? sendRes?.turnId
  if (!turnId) {
    throw new Error(`[work-threads-probe] Missing turnId while seeding heavy workTurn on ${channelId}`)
  }

  const payload = buildHeavyWorkTurnPayload()
  daemon.sendFrame({
    type: 'work:turn_done',
    channelId,
    turnId,
    ...payload,
  })

  for (let i = 0; i < 40; i++) {
    const res = await owner.req('GET', `/api/community/channels/${channelId}/messages?limit=10`).catch(() => ({ messages: [] }))
    const found = (res?.messages ?? []).some(m =>
      Array.isArray(m?.embeds) && m.embeds.some(e => e?.kind === 'work_turn' && e.turnId === turnId),
    )
    if (found) return { seeded: true, turnId }
    await delay(100)
  }
  throw new Error(`[work-threads-probe] Heavy workTurn ${turnId} was not persisted on ${channelId}`)
}

export async function runHeavyWorkTurnExpandAndScrollProbe({
  page,
  cdp,
  wt1Id,
  settleFramesFn,
  withCdpTraceFn,
  scenarioTraces,
}) {
  const groupToggle = page.locator('[data-testid="work-tool-group-toggle"]').first()
  await groupToggle.waitFor({ state: 'visible', timeout: 15000 })
  if ((await groupToggle.count()) === 0) {
    throw new Error(`[work-threads-probe] Heavy workTurn tool group toggle missing on ${wt1Id}`)
  }

  const editRowBtn = page.locator(`[data-testid="work-tool-call-${PERF_HEAVY_EDIT_CALL_ID}"] button`).first()
  const cmdRowBtn = page.locator(`[data-testid="work-tool-call-${PERF_HEAVY_CMD_CALL_ID}"] button`).first()
  const scroller = page.locator('[data-testid="community-message-scroller"]').first()

  const ensureCollapsed = async () => {
    const expanded = typeof groupToggle.getAttribute === 'function'
      ? await groupToggle.getAttribute('aria-expanded').catch(() => 'false')
      : 'false'
    if (expanded === 'true') {
      await groupToggle.click()
      await settleFramesFn(page, 2)
    }
  }

  const { analysis } = await withCdpTraceFn(cdp, page, 'work_threads_heavy_turn', async () => {
    await groupToggle.click()
    await editRowBtn.waitFor({ state: 'visible', timeout: 10000 })
    if ((await editRowBtn.count()) === 0) {
      throw new Error(`[work-threads-probe] Heavy workTurn edit tool row ${PERF_HEAVY_EDIT_CALL_ID} missing on ${wt1Id}`)
    }
    await settleFramesFn(page, 2)

    await editRowBtn.click()
    await settleFramesFn(page, 2)

    await cmdRowBtn.waitFor({ state: 'visible', timeout: 10000 })
    if ((await cmdRowBtn.count()) === 0) {
      throw new Error(`[work-threads-probe] Heavy workTurn command tool row ${PERF_HEAVY_CMD_CALL_ID} missing on ${wt1Id}`)
    }
    await cmdRowBtn.click()
    await settleFramesFn(page, 2)

    const scrollerBox = typeof scroller.boundingBox === 'function' ? await scroller.boundingBox() : null
    if (scrollerBox && page.mouse) {
      const cx = Math.round(scrollerBox.x + scrollerBox.width / 2)
      const cy = Math.round(scrollerBox.y + scrollerBox.height / 2)
      await page.mouse.move(cx, cy)
      for (let i = 0; i < 4; i++) {
        await page.mouse.wheel(0, -260)
        await settleFramesFn(page, 2)
      }
      for (let i = 0; i < 4; i++) {
        await page.mouse.wheel(0, 260)
        await settleFramesFn(page, 2)
      }
    }
  }, { beforeRetry: ensureCollapsed })

  if (Number(analysis?.metrics?.clsScore ?? 0) > 0) {
    analysis.hazards.push({
      ruleId: 'runtime-work-turn-layout-shift',
      category: 'layout-stability',
      severity: 'error',
      scenario: 'work_threads_heavy_turn',
      clsScore: analysis.metrics.clsScore,
      reason: `Heavy WorkTurnBlocks 2-tier expand & scroll caused unexpected layout shift (CLS=${analysis.metrics.clsScore}, expected 0).`,
    })
  }
  scenarioTraces.push(analysis)
  return analysis
}

const STREAM_TEXT_CHUNKS = [
  '### Live Streaming Benchmark\n\n',
  'Streaming incrementally at ~60fps across `text_delta`, ',
  '`tool_upsert`, and `work:session` frames without full-tree ',
  'style invalidation or ResizeObserver thrash.\n\n',
  '```ts\n',
  'export function applyStreamingDelta(\n',
  '  prev: readonly string[],\n',
  '  chunk: string,\n',
  '): string[] {\n',
  '  return [...prev, chunk]\n',
  '}\n',
  '```\n\n',
  '| Phase | Frame Budget | Result |\n',
  '| --- | --- | --- |\n',
  '| Reasoning | < 16ms | OK |\n',
  '| Tool Upsert | < 16ms | OK |\n',
  '| Markdown Fence + Table | < 16ms | OK |\n',
]

export async function runWorkThreadsStreamingBurstProbe({
  page,
  cdp,
  daemon,
  wt2Id,
  apiRequestFn,
  settleFramesFn,
  withCdpTraceFn,
  scenarioTraces,
  frameIntervalMs = PERF_STREAM_FRAME_INTERVAL_MS,
}) {
  let turnId = null
  let queuedPromptId = null
  let finalBlocks = []
  let finalText = ''

  try {
    const { analysis } = await withCdpTraceFn(cdp, page, 'work_threads_streaming', async () => {
      const workSendPromise = daemon.waitForWorkSend(wt2Id, 15000)
      const sendRes = await apiRequestFn('POST', `/api/work/threads/${wt2Id}/send`, {
        content: 'Run 60fps streaming burst with tool_upsert, work:session, waiting_input, and queue.',
      })
      const workSend = await workSendPromise
      turnId = workSend?.turnId ?? sendRes?.turnId
      if (!turnId) {
        throw new Error(`[work-threads-probe] Missing turnId for streaming burst on ${wt2Id}`)
      }

      let streamSeq = 0
      const toolBlocks = [
        {
          kind: 'tool_call',
          callId: 'stream-tool-1',
          name: 'Read',
          category: 'read',
          target: 'src/web/src/components/community/work/work-thread-view.tsx',
          status: 'running',
        },
        {
          kind: 'tool_call',
          callId: 'stream-tool-2',
          name: 'Grep',
          category: 'search',
          target: 'useWorkLiveTurn',
          status: 'running',
        },
        {
          kind: 'tool_call',
          callId: 'stream-tool-3',
          name: 'Edit',
          category: 'edit',
          target: 'src/web/src/stores/community/work-stream.ts',
          diff: { added: 4, removed: 1, preview: '@@ -10,3 +10,6 @@\n-raw()\n+batched()' },
          status: 'running',
        },
        {
          kind: 'tool_call',
          callId: 'stream-tool-4',
          name: 'Bash',
          category: 'command',
          target: 'pnpm run check:ui-perf -- --static-only',
          outputPreview: 'All UI perf self-tests passed (0 hazards).',
          status: 'running',
        },
      ]

      let reasoningText = ''
      let textChunkIdx = 0

      for (let frame = 0; frame < PERF_STREAM_FRAME_COUNT; frame++) {
        if (frame < 4) {
          const piece = `Analyzing live stream frame ${frame + 1}: verifying zero forced layout during incremental patches. `
          reasoningText += piece
          daemon.sendFrame({
            type: 'work:stream',
            channelId: wt2Id,
            turnId,
            streamSeq: streamSeq++,
            patch: { op: 'reasoning_delta', blockIndex: 0, text: piece },
          })
        } else if (frame < 8) {
          const tIdx = frame - 4
          daemon.sendFrame({
            type: 'work:stream',
            channelId: wt2Id,
            turnId,
            streamSeq: streamSeq++,
            patch: { op: 'tool_upsert', blockIndex: 1 + tIdx, block: { ...toolBlocks[tIdx] } },
          })
        } else if (frame < 12) {
          const tIdx = frame - 8
          toolBlocks[tIdx] = { ...toolBlocks[tIdx], status: 'completed', durationMs: 25 + tIdx * 18 }
          daemon.sendFrame({
            type: 'work:stream',
            channelId: wt2Id,
            turnId,
            streamSeq: streamSeq++,
            patch: { op: 'tool_upsert', blockIndex: 1 + tIdx, block: { ...toolBlocks[tIdx] } },
          })
        } else {
          const chunk = STREAM_TEXT_CHUNKS[textChunkIdx] ?? `Frame ${frame + 1} verified. `
          textChunkIdx += 1
          finalText += chunk
          daemon.sendFrame({
            type: 'work:stream',
            channelId: wt2Id,
            turnId,
            streamSeq: streamSeq++,
            patch: { op: 'text_delta', blockIndex: 5, text: chunk },
          })
        }

        if (frame % 6 === 5) {
          daemon.sendFrame({
            type: 'work:session',
            channelId: wt2Id,
            turnId,
            resolvedModel: 'claude-sonnet-4-6',
            resolvedEffort: 'high',
            gitBranch: 'main',
            sessionPhase: 'running',
            usage: {
              inputTokens: 4200 + frame * 120,
              outputTokens: 320 + frame * 45,
              contextTokens: 4520 + frame * 165,
              contextWindow: 200000,
              contextPercent: Math.round(((4520 + frame * 165) / 200000) * 1000) / 10,
            },
            subagents: [
              { id: 'sub-stream-1', label: 'Trace Auditor', status: frame < 24 ? 'running' : 'completed', detail: `frame ${frame + 1}/${PERF_STREAM_FRAME_COUNT}` },
              { id: 'sub-stream-2', label: 'Layout Guard', status: frame < 30 ? 'running' : 'completed', detail: 'CLS=0 check' },
            ],
          })
        }

        if (frameIntervalMs > 0) await delay(frameIntervalMs)
      }

      finalBlocks = [
        { kind: 'reasoning', text: reasoningText },
        ...toolBlocks,
        { kind: 'text', text: finalText },
      ]

      daemon.sendFrame({
        type: 'work:waiting_input',
        channelId: wt2Id,
        turnId,
        pendingInput: {
          requestId: `req-${turnId}`,
          turnId,
          kind: 'approval',
          title: 'Approve perf verification command',
          description: 'Confirm running read-only perf verification after streaming burst.',
          toolName: 'Bash',
          target: 'pnpm run check:ui-perf -- --static-only',
          options: [
            { id: 'approve', label: 'Approve', style: 'primary' },
            { id: 'deny', label: 'Deny', style: 'danger' },
          ],
          createdAt: new Date().toISOString(),
        },
      })

      const pendingCard = page.locator('[data-testid="work-pending-input-card"]').first()
      await pendingCard.waitFor({ state: 'visible', timeout: 10000 })
      if ((await pendingCard.count()) === 0) {
        throw new Error('[work-threads-probe] WorkPendingInputCard did not mount during work_threads_streaming')
      }

      const queueRes = await apiRequestFn('POST', `/api/work/threads/${wt2Id}/send`, {
        content: 'Queued follow-up check after 60fps streaming burst',
        mode: 'queue',
      })
      queuedPromptId = queueRes?.queuedPrompt?.id ?? null

      const queuedToggle = page.locator('[data-testid="work-queued-toggle"]').first()
      await queuedToggle.waitFor({ state: 'visible', timeout: 10000 })
      if ((await queuedToggle.count()) === 0) {
        throw new Error('[work-threads-probe] WorkQueuedPrompts toggle did not mount during work_threads_streaming')
      }
      await queuedToggle.click()

      const queuedStrip = page.locator('[data-testid="work-queued-prompts"]').first()
      await queuedStrip.waitFor({ state: 'visible', timeout: 10000 })
      if ((await queuedStrip.count()) === 0) {
        throw new Error('[work-threads-probe] WorkQueuedPromptsStrip did not mount during work_threads_streaming')
      }
      await settleFramesFn(page, 2)
    }, { confirmTimingBreach: false })

    scenarioTraces.push(analysis)
    return analysis
  } finally {
    if (queuedPromptId) {
      await apiRequestFn('DELETE', `/api/work/threads/${wt2Id}/queue/${queuedPromptId}`).catch(() => {})
    }
    if (turnId) {
      try {
        daemon.sendFrame({
          type: 'work:waiting_input',
          channelId: wt2Id,
          turnId,
          pendingInput: null,
        })
        daemon.sendFrame({
          type: 'work:turn_done',
          channelId: wt2Id,
          turnId,
          status: 'completed',
          blocks: finalBlocks.length > 0 ? finalBlocks : [{ kind: 'text', text: finalText || 'Streaming burst complete.' }],
          finalText: finalText || 'Streaming burst complete.',
          resolvedModel: 'claude-sonnet-4-6',
          resolvedEffort: 'high',
        })
      } catch {}
      await page.locator('[data-testid="work-pending-input-card"]').first().waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {})
      await page.locator('[data-testid="work-queued-prompts"]').first().waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {})
      await page.locator('[data-testid="work-queued-toggle"]').first().waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {})
      await settleFramesFn(page, 3)
    }
  }
}

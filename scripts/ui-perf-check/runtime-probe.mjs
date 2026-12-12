import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { BUSINESS_SCHEMA_VERSION } from '../../src/shared/src/business-schema-version.ts'
import { runWorkThreadsProbe, seedWorkThreads } from './work-threads-probe.mjs'
export { runWorkThreadsProbe }
import {
  analyzeScenarioTrace,
  analyzeListScaling,
  analyzeNavigationLeak,
  analyzeResizeGeometry,
  analyzeSidebarDragGeometry,
  analyzeLiveCssom,
  analyzeCommunityBootBundle,
  analyzeCommunityBootApis,
  analyzeDocsSheetProbe,
  isTimingOnlyFailure,
  selectMedianTimingAnalysis,
} from './trace-analyzer.mjs'

const BENCH_PASSWORD = 'PerfBenchPassword123!'
const OWNER_EMAIL = 'perf-check-owner@alook.local'
const PEER1_EMAIL = 'perf-check-peer1@alook.local'
const PEER2_EMAIL = 'perf-check-peer2@alook.local'

export const ALL_DECLARED_SURFACES = [
  'community_shell_cssom',
  'channel_message_list',
  'channel_switch',
  'message_click',
  'message_hover',
  'composer_typing',
  'message_scroll',
  'thread_split_panel',
  'inbox_popover',
  'settings_modal',
  'quick_switcher',
  'offline_machine_alert',
  'server_switch',
  'dm_switch',
  'window_resize',
  'sidebar_drag_resize',
  'forum_channel',
  'docs_sheet',
  'member_sidebar',
  'home_module_routes',
  'work_threads',
  'mobile_viewport',
]

const RICH_BODIES = [
  i => `Release check #${i}: **verified** \`useChannelMessages\` and \`ThemeColorSync\`. See https://example.com/run/${i}.`,
  i => `Summary #${i}:\n- First item with *emphasis* and \`inline_code_${i}\`\n- Second item tracking scroll & layout invariants\n- Third item checking markdown list rendering`,
  i => `Code block #${i}:\n\`\`\`ts\nexport function step${i}(x: number) {\n  return x * 2 + ${i}\n}\n\`\`\``,
  i => `> Quoted review note #${i}: keep O(1) style recalc and zero forced synchronous layout on hover, click, typing, and resize.\n\nFollow-up paragraph with \`data-slot\` check.`,
  i => `Quick update #${i}: all clear on worker build, checking layout stability across desktop widths.`,
]

const PERF_DOC_TITLE = 'PerfCheck 50KB Architecture Spec'
const PERF_DOC_TARGET_BYTES = 50 * 1024

function buildPerfDocMarkdown(title = PERF_DOC_TITLE, targetBytes = PERF_DOC_TARGET_BYTES) {
  const blocks = [
    `# ${title}`,
    '',
    '> [!NOTE]',
    '> Plain Markdown stored directly in R2 with server-parsed AST and zero client micromark.',
    '',
  ]
  let idx = 1
  while (Buffer.byteLength(blocks.join('\n'), 'utf8') < targetBytes) {
    blocks.push(
      `## Section ${idx}: Architecture & Latency`,
      '',
      `Paragraph ${idx} verifies **Alook Docs** renders *50KB Markdown* from server-parsed AST with \`ETag\` locking and zero browser-side remark parsing.`,
      '',
      `### Subsection ${idx}.1 Checklist`,
      '',
      `- [x] Server-parsed AST for section ${idx}`,
      `- [ ] Lazy Tiptap mount on Edit for section ${idx}`,
      '',
      '```ts',
      `export const section${idx}BudgetMs = 500`,
      '```',
      '',
      '| Metric | Target | Notes |',
      '| --- | --- | --- |',
      `| Section ${idx} | < 500ms | Zero client micromark |`,
      '',
    )
    idx += 1
  }
  return blocks.join('\n')
}

function assertLocalUrl(urlString) {
  let parsed
  try {
    parsed = new URL(urlString)
  } catch {
    throw new Error(`Invalid --web-url: ${urlString}`)
  }
  const host = parsed.hostname.toLowerCase()
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
    throw new Error(`Refusing non-local --web-url "${urlString}". Only localhost/127.0.0.1 allowed.`)
  }
  return parsed.origin
}

function communityHeaders(origin) {
  return { 'content-type': 'application/json', origin, 'x-alook-community-contract': String(BUSINESS_SCHEMA_VERSION) }
}

class HttpClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl
    this.cookies = new Map()
  }
  ingestCookies(res) {
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    for (const raw of setCookies) {
      const pair = raw.split(';', 1)[0]
      const eq = pair.indexOf('=')
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
  }
  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }
  async req(method, pathname, body, { pace = false } = {}) {
    for (let attempt = 0; attempt < 8; attempt++) {
      if (pace) await new Promise(r => setTimeout(r, 25))
      const headers = communityHeaders(this.baseUrl)
      const ck = this.cookieHeader()
      if (ck) headers.cookie = ck
      const res = await fetch(`${this.baseUrl}${pathname}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      this.ingestCookies(res)
      if (res.status === 429 && attempt < 7) {
        const ra = Number(res.headers.get('retry-after') ?? 0)
        await new Promise(r => setTimeout(r, Math.max(1500, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 2500)))
        continue
      }
      const text = await res.text()
      let data = null
      try { data = text ? JSON.parse(text) : null } catch { data = text }
      if (!res.ok) {
        const err = new Error(`${method} ${pathname} -> ${res.status}: ${typeof data === 'string' ? data.slice(0, 240) : JSON.stringify(data)}`)
        err.status = res.status
        throw err
      }
      return data
    }
    throw new Error(`${method} ${pathname} failed after retries`)
  }
  async auth(email, name) {
    let res = await fetch(`${this.baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: this.baseUrl },
      body: JSON.stringify({ email, password: BENCH_PASSWORD }),
    })
    this.ingestCookies(res)
    if (!res.ok) {
      res = await fetch(`${this.baseUrl}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: this.baseUrl },
        body: JSON.stringify({ email, password: BENCH_PASSWORD, name }),
      })
      this.ingestCookies(res)
      if (!res.ok) throw new Error(`Auth failed for ${email}: ${res.status} ${await res.text()}`)
    }
    return res.json()
  }
}

async function seedDataset(baseUrl, root) {
  const owner = new HttpClient(baseUrl)
  const peer1 = new HttpClient(baseUrl)
  const peer2 = new HttpClient(baseUrl)
  const [oAuth, p1Auth, p2Auth] = await Promise.all([
    owner.auth(OWNER_EMAIL, 'PerfCheck Owner'),
    peer1.auth(PEER1_EMAIL, 'PerfCheck Alice'),
    peer2.auth(PEER2_EMAIL, 'PerfCheck Bob'),
  ])
  const ownerId = oAuth.user.id
  const peer1Id = p1Auth.user.id
  const peer2Id = p2Auth.user.id

  const ensureFriend = async (peerClient, peerId) => {
    for (const [client, target] of [[owner, peerId], [peerClient, ownerId]]) {
      try {
        await client.req('POST', '/api/community/friends/request', { userId: target })
      } catch (err) {
        if (err.status !== 409) throw err
      }
    }
  }
  await ensureFriend(peer1, peer1Id)
  await ensureFriend(peer2, peer2Id)

  const existingServers = (await owner.req('GET', '/api/community/servers')).servers ?? []
  const ensureServer = async (name, channelNames) => {
    let srv = existingServers.find(s => s.name === name)
    if (!srv) {
      srv = (await owner.req('POST', '/api/community/servers', { name, description: `${name} ui-perf-check` })).server
    }
    const detail = await owner.req('GET', `/api/community/servers/${srv.id}/channels`)
    const channels = [...(detail.channels ?? [])]
    for (const chName of channelNames) {
      if (!channels.some(c => c.name === chName)) {
        const created = await owner.req('POST', '/api/community/channels', { serverId: srv.id, name: chName, type: 'text' })
        channels.push(created.channel)
      }
    }
    const members = (await owner.req('GET', `/api/community/servers/${srv.id}/members`)).members ?? []
    const missing = [{ id: peer1Id, client: peer1 }, { id: peer2Id, client: peer2 }]
      .filter(p => !members.some(m => (m.userId ?? m.user?.id ?? m.id) === p.id))
    if (missing.length) {
      const inv = await owner.req('POST', `/api/community/servers/${srv.id}/invites`, { maxUses: 10 })
      const code = inv.invite?.token ?? inv.token ?? inv.invite?.code ?? inv.code
      for (const p of missing) await p.client.req('POST', `/api/community/invites/${code}/join`, {})
    }
    return { id: srv.id, name: srv.name, discriminator: srv.discriminator, channels }
  }

  const serverA = await ensureServer('PerfCheck Alpha', ['perf-small', 'perf-large', 'beta-dense', 'design-review', 'release-ops'])
  const serverB = await ensureServer('PerfCheck Beta', ['perf-large', 'beta-dense'])

  let forumCh = serverA.channels.find(c => c.name === 'perf-forum' && c.type === 'forum')
  if (!forumCh) {
    forumCh = (await owner.req('POST', '/api/community/channels', { serverId: serverA.id, name: 'perf-forum', type: 'forum' })).channel
    serverA.channels.push(forumCh)
  }
  const existingForumThreads = (await owner.req('GET', `/api/community/channels/${forumCh.id}/threads?limit=50`).catch(() => ({ threads: [] }))).threads ?? []
  const forumThreadIds = existingForumThreads.map(t => t.id)
  if (forumThreadIds.length < 12) {
    for (let i = forumThreadIds.length + 1; i <= 12; i++) {
      const sender = [owner, peer1, peer2][i % 3]
      const opener = await sender.req(
        'POST',
        `/api/community/channels/${forumCh.id}/messages`,
        { content: `Perf forum post #${i}: checking virtualized list & hover invariants`, nonce: `perfcheck-forum-${forumCh.id}-${i}` },
        { pace: true },
      )
      const tid = opener.threadId ?? opener.channel?.id
      if (tid) {
        forumThreadIds.push(tid)
        await sender.req(
          'POST',
          `/api/community/channels/${tid}/messages`,
          { content: RICH_BODIES[i % RICH_BODIES.length](i), nonce: `perfcheck-forum-body-${tid}` },
          { pace: true },
        )
      }
    }
  }

  const dm1 = (await owner.req('POST', '/api/community/channels', { type: 'dm', userId: peer1Id })).conversation
  const dm2 = (await owner.req('POST', '/api/community/channels', { type: 'dm', userId: peer2Id })).conversation

  const seedMessages = async (channelId, targetCount, senders) => {
    const existing = await owner.req('GET', `/api/community/channels/${channelId}/messages?limit=100`)
    const msgs = existing.messages ?? []
    const count = msgs.length
    if (count >= targetCount || (existing.hasMore && count >= 50)) return msgs
    for (let i = 0; i < targetCount - count; i++) {
      const idx = count + i + 1
      const sender = senders[idx % senders.length]
      await sender.req(
        'POST',
        `/api/community/channels/${channelId}/messages`,
        { content: RICH_BODIES[idx % RICH_BODIES.length](idx), nonce: `perfcheck-${channelId}-${idx}` },
        { pace: true },
      )
    }
    return (await owner.req('GET', `/api/community/channels/${channelId}/messages?limit=100`)).messages ?? []
  }

  const smallCh = serverA.channels.find(c => c.name === 'perf-small')
  const largeCh = serverA.channels.find(c => c.name === 'perf-large')
  const betaCh = serverA.channels.find(c => c.name === 'beta-dense')
  const designReviewCh = serverA.channels.find(c => c.name === 'design-review')
  const serverBCh = serverB.channels.find(c => c.name === 'perf-large')

  const smallMsgs = await seedMessages(smallCh.id, 25, [owner, peer1, peer2])
  const latestSmallMsg = [...smallMsgs].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)).at(-1)
  if (latestSmallMsg?.id) {
    // Mark the cold-boot probe channel already read so `/c/channels/*` cold-boot
    // API counting does not race with an async auto-read `PUT /read` +
    // `read-state`/`attention` reconciliation cycle.
    await owner.req('PUT', `/api/community/channels/${smallCh.id}/read`, {
      lastReadMessageId: latestSmallMsg.id,
    })
  }
  const largeMsgs = await seedMessages(largeCh.id, 50, [owner, peer1, peer2])
  await seedMessages(betaCh.id, 50, [owner, peer1, peer2])
  await seedMessages(serverBCh.id, 50, [owner, peer1, peer2])
  await seedMessages(dm1.id, 40, [owner, peer1])
  await seedMessages(dm2.id, 40, [owner, peer2])

  const sortedLarge = [...largeMsgs].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  const anchor = sortedLarge[Math.max(0, sortedLarge.length - 3)]
  let threadId = anchor?.threadId ?? null
  if (anchor && !threadId) {
    try {
      const t = await owner.req('POST', '/api/community/channels', {
        type: 'thread',
        messageId: anchor.id,
        name: 'perf-side-thread',
      })
      threadId = t.id ?? t.channel?.id ?? null
    } catch {
      const threadsRes = await owner.req('GET', `/api/community/channels/${largeCh.id}/threads`).catch(() => null)
      threadId = (threadsRes?.threads ?? []).find(th => th.parentMessageId === anchor.id)?.id ?? null
    }
  }
  if (threadId) {
    await seedMessages(threadId, 15, [owner, peer1, peer2])
  }

  // Ensure at least one offline machine with an active bot exists so the
  // ServerRail offline-machine alert popover surface is probed end-to-end.
  const machineListRes = await owner.req('GET', '/api/community/machines?view=list').catch(() => ({ machines: [] }))
  const existingMachines = machineListRes?.machines ?? []
  let offlineMachineId = existingMachines.find(m => m.status === 'offline' && m.hostname === 'perf-offline-host')?.id ?? null
  let offlineMachineCredential = null
  if (!offlineMachineId) {
    const pair = await owner.req('POST', '/api/community/machines/pair')
    if (pair?.tokenId) {
      const activateRes = await fetch(`${owner.baseUrl}/api/community/daemon/activate`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${pair.tokenId}`,
          ...communityHeaders(owner.baseUrl),
        },
        body: JSON.stringify({
          hostname: 'perf-offline-host',
          platform: 'darwin',
          arch: 'arm64',
          runtimeReport: [{ id: 'codex-cli', status: 'healthy' }],
        }),
      })
      if (activateRes.ok) {
        const activated = await activateRes.json()
        offlineMachineId = activated?.machineId ?? null
        offlineMachineCredential = activated?.credential ?? null
      }
    }
  }
  let docsPageId = null
  const docsMarkdown = buildPerfDocMarkdown()
  const docsBytes = Buffer.byteLength(docsMarkdown, 'utf8')
  if (designReviewCh) {
    const existingDesign = (await owner.req('GET', `/api/community/channels/${designReviewCh.id}/messages?limit=50`).catch(() => ({ messages: [] }))).messages ?? []
    for (const msg of existingDesign) {
      const embed = (msg.embeds ?? []).find(e => e?.kind === 'alook_page' && e?.type === 'docs')
      if (embed?.id) {
        docsPageId = embed.id
        break
      }
    }
  }

  if (offlineMachineId && offlineMachineCredential && root) {
    const botsRes = await owner.req('GET', '/api/community/bots').catch(() => ({ bots: [] }))
    const existingBots = botsRes?.bots ?? []
    let botId = existingBots.find(b => b.machineId === offlineMachineId && b.isActive !== false)?.id ?? null
    if (!botId || (!docsPageId && designReviewCh)) {
      const requireFromDaemon = createRequire(resolve(root, 'src/daemon/package.json'))
      const { WebSocket } = requireFromDaemon('ws')
      const wsUrl = `${owner.baseUrl.replace(/^http/, 'ws')}/api/ws/community-machine`
      const socket = new WebSocket(wsUrl, {
        headers: { authorization: `Bearer ${offlineMachineCredential}` },
      })
      await new Promise((resolveOpen, rejectOpen) => {
        socket.once('open', resolveOpen)
        socket.once('error', rejectOpen)
      })
      try {
        socket.send(JSON.stringify({
          type: 'ready',
          hostname: 'perf-offline-host',
          platform: 'darwin',
          arch: 'arm64',
          osRelease: '24.0',
          daemonVersion: '0.1.84',
          runtimeReport: [{ id: 'codex-cli', status: 'healthy' }],
          runningAgents: [],
          capabilities: ['control-heartbeat-v1'],
        }))
        for (let i = 0; i < 20; i++) {
          const current = await owner.req('GET', '/api/community/machines?view=list').catch(() => ({ machines: [] }))
          if ((current?.machines ?? []).some(m => m.id === offlineMachineId && m.status === 'online')) break
          await new Promise(r => setTimeout(r, 100))
        }
        if (!botId) {
          const createdBot = await owner.req('POST', '/api/community/bots', {
            name: 'PerfOfflineBot',
            machineId: offlineMachineId,
            runtime: 'codex-cli',
          }).catch(() => null)
          botId = createdBot?.bot?.id ?? null
        }
        if (botId && !docsPageId && designReviewCh && serverA.discriminator) {
          const enrollRes = await fetch(`${owner.baseUrl}/api/community/daemon/enroll-agent`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${offlineMachineCredential}`,
              'content-type': 'application/json',
              origin: owner.baseUrl,
            },
            body: JSON.stringify({ agentId: botId }),
          })
          if (enrollRes.ok) {
            const { runnerKey } = await enrollRes.json()
            if (runnerKey) {
              const inv = await owner.req('POST', `/api/community/servers/${serverA.id}/invites`, { maxUses: 5 })
              const code = inv.invite?.token ?? inv.token ?? inv.invite?.code ?? inv.code
              if (code) {
                await fetch(`${owner.baseUrl}/api/community/invites/${code}/join`, {
                  method: 'POST',
                  headers: {
                    authorization: `Bearer ${runnerKey}`,
                    ...communityHeaders(owner.baseUrl),
                  },
                  body: '{}',
                }).catch(() => {})
              }
              const form = new FormData()
              form.append('file', new Blob([docsMarkdown], { type: 'text/markdown' }), 'perf-50kb-doc.md')
              const uploadRes = await fetch(`${owner.baseUrl}/api/community/channels/resolve/attachments`, {
                method: 'POST',
                headers: { authorization: `Bearer ${runnerKey}`, origin: owner.baseUrl },
                body: form,
              })
              if (uploadRes.ok) {
                const uploaded = await uploadRes.json()
                const createDocRes = await fetch(`${owner.baseUrl}/api/community/pages`, {
                  method: 'POST',
                  headers: {
                    authorization: `Bearer ${runnerKey}`,
                    'content-type': 'application/json',
                    origin: owner.baseUrl,
                  },
                  body: JSON.stringify({
                    archiveAttachmentId: uploaded.id,
                    type: 'docs',
                    title: PERF_DOC_TITLE,
                  }),
                })
                if (createDocRes.ok) {
                  const createdDoc = await createDocRes.json()
                  const channelRef = `/${serverA.name}#${serverA.discriminator}/design-review`
                  const sendRes = await fetch(`${owner.baseUrl}/api/community/channels/resolve/messages`, {
                    method: 'POST',
                    headers: {
                      authorization: `Bearer ${runnerKey}`,
                      'content-type': 'application/json',
                      origin: owner.baseUrl,
                    },
                    body: JSON.stringify({
                      channel: channelRef,
                      content: { text: 'PerfCheck 50KB Markdown Doc probe' },
                      attachments: [],
                      page: { id: createdDoc.id },
                      seenUpToSeq: 0,
                      nonce: `perfcheck-doc-${designReviewCh.id}`,
                    }),
                  })
                  if (sendRes.ok) {
                    docsPageId = createdDoc.id
                  }
                }
              }
            }
          }
        }
      } finally {
        const closed = new Promise(resolveClose => socket.once('close', resolveClose))
        socket.close()
        await closed
        for (let i = 0; i < 20; i++) {
          const current = await owner.req('GET', '/api/community/machines?view=list').catch(() => ({ machines: [] }))
          if ((current?.machines ?? []).some(m => m.id === offlineMachineId && m.status === 'offline')) break
          await new Promise(r => setTimeout(r, 100))
        }
      }
    }
  }

  return {
    offlineMachineId,
    smallCount: Math.min(smallMsgs.length, 25),
    largeCount: Math.min(largeMsgs.length, 50),
    serverA: {
      id: serverA.id,
      smallCh: smallCh.id,
      largeCh: largeCh.id,
      betaCh: betaCh.id,
      docsCh: designReviewCh?.id ?? null,
      docsPageId,
      docsBytes,
      forumCh: forumCh.id,
      forumThreadId: forumThreadIds[0] ?? null,
      threadAnchorMsgId: anchor?.id ?? null,
      threadId,
    },
    serverB: { id: serverB.id, largeCh: serverBCh.id },
    dm1: dm1.id,
    dm2: dm2.id,
    workThreads: await seedWorkThreads(owner, { machineId: offlineMachineId, root }),
  }
}

async function waitForPainted(page, channelId, minRows = 5) {
  await page.waitForFunction(
    ({ cid, min }) => {
      const surface = cid
        ? document.querySelector(`[data-slot="community-conversation-surface"][data-channel-id="${cid}"]`)
        : document.querySelector('[data-slot="community-conversation-surface"]')
      if (!surface || surface.getAttribute('aria-busy') === 'true') return false
      const scroller = surface.querySelector('[data-testid="community-message-scroller"]')
      if (!scroller || scroller.querySelector('[data-slot="skeleton"]')) return false
      return scroller.querySelectorAll('[data-msg-id]').length >= min
    },
    { cid: channelId ?? null, min: minRows },
    { timeout: 30000 },
  )
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
}

async function settleFrames(page, frames = 3) {
  await page.evaluate(
    count => new Promise(resolve => {
      let left = count
      const tick = () => {
        if (--left <= 0) resolve()
        else requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    }),
    frames,
  )
}

async function installPerfObservers(page) {
  await page.addInitScript(`
    globalThis.__name = globalThis.__name || ((fn) => fn);
    window.__uiPerfCheck = { loafs: [], shifts: [] };
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__uiPerfCheck.loafs.push({
            startTime: e.startTime,
            duration: e.duration,
            blockingDuration: e.blockingDuration ?? 0,
            scripts: Array.isArray(e.scripts) ? e.scripts.map(s => ({
              invoker: s.invoker || '',
              invokerType: s.invokerType || '',
              sourceURL: s.sourceURL || '',
              sourceFunctionName: s.sourceFunctionName || '',
              duration: s.duration ?? 0,
              forcedStyleAndLayoutDuration: s.forcedStyleAndLayoutDuration ?? 0,
            })) : [],
          });
        }
      }).observe({ type: 'long-animation-frame', buffered: false });
    } catch {}
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          const sources = Array.isArray(e.sources) ? e.sources.map(src => {
            const n = src.node;
            if (!n || !n.tagName) return '<detached>';
            const id = n.id ? '#' + n.id : '';
            const slot = n.getAttribute && (n.getAttribute('data-testid') || n.getAttribute('data-slot'));
            return n.tagName.toLowerCase() + id + (slot ? '[data-slot=' + slot + ']' : '');
          }) : [];
          window.__uiPerfCheck.shifts.push({
            value: e.value ?? 0,
            hadRecentInput: Boolean(e.hadRecentInput),
            sources,
          });
        }
      }).observe({ type: 'layout-shift', buffered: false });
    } catch {}
  `)
}

async function resetPerfBuffers(page) {
  await page.evaluate(() => {
    if (window.__uiPerfCheck) {
      window.__uiPerfCheck.loafs = []
      window.__uiPerfCheck.shifts = []
    }
  })
}

async function drainPerfBuffers(page) {
  return page.evaluate(() => {
    const store = window.__uiPerfCheck ?? { loafs: [], shifts: [] }
    const out = { loafs: [...store.loafs], shifts: [...store.shifts] }
    store.loafs = []
    store.shifts = []
    return out
  })
}

async function runSingleCdpTrace(cdp, page, scenario, fn) {
  const events = []
  const onData = ({ value }) => { if (Array.isArray(value)) events.push(...value) }
  cdp.on('Tracing.dataCollected', onData)
  await resetPerfBuffers(page)

  const totalDomNodes = await page.evaluate(() => document.getElementsByTagName('*').length)
  await cdp.send('Tracing.start', {
    traceConfig: {
      includedCategories: [
        'devtools.timeline',
        'disabled-by-default-devtools.timeline',
        'disabled-by-default-devtools.timeline.stack',
        'blink.user_timing',
      ],
    },
  })

  let result
  try {
    result = await fn()
    await settleFrames(page, 3)
  } finally {
    const done = new Promise(resolveDone => cdp.once('Tracing.tracingComplete', resolveDone))
    await cdp.send('Tracing.end')
    await done
    cdp.off('Tracing.dataCollected', onData)
  }

  const { loafs, shifts } = await drainPerfBuffers(page)
  const analysis = analyzeScenarioTrace({
    scenario,
    traceEvents: events,
    totalDomNodes,
    loafEntries: loafs,
    layoutShifts: shifts,
  })
  return { result, analysis }
}

async function withCdpTrace(cdp, page, scenario, fn, options = {}) {
  const { confirmTimingBreach = true, beforeRetry = null } = options
  const first = await runSingleCdpTrace(cdp, page, scenario, fn)
  if (!confirmTimingBreach || !isTimingOnlyFailure(first.analysis)) {
    return first
  }

  // Re-run only pure wall-clock timing breaches (LoAF > 200ms / forcedLayout > 50ms)
  // twice more and take the median so transient shared-runner CPU spikes do not flake
  // unrelated PRs while deterministic count/geometry errors fail immediately on attempt 1.
  const samples = [first.analysis]
  let lastResult = first.result
  for (let retry = 0; retry < 2; retry++) {
    if (typeof beforeRetry === 'function') await beforeRetry()
    await settleFrames(page, 3)
    const next = await runSingleCdpTrace(cdp, page, scenario, fn)
    lastResult = next.result
    samples.push(next.analysis)
  }
  return { result: lastResult, analysis: selectMedianTimingAnalysis(samples) }
}

async function sampleCdpMetrics(cdp) {
  try { await cdp.send('HeapProfiler.collectGarbage') } catch {}
  const { metrics } = await cdp.send('Performance.getMetrics')
  const map = new Map(metrics.map(m => [m.name, m.value]))
  return {
    nodes: Math.round(map.get('Nodes') ?? 0),
    listeners: Math.round(map.get('JSEventListeners') ?? 0),
  }
}

export async function runQuickSwitcherProbe({
  page,
  cdp,
  coveredSurfaces,
  scenarioTraces,
  leakProbes,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withCdpTrace,
  sampleCdpMetricsFn = sampleCdpMetrics,
}) {
  const triggerBtn = page.locator('[data-testid="community-server-rail-quick-switcher"]:visible').first()
  if (!(await triggerBtn.count())) return

  const dialog = page.locator('[data-slot="quick-switcher-dialog"]').first()
  const input = dialog.locator('[role="combobox"]').first()

  const ensureClosed = async () => {
    if (await dialog.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
      await settleFramesFn(page, 2)
    }
  }

  // Warm up once before tracing so directory cache & portal animation settle cleanly
  await triggerBtn.click()
  await input.waitFor({ state: 'visible', timeout: 8000 })
  await settleFramesFn(page, 2)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden', timeout: 5000 })
  await settleFramesFn(page, 2)

  coveredSurfaces.add('quick_switcher')
  const { analysis } = await withCdpTraceFn(
    cdp,
    page,
    'quick_switcher_spotlight',
    async () => {
      await triggerBtn.click()
      await input.waitFor({ state: 'visible', timeout: 8000 })
      await settleFramesFn(page, 2)
      await page.keyboard.type('prfl', { delay: 12 })
      await settleFramesFn(page, 2)
      await page.keyboard.press('ArrowDown')
      await settleFramesFn(page, 2)
      await page.keyboard.press('ArrowUp')
      await settleFramesFn(page, 2)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: 5000 })
      await settleFramesFn(page, 2)
    },
    { beforeRetry: ensureClosed },
  )
  scenarioTraces.push(analysis)

  // 4-cycle open -> fuzzy type -> arrow nav -> close leak probe
  const switcherSamples = []
  for (let c = 1; c <= 4; c++) {
    await triggerBtn.click()
    await input.waitFor({ state: 'visible', timeout: 8000 })
    await page.keyboard.type('prfl', { delay: 8 })
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden', timeout: 5000 })
    await settleFramesFn(page, 2)
    const m = await sampleCdpMetricsFn(cdp)
    switcherSamples.push({ cycle: c, ...m })
  }
  leakProbes.push(analyzeNavigationLeak({ cycleName: 'quick_switcher_open_close', samples: switcherSamples }))
}

export async function runOfflineMachineAlertProbe({
  page,
  cdp,
  coveredSurfaces,
  scenarioTraces,
  leakProbes,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withCdpTrace,
  sampleCdpMetricsFn = sampleCdpMetrics,
}) {
  const triggerBtn = page.locator('[data-testid="community-server-rail-offline-machines"]').first()
  if ((await triggerBtn.count()) === 0) return

  const popover = page.locator('[data-testid="community-server-rail-offline-machines-popover"]').first()
  const ensureClosed = async () => {
    if (await popover.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape')
      await popover.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
      await settleFramesFn(page, 2)
    }
  }

  // Warm up once before tracing so portal animation settles cleanly
  await triggerBtn.click()
  await popover.waitFor({ state: 'visible', timeout: 8000 })
  await settleFramesFn(page, 2)
  await page.keyboard.press('Escape')
  await popover.waitFor({ state: 'hidden', timeout: 5000 })
  await settleFramesFn(page, 2)

  coveredSurfaces.add('offline_machine_alert')
  const { analysis } = await withCdpTraceFn(
    cdp,
    page,
    'offline_machine_alert_popover',
    async () => {
      await triggerBtn.click()
      await popover.waitFor({ state: 'visible', timeout: 8000 })
      await settleFramesFn(page, 2)
      await page.keyboard.press('Escape')
      await popover.waitFor({ state: 'hidden', timeout: 5000 })
      await settleFramesFn(page, 2)
    },
    { beforeRetry: ensureClosed },
  )
  scenarioTraces.push(analysis)

  // 4-cycle open -> close leak probe
  const alertSamples = []
  for (let c = 1; c <= 4; c++) {
    await triggerBtn.click()
    await popover.waitFor({ state: 'visible', timeout: 8000 })
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden', timeout: 5000 })
    await settleFramesFn(page, 2)
    const m = await sampleCdpMetricsFn(cdp)
    alertSamples.push({ cycle: c, ...m })
  }
  leakProbes.push(analyzeNavigationLeak({ cycleName: 'offline_machine_alert_open_close', samples: alertSamples }))
}

export async function runMobileViewportNavigation({
  page,
  cdp,
  baseUrl,
  dataset,
  coveredSurfaces,
  scenarioTraces,
  waitForPaintedFn = waitForPainted,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withCdpTrace,
}) {
  await page.setViewportSize({ width: 390, height: 844 })
  try {
    await page.goto(`${baseUrl}/c/channels/${dataset.serverA.id}/${dataset.serverA.largeCh}`, { waitUntil: 'domcontentloaded', timeout: 60000 })
    await waitForPaintedFn(page, dataset.serverA.largeCh, 5)
    await settleFramesFn(page, 3)

    const backBtn = page.locator('header button[aria-label="Back"]:visible').first()
    if (await backBtn.count()) {
      const betaMobileRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.betaCh}"]:visible`).first()
      const largeMobileRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.largeCh}"]:visible`).first()

      await backBtn.click()
      await betaMobileRow.waitFor({ state: 'visible', timeout: 15000 })
      await settleFramesFn(page, 2)
      await betaMobileRow.click()
      await waitForPaintedFn(page, dataset.serverA.betaCh, 5)
      await settleFramesFn(page, 3)
      await backBtn.click()
      await largeMobileRow.waitFor({ state: 'visible', timeout: 15000 })
      await settleFramesFn(page, 2)
      await largeMobileRow.click()
      await waitForPaintedFn(page, dataset.serverA.largeCh, 5)
      await settleFramesFn(page, 3)

      coveredSurfaces.add('mobile_viewport')
      const { analysis } = await withCdpTraceFn(cdp, page, 'mobile_viewport_navigation', async () => {
        const scrollerBox = await page.locator('[data-slot="community-conversation-surface"]:visible [data-testid="community-message-scroller"]').first().boundingBox()
        if (scrollerBox) {
          await page.mouse.move(scrollerBox.x + scrollerBox.width / 2, scrollerBox.y + scrollerBox.height / 2)
          for (let i = 0; i < 4; i++) {
            await page.mouse.wheel(0, -240)
            await settleFramesFn(page, 2)
          }
        }
        await backBtn.click()
        await betaMobileRow.waitFor({ state: 'visible', timeout: 15000 })
        await settleFramesFn(page, 2)
        await betaMobileRow.click()
        await waitForPaintedFn(page, dataset.serverA.betaCh, 5)
      })
      scenarioTraces.push(analysis)
    }
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 })
  }
}

export async function collectCommunityBootJsChunks(page) {
  return page.evaluate(() => {
    const entries = performance.getEntriesByType('resource')
    const seen = new Map()
    for (const entry of entries) {
      if (!entry || typeof entry.name !== 'string') continue
      let pathname = ''
      try {
        pathname = new URL(entry.name, location.href).pathname
      } catch {
        continue
      }
      if (!pathname.startsWith('/_next/static/chunks/') || !pathname.endsWith('.js')) continue
      const name = pathname.slice(pathname.lastIndexOf('/') + 1)
      if (!seen.has(name)) {
        seen.set(name, {
          name,
          decodedBytes: Number(entry.decodedBodySize ?? 0),
          transferBytes: Number(entry.transferSize ?? 0),
        })
      }
    }
    return [...seen.values()]
  })
}

export const HOME_MODULE_ROUTE_PATHS = [
  '/c/me/friends',
  '/c/me/machines',
  '/c/me/bots',
  '/c/me/schedule',
  '/c/me/privacy',
]

export async function runHomeModuleRoutesProbe({
  page,
  cdp,
  coveredSurfaces,
  scenarioTraces,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withCdpTrace,
}) {
  const presentLinks = []
  for (const href of HOME_MODULE_ROUTE_PATHS) {
    const loc = page.locator(`a[href="${href}"]:visible`).first()
    if (await loc.count()) presentLinks.push({ href, loc })
  }
  if (presentLinks.length < HOME_MODULE_ROUTE_PATHS.length) return

  const navigateRoute = async ({ href, loc }) => {
    await loc.click()
    await page.waitForFunction(
      expected => window.location.pathname === expected,
      href,
      { timeout: 15000 },
    )
    await settleFramesFn(page, 2)
  }

  // Warm each Home module route once (loads lazy route chunks for /c/me/schedule and /c/me/privacy)
  for (const item of presentLinks) {
    await navigateRoute(item)
  }

  coveredSurfaces.add('home_module_routes')
  const { analysis } = await withCdpTraceFn(cdp, page, 'home_module_routes', async () => {
    for (const item of presentLinks) {
      await navigateRoute(item)
    }
  })
  scenarioTraces.push(analysis)
}

export async function runDocsSheetProbe({
  page,
  cdp,
  dataset,
  coveredSurfaces,
  scenarioTraces,
  waitForPaintedFn = waitForPainted,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withCdpTrace,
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

export async function runRuntimeProbe({ root, webUrl }) {
  const baseUrl = assertLocalUrl(webUrl)
  const requireFromWeb = createRequire(resolve(root, 'src/web/package.json'))
  const { chromium } = requireFromWeb('@playwright/test')

  console.error(`[ui-perf-check] Seeding runtime dataset on ${baseUrl}...`)
  const dataset = await seedDataset(baseUrl, root)

  const browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  await installPerfObservers(page)

  const cdp = await context.newCDPSession(page)
  await cdp.send('Performance.enable')

  const coveredSurfaces = new Set()
  const scenarioTraces = []
  const scalingProbes = []
  const leakProbes = []
  let cssomAnalysis = null
  let communityBootBundle = null
  let communityBootApis = null
  let resizeGeometry = null
  let sidebarDragGeometry = null
  let docsSheetProbe = null
  const runtimeErrors = []

  page.on('pageerror', err => runtimeErrors.push(`pageerror: ${err.message}`))

  if (dataset.offlineMachineId) {
    const targetMachineId = dataset.offlineMachineId
    await page.route('**/api/community/machines?view=list', async route => {
      const response = await route.fetch()
      if (!response.ok()) {
        await route.fulfill({ response })
        return
      }
      const body = await response.json()
      const backdated = new Date(Date.now() - 4 * 60 * 1000).toISOString()
      if (Array.isArray(body?.machines)) {
        body.machines = body.machines.map(machine => (
          machine?.id === targetMachineId && machine.status === 'offline'
            ? { ...machine, lastSeenAt: backdated }
            : machine
        ))
      }
      await route.fulfill({ response, json: body })
    })
  }

  try {
    // Sign in via browser API
    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' })
    const authRes = await page.evaluate(async ({ email, password }) => {
      const r = await fetch('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      })
      return { ok: r.ok, status: r.status }
    }, { email: OWNER_EMAIL, password: BENCH_PASSWORD })
    if (!authRes.ok) throw new Error(`Browser sign-in failed: ${authRes.status}`)

    // 1. Navigate to small channel (25 messages — fills viewport) -> measure DOM & mounted rows
    const smallUrl = `${baseUrl}/c/channels/${dataset.serverA.id}/${dataset.serverA.smallCh}`
    const bootApiRequests = []
    const baseOrigin = new URL(baseUrl).origin
    const onBootRequest = req => {
      try {
        const parsed = new URL(req.url())
        if (parsed.origin !== baseOrigin) return
        if (!parsed.pathname.startsWith('/api/community/') && !parsed.pathname.startsWith('/api/work/')) return
        if (/\/(?:avatar|icon|attachments)(?:\/|$)/.test(parsed.pathname)) return
        bootApiRequests.push({
          method: req.method(),
          pathname: parsed.pathname,
          search: parsed.search,
        })
      } catch {}
    }
    page.on('request', onBootRequest)
    try {
      await page.goto(smallUrl, { waitUntil: 'domcontentloaded', timeout: 60000 })
      await waitForPainted(page, dataset.serverA.smallCh, 5)
      await settleFrames(page, 4)
    } finally {
      page.off('request', onBootRequest)
    }
    const bootChunks = await collectCommunityBootJsChunks(page)
    communityBootBundle = analyzeCommunityBootBundle({ route: '/c', chunks: bootChunks })
    communityBootApis = analyzeCommunityBootApis({ route: '/c/channels/*', requests: bootApiRequests })
    const smallSnap = await page.evaluate(() => ({
      domNodes: document.getElementsByTagName('*').length,
      mountedRows: document.querySelectorAll('[data-testid="community-message-scroller"] [data-msg-id]').length,
    }))

    // 2. Navigate to large channel (50 messages, ΔN = 25) -> measure DOM & mounted rows
    await page.locator(`[data-testid="community-channel-row-${dataset.serverA.largeCh}"]`).click()
    await waitForPainted(page, dataset.serverA.largeCh, 5)
    await settleFrames(page, 4)
    const largeSnap = await page.evaluate(() => ({
      domNodes: document.getElementsByTagName('*').length,
      mountedRows: document.querySelectorAll('[data-testid="community-message-scroller"] [data-msg-id]').length,
    }))

    coveredSurfaces.add('channel_message_list')
    scalingProbes.push(
      analyzeListScaling({
        surface: 'channel_message_list',
        smallItems: dataset.smallCount,
        smallDomNodes: smallSnap.domNodes,
        smallMountedRows: smallSnap.mountedRows,
        largeItems: dataset.largeCount,
        largeDomNodes: largeSnap.domNodes,
        largeMountedRows: largeSnap.mountedRows,
      }),
    )

    // 3. Live CSSOM audit on `/c`
    coveredSurfaces.add('community_shell_cssom')
    const liveCssom = await page.evaluate(() => {
      const rootHasRules = []
      const containerRules = []
      const walk = list => {
        for (const r of Array.from(list || [])) {
          if (r.selectorText && /:has\(/i.test(r.selectorText)) {
            if (/(?:^|[\s>+~,(])(?:html|body|:root|\*|\[data-community-shell[^\]]*\]|\[data-community-startup-frame[^\]]*\])(?:\[[^\]]*\]|\.[a-zA-Z0-9_-]+|:[a-zA-Z-]+(?:\([^)]*\))?)*:has\(/i.test(r.selectorText)) {
              rootHasRules.push(r.selectorText)
            }
          }
          const ctor = r.constructor && r.constructor.name
          if (ctor === 'CSSContainerRule' || (r.cssText && r.cssText.trim().startsWith('@container'))) {
            const cond = r.conditionText || r.cssText.slice(0, r.cssText.indexOf('{')).replace(/^@container\s*/i, '').trim()
            const nameMatch = cond.match(/^([a-zA-Z_-][a-zA-Z0-9_-]*)\s*\(/)
            containerRules.push({ name: nameMatch ? nameMatch[1] : null, condition: cond })
          }
          if (r.cssRules) walk(r.cssRules)
        }
      }
      for (const sheet of Array.from(document.styleSheets)) {
        try { walk(sheet.cssRules) } catch {}
      }
      const activeContainers = new Set()
      for (const el of Array.from(document.querySelectorAll('*'))) {
        const cn = getComputedStyle(el).containerName
        if (cn && cn !== 'none') {
          for (const part of cn.split(/\s+/)) activeContainers.add(part)
        }
      }
      const UNRELATED_CONTAINER_NAMES = /^(?:vjs|video|media|plyr|landing|billing)/i
      const leakedContainerRules = containerRules.filter(
        r => r.name && !activeContainers.has(r.name) && UNRELATED_CONTAINER_NAMES.test(r.name),
      )
      return {
        rootHasRules: [...new Set(rootHasRules)],
        leakedContainerRules,
        totalContainerRules: containerRules.length,
      }
    })
    cssomAnalysis = analyzeLiveCssom({
      route: '/c',
      rootHasRules: liveCssom.rootHasRules,
      leakedContainerRules: liveCssom.leakedContainerRules,
    })

    // Warm up channel B in cache first so traced switches measure warm interaction
    await page.locator(`[data-testid="community-channel-row-${dataset.serverA.betaCh}"]`).click()
    await waitForPainted(page, dataset.serverA.betaCh, 5)
    await page.locator(`[data-testid="community-channel-row-${dataset.serverA.largeCh}"]`).click()
    await waitForPainted(page, dataset.serverA.largeCh, 5)

    // 4. Traced warm_channel_switch
    coveredSurfaces.add('channel_switch')
    {
      const { analysis } = await withCdpTrace(cdp, page, 'warm_channel_switch', async () => {
        await page.locator(`[data-testid="community-channel-row-${dataset.serverA.betaCh}"]`).click()
        await waitForPainted(page, dataset.serverA.betaCh, 5)
        await page.locator(`[data-testid="community-channel-row-${dataset.serverA.largeCh}"]`).click()
        await waitForPainted(page, dataset.serverA.largeCh, 5)
      })
      scenarioTraces.push(analysis)
    }

    // 5. Traced message_hover_sweep (O(1) local interaction)
    coveredSurfaces.add('message_hover')
    {
      const hoverBoxes = await page.evaluate(() => {
        const scroller = document.querySelector('[data-testid="community-message-scroller"]')
        if (!scroller) return []
        const sr = scroller.getBoundingClientRect()
        const rows = Array.from(scroller.querySelectorAll('[data-msg-id]'))
        return rows
          .map(r => r.getBoundingClientRect())
          .filter(b => b.width > 10 && b.height > 10 && b.top >= sr.top + 8 && b.bottom <= sr.bottom - 8)
          .slice(0, 8)
          .map(b => ({ x: Math.round(b.left + Math.min(120, b.width * 0.4)), y: Math.round(b.top + b.height / 2) }))
      })
      const { analysis } = await withCdpTrace(cdp, page, 'message_hover_sweep', async () => {
        for (const pt of hoverBoxes) {
          await page.mouse.move(pt.x, pt.y)
          await settleFrames(page, 2)
        }
      })
      scenarioTraces.push(analysis)
    }

    // 6. Traced message_click (O(1) local interaction)
    coveredSurfaces.add('message_click')
    {
      const clickBox = await page.evaluate(() => {
        const scroller = document.querySelector('[data-testid="community-message-scroller"]')
        if (!scroller) return null
        const sr = scroller.getBoundingClientRect()
        const rows = Array.from(scroller.querySelectorAll('[data-msg-id]'))
        for (const r of rows) {
          const b = r.getBoundingClientRect()
          if (b.width > 10 && b.height > 10 && b.top >= sr.top + 12 && b.bottom <= sr.bottom - 12) {
            return { x: Math.round(b.left + Math.min(140, b.width * 0.45)), y: Math.round(b.top + b.height / 2) }
          }
        }
        return null
      })
      if (clickBox) {
        const { analysis } = await withCdpTrace(cdp, page, 'message_click', async () => {
          await page.mouse.click(clickBox.x, clickBox.y)
          await settleFrames(page, 2)
        })
        scenarioTraces.push(analysis)
      }
    }

    // 7. Traced composer_typing (O(1) local interaction)
    coveredSurfaces.add('composer_typing')
    {
      const editor = page.locator('[data-testid="community-composer-input"]').first()
      if (await editor.count()) {
        const clearComposer = async () => {
          await editor.click()
          await page.keyboard.press('Meta+A').catch(() => {})
          await page.keyboard.press('Control+A').catch(() => {})
          await page.keyboard.press('Backspace').catch(() => {})
        }
        await editor.click()
        const { analysis } = await withCdpTrace(
          cdp,
          page,
          'composer_typing',
          async () => {
            await page.keyboard.type('Checking O(1) style recalc!', { delay: 12 })
            await settleFrames(page, 2)
          },
          { beforeRetry: clearComposer },
        )
        scenarioTraces.push(analysis)
        await clearComposer()
      }
    }

    // 8. Traced message_list_scroll (O(1) local interaction)
    coveredSurfaces.add('message_scroll')
    {
      const scrollerBox = await page.locator('[data-testid="community-message-scroller"]').first().boundingBox()
      if (scrollerBox) {
        await page.mouse.move(scrollerBox.x + scrollerBox.width / 2, scrollerBox.y + scrollerBox.height / 2)
        const { analysis } = await withCdpTrace(cdp, page, 'message_list_scroll', async () => {
          for (let i = 0; i < 8; i++) {
            await page.mouse.wheel(0, -240)
            await settleFrames(page, 2)
          }
          for (let i = 0; i < 8; i++) {
            await page.mouse.wheel(0, 240)
            await settleFrames(page, 2)
          }
        })
        scenarioTraces.push(analysis)
      }
    }

    // 9. Traced thread_panel_toggle + K-cycle thread leak probe
    if (dataset.serverA.threadAnchorMsgId) {
      const triggerSel = `[data-testid="community-thread-indicator-${dataset.serverA.threadAnchorMsgId}"]`
      const closeSel = '[data-testid="community-thread-split-close"]'
      if (await page.locator(triggerSel).count()) {
        coveredSurfaces.add('thread_split_panel')
        // Warmup thread once
        await page.locator(triggerSel).click()
        await page.locator('[data-testid="community-thread-split-panel"]').waitFor({ state: 'visible', timeout: 10000 })
        await page.locator(closeSel).click()
        await page.locator('[data-testid="community-thread-split-panel"]').waitFor({ state: 'hidden', timeout: 10000 })

        const { analysis } = await withCdpTrace(cdp, page, 'thread_panel_toggle', async () => {
          await page.locator(triggerSel).click()
          await page.locator('[data-testid="community-thread-split-panel"]').waitFor({ state: 'visible', timeout: 10000 })
          await settleFrames(page, 3)
          await page.locator(closeSel).click()
          await page.locator('[data-testid="community-thread-split-panel"]').waitFor({ state: 'hidden', timeout: 10000 })
        })
        scenarioTraces.push(analysis)

        const threadSamples = []
        for (let c = 1; c <= 4; c++) {
          await page.locator(triggerSel).click()
          await page.locator('[data-testid="community-thread-split-panel"]').waitFor({ state: 'visible', timeout: 10000 })
          await page.locator(closeSel).click()
          await page.locator('[data-testid="community-thread-split-panel"]').waitFor({ state: 'hidden', timeout: 10000 })
          await settleFrames(page, 2)
          const m = await sampleCdpMetrics(cdp)
          threadSamples.push({ cycle: c, ...m })
        }
        leakProbes.push(analyzeNavigationLeak({ cycleName: 'thread_open_close', samples: threadSamples }))
      }
    }

    // 10. Traced popover_inbox_toggle
    {
      const inboxBtn = page.locator('[data-testid="community-inbox-trigger"]').first()
      if (await inboxBtn.count()) {
        coveredSurfaces.add('inbox_popover')
        const { analysis } = await withCdpTrace(cdp, page, 'popover_inbox_toggle', async () => {
          await inboxBtn.click()
          await page.locator('[data-testid="community-inbox-tab-list"]').waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
          await settleFrames(page, 2)
          await page.keyboard.press('Escape')
          await page.locator('[data-testid="community-inbox-tab-list"]').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
        })
        scenarioTraces.push(analysis)
      }
    }

    // 11. Traced settings_modal_toggle
    {
      const settingsBtn = page.locator('[data-testid="community-user-settings-open"]').first()
      if (await settingsBtn.count()) {
        coveredSurfaces.add('settings_modal')
        const { analysis } = await withCdpTrace(cdp, page, 'settings_modal_toggle', async () => {
          await settingsBtn.click()
          await page.locator('[data-testid="community-settings-shell"]').waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
          await settleFrames(page, 2)
          await page.locator('[data-testid="community-settings-close"]').click()
          await page.locator('[data-testid="community-settings-shell"]').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
        })
        scenarioTraces.push(analysis)
      }
    }

    // 11b. Traced quick_switcher_spotlight (open, fuzzy type, arrow nav, close) + 4-cycle leak probe
    await runQuickSwitcherProbe({
      page,
      cdp,
      coveredSurfaces,
      scenarioTraces,
      leakProbes,
    })

    // 11c. Traced offline_machine_alert_popover (open, inspect, close) + 4-cycle leak probe
    await runOfflineMachineAlertProbe({
      page,
      cdp,
      coveredSurfaces,
      scenarioTraces,
      leakProbes,
    })

    // 12. Traced warm_server_switch + K-cycle server switch leak probe
    {
      const srvBBtn = page.locator(`[data-testid="community-server-icon-${dataset.serverB.id}"]`).first()
      const srvABtn = page.locator(`[data-testid="community-server-icon-${dataset.serverA.id}"]`).first()
      if (await srvBBtn.count() && await srvABtn.count()) {
        coveredSurfaces.add('server_switch')
        await srvBBtn.click()
        await page.locator(`[data-testid="community-channel-row-${dataset.serverB.largeCh}"]`).waitFor({ state: 'visible', timeout: 15000 })
        await page.locator(`[data-testid="community-channel-row-${dataset.serverB.largeCh}"]`).click()
        await waitForPainted(page, dataset.serverB.largeCh, 5)
        await srvABtn.click()
        await waitForPainted(page, dataset.serverA.largeCh, 5)

        const { analysis } = await withCdpTrace(cdp, page, 'warm_server_switch', async () => {
          await srvBBtn.click()
          await waitForPainted(page, dataset.serverB.largeCh, 5)
          await srvABtn.click()
          await waitForPainted(page, dataset.serverA.largeCh, 5)
        })
        scenarioTraces.push(analysis)

        const srvSamples = []
        for (let c = 1; c <= 4; c++) {
          await srvBBtn.click()
          await waitForPainted(page, dataset.serverB.largeCh, 5)
          await srvABtn.click()
          await waitForPainted(page, dataset.serverA.largeCh, 5)
          await settleFrames(page, 2)
          const m = await sampleCdpMetrics(cdp)
          srvSamples.push({ cycle: c, ...m })
        }
        leakProbes.push(analyzeNavigationLeak({ cycleName: 'server_switch', samples: srvSamples }))
      }
    }

    // 13. Traced window_width_resize + transient Frame-1 vs Frame-3 sidebar bounce check
    {
      coveredSurfaces.add('window_resize')
      const widths = [1400, 1200, 1000, 1150, 1400]
      let sidebarBounceMaxPx = 0
      let userBarDesyncMaxPx = 0
      const shellTops = []

      await page.setViewportSize({ width: 1400, height: 900 })
      await page.waitForTimeout(150)

      const baselineOffset = await page.evaluate(() => {
        const sb = document.querySelector('[data-alook="shell-sidebar"]')?.getBoundingClientRect()
        const ub = document.querySelector('[data-testid="community-user-bar"]')?.getBoundingClientRect()
        return sb && ub ? ub.right - sb.right : 0
      })

      await page.evaluate((baseOff) => {
        window.__uiPerfArmResize = () => {
          const readGeom = () => {
            const sidebar = document.querySelector('[data-alook="shell-sidebar"]')
            const userBar = document.querySelector('[data-testid="community-user-bar"]')
            const shell = document.querySelector('[data-slot="community-shell-root"]')
            const sbRect = sidebar?.getBoundingClientRect()
            const ubRect = userBar?.getBoundingClientRect()
            const shRect = shell?.getBoundingClientRect()
            return {
              sidebarW: sbRect ? sbRect.width : null,
              sidebarRight: sbRect ? sbRect.right : null,
              userBarRight: ubRect ? ubRect.right : null,
              shellTop: shRect ? shRect.top : null,
            }
          }
          window.__uiPerfResizePromise = new Promise(resolve => {
            let done = false
            const finish = f1 => {
              if (done) return
              done = true
              requestAnimationFrame(() => {
                setTimeout(() => {
                  const f3 = readGeom()
                  const f1Off = f1.sidebarRight !== null && f1.userBarRight !== null ? f1.userBarRight - f1.sidebarRight : baseOff
                  const f3Off = f3.sidebarRight !== null && f3.userBarRight !== null ? f3.userBarRight - f3.sidebarRight : baseOff
                  resolve({
                    sidebarBouncePx: f1.sidebarW !== null && f3.sidebarW !== null ? Math.abs(f1.sidebarW - f3.sidebarW) : 0,
                    userBarDesyncPx: Math.max(Math.abs(f1Off - baseOff), Math.abs(f3Off - baseOff)),
                    shellTop: f3.shellTop,
                  })
                }, 70)
              })
            }
            const onResize = () => finish(readGeom())
            window.addEventListener('resize', onResize, { once: true })
            setTimeout(() => { window.removeEventListener('resize', onResize); finish(readGeom()) }, 1500)
          })
        }
      }, baselineOffset)

      const { analysis } = await withCdpTrace(cdp, page, 'window_width_resize', async () => {
        for (let i = 1; i < widths.length; i++) {
          await page.evaluate(() => window.__uiPerfArmResize())
          await page.setViewportSize({ width: widths[i], height: 900 })
          const r = await page.evaluate(() => window.__uiPerfResizePromise)
          sidebarBounceMaxPx = Math.max(sidebarBounceMaxPx, r.sidebarBouncePx)
          userBarDesyncMaxPx = Math.max(userBarDesyncMaxPx, r.userBarDesyncPx)
          if (r.shellTop !== null) shellTops.push(r.shellTop)
        }
      })
      const shellTopDriftPx = shellTops.length >= 2 ? Math.max(...shellTops) - Math.min(...shellTops) : 0
      scenarioTraces.push(analysis)
      resizeGeometry = analyzeResizeGeometry({ sidebarBounceMaxPx, shellTopDriftPx, userBarDesyncMaxPx })
    }

    // 13b. Traced sidebar_drag_resize (toggle Inbox first, then off-center ±3px hit-zone drag + post-drag channel-switch UserBar check)
    {
      const handleLoc = page.locator('[data-alook="app-surface"] [data-slot="resizable-handle"]:visible').first()
      if (await handleLoc.count()) {
        coveredSurfaces.add('sidebar_drag_resize')
        // Exercise open/close Inbox immediately before sidebar drag to catch Inbox overlay/pointer-capture regressions
        const inboxTrigger = page.locator('[data-testid="community-inbox-trigger"]').first()
        if (await inboxTrigger.count()) {
          await inboxTrigger.click()
          await page.locator('[data-testid="community-inbox-tab-list"]').waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
          await settleFrames(page, 2)
          await page.keyboard.press('Escape')
          await page.locator('[data-testid="community-inbox-tab-list"]').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
          await settleFrames(page, 2)
        }
        const readSidebarUserBar = () => page.evaluate(() => {
          const sb = document.querySelector('[data-alook="shell-sidebar"]')?.getBoundingClientRect()
          const ub = document.querySelector('[data-testid="community-user-bar"]')?.getBoundingClientRect()
          return {
            sidebarW: sb ? sb.width : 0,
            sidebarRight: sb ? sb.right : 0,
            userBarRight: ub ? ub.right : 0,
          }
        })
        const initGeom = await readSidebarUserBar()
        const baselineOffset = initGeom.userBarRight - initGeom.sidebarRight
        let widthAfterForward = initGeom.sidebarW
        let widthAfterReturn = initGeom.sidebarW
        let dragUserBarDesyncMaxPx = 0
        let postSwitchUserBarDesyncPx = 0

        // Engage pointerdown + first pointermove before tracing so react-resizable-panels's
        // one-time global cursor stylesheet (`*, *:hover { cursor: ew-resize !important }`)
        // and body user-select lock do not mask per-frame pointermove regressions.
        // Keep the total forward drag (+36px) strictly inside the sidebar's unclamped
        // maxSize headroom (~+43px) so react-resizable-panels does not swap the global
        // cursor rule (`ew-resize` -> `w-resize`) at the clamp boundary mid-trace.
        const box1 = await handleLoc.boundingBox()
        let dragStartX = 0
        let dragStartY = 0
        if (box1) {
          dragStartX = Math.round(box1.x + box1.width / 2 + 3)
          dragStartY = Math.round(box1.y + box1.height / 2)
          await page.mouse.move(dragStartX, dragStartY)
          await page.mouse.down()
          await page.mouse.move(dragStartX + 4, dragStartY)
          await settleFrames(page, 2)
        }
        const { analysis } = await withCdpTrace(cdp, page, 'sidebar_drag_resize', async () => {
          if (box1) {
            for (let step = 2; step <= 9; step++) {
              await page.mouse.move(dragStartX + step * 4, dragStartY)
              await settleFrames(page, 1)
              if (step % 4 === 0) {
                const g = await readSidebarUserBar()
                dragUserBarDesyncMaxPx = Math.max(dragUserBarDesyncMaxPx, Math.abs((g.userBarRight - g.sidebarRight) - baselineOffset))
              }
            }
            const afterFwd = await readSidebarUserBar()
            widthAfterForward = afterFwd.sidebarW
            dragUserBarDesyncMaxPx = Math.max(dragUserBarDesyncMaxPx, Math.abs((afterFwd.userBarRight - afterFwd.sidebarRight) - baselineOffset))
          }
        }, { confirmTimingBreach: false })
        await page.mouse.up()
        await settleFrames(page, 2)
        const settledFwd = await readSidebarUserBar()
        widthAfterForward = settledFwd.sidebarW
        dragUserBarDesyncMaxPx = Math.max(dragUserBarDesyncMaxPx, Math.abs((settledFwd.userBarRight - settledFwd.sidebarRight) - baselineOffset))

        // Return off-center (-3px) drag to verify opposite hit-zone edge also unlocks & resizes cleanly
        const box2 = await handleLoc.boundingBox()
        if (box2) {
          const startX = Math.round(box2.x + box2.width / 2 - 3)
          const startY = Math.round(box2.y + box2.height / 2)
          await page.mouse.move(startX, startY)
          await page.mouse.down()
          for (let step = 1; step <= 8; step++) {
            await page.mouse.move(startX - step * 4, startY)
            await settleFrames(page, 1)
            if (step % 4 === 0) {
              const g = await readSidebarUserBar()
              dragUserBarDesyncMaxPx = Math.max(dragUserBarDesyncMaxPx, Math.abs((g.userBarRight - g.sidebarRight) - baselineOffset))
            }
          }
          await page.mouse.up()
          await settleFrames(page, 2)
          const afterRet = await readSidebarUserBar()
          widthAfterReturn = afterRet.sidebarW
          dragUserBarDesyncMaxPx = Math.max(dragUserBarDesyncMaxPx, Math.abs((afterRet.userBarRight - afterRet.sidebarRight) - baselineOffset))
        }

        // Trigger Inbox toggle + channel-switch re-renders after drag to catch UserBar snap-back desync
        if (await inboxTrigger.count()) {
          await inboxTrigger.click()
          await page.locator('[data-testid="community-inbox-tab-list"]').waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
          await settleFrames(page, 2)
          const afterInboxOpen = await readSidebarUserBar()
          postSwitchUserBarDesyncPx = Math.max(postSwitchUserBarDesyncPx, Math.abs((afterInboxOpen.userBarRight - afterInboxOpen.sidebarRight) - baselineOffset))
          await page.keyboard.press('Escape')
          await page.locator('[data-testid="community-inbox-tab-list"]').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
          await settleFrames(page, 2)
          const afterInboxClose = await readSidebarUserBar()
          postSwitchUserBarDesyncPx = Math.max(postSwitchUserBarDesyncPx, Math.abs((afterInboxClose.userBarRight - afterInboxClose.sidebarRight) - baselineOffset))
        }

        await page.locator(`[data-testid="community-channel-row-${dataset.serverA.betaCh}"]`).click()
        await waitForPainted(page, dataset.serverA.betaCh, 5)
        await settleFrames(page, 2)
        const afterSwitch1 = await readSidebarUserBar()
        postSwitchUserBarDesyncPx = Math.max(postSwitchUserBarDesyncPx, Math.abs((afterSwitch1.userBarRight - afterSwitch1.sidebarRight) - baselineOffset))

        await page.locator(`[data-testid="community-channel-row-${dataset.serverA.largeCh}"]`).click()
        await waitForPainted(page, dataset.serverA.largeCh, 5)
        await settleFrames(page, 2)
        const afterSwitch2 = await readSidebarUserBar()
        postSwitchUserBarDesyncPx = Math.max(postSwitchUserBarDesyncPx, Math.abs((afterSwitch2.userBarRight - afterSwitch2.sidebarRight) - baselineOffset))

        scenarioTraces.push(analysis)
        sidebarDragGeometry = analyzeSidebarDragGeometry({
          edgeDragDeltaPx: widthAfterForward - initGeom.sidebarW,
          returnDragDeltaPx: widthAfterForward - widthAfterReturn,
          expectedMinDeltaPx: 20,
          userBarDesyncMaxPx: dragUserBarDesyncMaxPx,
          postSwitchUserBarDesyncPx,
        })
      }
    }

    // 14. Traced member_sidebar_toggle
    {
      const memberBtn = page.locator('header button[aria-label="Member list"]:visible').first()
      if (await memberBtn.count()) {
        // Warm toggle once
        await memberBtn.click()
        await page.locator('[data-testid^="community-member-row-"]:visible').first().waitFor({ state: 'visible', timeout: 10000 })
        await settleFrames(page, 2)
        await page.keyboard.press('Escape')
        await page.locator('[data-testid^="community-member-row-"]:visible').first().waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {})
        await settleFrames(page, 2)

        coveredSurfaces.add('member_sidebar')
        const { analysis } = await withCdpTrace(cdp, page, 'member_sidebar_toggle', async () => {
          await memberBtn.click()
          await page.locator('[data-testid^="community-member-row-"]:visible').first().waitFor({ state: 'visible', timeout: 10000 })
          await settleFrames(page, 3)
          await page.keyboard.press('Escape')
          await page.locator('[data-testid^="community-member-row-"]:visible').first().waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {})
        })
        scenarioTraces.push(analysis)
      }
    }

    // 15. Traced forum_channel_switch_and_scroll
    if (dataset.serverA.forumCh) {
      const forumRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.forumCh}"]`).first()
      const largeRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.largeCh}"]`).first()
      if (await forumRow.count()) {
        // Warm forum channel once
        await forumRow.click()
        await page.locator('[data-testid="community-forum-post-list"]').waitFor({ state: 'visible', timeout: 15000 })
        await page.locator('[data-testid^="community-forum-post-"]').first().waitFor({ state: 'visible', timeout: 15000 })
        await settleFrames(page, 3)
        await largeRow.click()
        await waitForPainted(page, dataset.serverA.largeCh, 5)

        coveredSurfaces.add('forum_channel')
        const { analysis } = await withCdpTrace(cdp, page, 'forum_channel_switch_and_scroll', async () => {
          await forumRow.click()
          await page.locator('[data-testid="community-forum-post-list"]').waitFor({ state: 'visible', timeout: 15000 })
          await page.locator('[data-testid^="community-forum-post-"]').first().waitFor({ state: 'visible', timeout: 15000 })
          await settleFrames(page, 2)
          const forumBox = await page.locator('[data-testid="community-forum-post-list"]').first().boundingBox()
          if (forumBox) {
            await page.mouse.move(forumBox.x + forumBox.width / 2, forumBox.y + forumBox.height / 2)
            for (let i = 0; i < 4; i++) {
              await page.mouse.wheel(0, 240)
              await settleFrames(page, 2)
            }
          }
          await largeRow.click()
          await waitForPainted(page, dataset.serverA.largeCh, 5)
        })
        scenarioTraces.push(analysis)
      }
    }

    // 15b. Traced docs_sheet_open_50kb (50KB Markdown Doc open latency + 0 cover / 0 iframe / 0 Tiptap / 0 micromark isolation)
    docsSheetProbe = await runDocsSheetProbe({
      page,
      cdp,
      dataset,
      coveredSurfaces,
      scenarioTraces,
    })

    // 16. Traced warm_dm_switch
    {
      await page.locator('[data-testid="community-home-button"]').click()
      const dm1Row = page.locator(`[data-testid="community-dm-row-${dataset.dm1}"]`)
      const dm2Row = page.locator(`[data-testid="community-dm-row-${dataset.dm2}"]`)
      await dm1Row.waitFor({ state: 'visible', timeout: 15000 })
      await dm1Row.click()
      await waitForPainted(page, dataset.dm1, 5)
      await dm2Row.click()
      await waitForPainted(page, dataset.dm2, 5)
      await dm1Row.click()
      await waitForPainted(page, dataset.dm1, 5)

      coveredSurfaces.add('dm_switch')
      const { analysis } = await withCdpTrace(cdp, page, 'warm_dm_switch', async () => {
        await dm2Row.click()
        await waitForPainted(page, dataset.dm2, 5)
        await dm1Row.click()
        await waitForPainted(page, dataset.dm1, 5)
      })
      scenarioTraces.push(analysis)
    }

    await runHomeModuleRoutesProbe({ page, cdp, coveredSurfaces, scenarioTraces })
    await runWorkThreadsProbe({ page, cdp, baseUrl, root, dataset, coveredSurfaces, scenarioTraces, scalingProbes, leakProbes, settleFramesFn: settleFrames, withCdpTraceFn: withCdpTrace, sampleCdpMetricsFn: sampleCdpMetrics })

    // 17. Traced mobile_viewport_navigation (390x844 mobile viewport)
    await runMobileViewportNavigation({
      page,
      cdp,
      baseUrl,
      dataset,
      coveredSurfaces,
      scenarioTraces,
    })
  } finally {
    await browser.close()
  }

  const uncoveredSurfaces = ALL_DECLARED_SURFACES.filter(s => !coveredSurfaces.has(s))

  return {
    webUrl: baseUrl,
    runtimeErrors,
    cssomAnalysis,
    communityBootBundle,
    communityBootApis,
    scalingProbes,
    leakProbes,
    resizeGeometry,
    sidebarDragGeometry,
    docsSheetProbe,
    scenarioTraces,
    surfaceCoverage: {
      declared: ALL_DECLARED_SURFACES.length,
      covered: [...coveredSurfaces].sort(),
      uncovered: uncoveredSurfaces,
      coveragePercent: Math.round((coveredSurfaces.size / ALL_DECLARED_SURFACES.length) * 1000) / 10,
    },
  }
}

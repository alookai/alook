import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUSINESS_SCHEMA_VERSION } from '../../../src/shared/src/business-schema-version.ts'
import { slugify } from '../../../src/shared/src/lib/slugify.ts'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

export function readCurrentDaemonVersion(root = REPO_ROOT) {
  const pkgPath = resolve(root, 'src/daemon/package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const version = typeof pkg?.version === 'string' ? pkg.version.trim() : ''
  if (!version) {
    throw new Error(`Missing non-empty daemon version in ${pkgPath}`)
  }
  return version
}

export const CURRENT_DAEMON_VERSION = readCurrentDaemonVersion()

export const BENCH_PASSWORD = 'PerfBenchPassword123!'
export const OWNER_EMAIL = 'perf-check-owner@alook.local'
export const PEER1_EMAIL = 'perf-check-peer1@alook.local'
export const PEER2_EMAIL = 'perf-check-peer2@alook.local'

export const PERF_DOC_TITLE = 'PerfCheck 50KB Architecture Spec'
export const PERF_DOC_TARGET_BYTES = 50 * 1024
export const PERF_HTML_PREVIEW_FILENAME = 'perf-inline-preview.html'
export const PERF_HTML_PREVIEW_BODY = [
  '<!doctype html><html><head><meta charset="utf-8" /><style>',
  'html,body{margin:0;padding:0;background:transparent;font-family:system-ui,sans-serif;color:var(--foreground,#111)}',
  '.box{padding:12px 14px;border-radius:10px;border:1px solid rgba(128,128,128,.25)}',
  '</style></head><body><div class="box" data-perf-inline-html="1">',
  '<strong>PerfCheck Inline HTML Preview</strong>',
  '<p style="margin:6px 0 0;font-size:12px">Exercises warm channel revisit iframe retention and zero skeleton flash.</p>',
  '</div></body></html>',
].join('')

export const RICH_BODIES = [
  i => `Release check #${i}: **verified** \`useChannelMessages\` and \`ThemeColorSync\`. See https://example.com/run/${i}.`,
  i => `Summary #${i}:\n- First item with *emphasis* and \`inline_code_${i}\`\n- Second item tracking scroll & layout invariants\n- Third item checking markdown list rendering`,
  i => `Code block #${i}:\n\`\`\`ts\nexport function step${i}(x: number) {\n  return x * 2 + ${i}\n}\n\`\`\``,
  i => `> Quoted review note #${i}: keep O(1) style recalc and zero forced synchronous layout on hover, click, typing, and resize.\n\nFollow-up paragraph with \`data-slot\` check.`,
  i => `Quick update #${i}: all clear on worker build, checking layout stability across desktop widths.`,
]

export function buildPerfDocMarkdown(title = PERF_DOC_TITLE, targetBytes = PERF_DOC_TARGET_BYTES) {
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

export function communityHeaders(origin) {
  return { 'content-type': 'application/json', origin, 'x-alook-community-contract': String(BUSINESS_SCHEMA_VERSION) }
}

export class HttpClient {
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
  async uploadHtmlPreview(channelId) {
    const form = new FormData()
    form.append('file', new Blob([PERF_HTML_PREVIEW_BODY], { type: 'text/html' }), PERF_HTML_PREVIEW_FILENAME)
    const headers = {
      origin: this.baseUrl,
      'x-alook-community-contract': String(BUSINESS_SCHEMA_VERSION),
    }
    const ck = this.cookieHeader()
    if (ck) headers.cookie = ck
    const res = await fetch(`${this.baseUrl}/api/community/channels/${encodeURIComponent(channelId)}/attachments`, {
      method: 'POST',
      headers,
      body: form,
    })
    this.ingestCookies(res)
    const text = await res.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { data = text }
    if (!res.ok || !data?.id) {
      throw new Error(`POST /api/community/channels/${channelId}/attachments -> ${res.status}: ${typeof data === 'string' ? data.slice(0, 200) : JSON.stringify(data)}`)
    }
    return data.id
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

export async function seedDataset(baseUrl, root) {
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
  const ensureServer = async (name, channelNames, { withPeers = true } = {}) => {
    const sluggedName = slugify(name)
    let srv = existingServers.find(s => s.name === name || s.name === sluggedName)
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
    if (withPeers) {
      const members = (await owner.req('GET', `/api/community/servers/${srv.id}/members`)).members ?? []
      const missing = [{ id: peer1Id, client: peer1 }, { id: peer2Id, client: peer2 }]
        .filter(p => !members.some(m => (m.userId ?? m.user?.id ?? m.id) === p.id))
      if (missing.length) {
        const inv = await owner.req('POST', `/api/community/servers/${srv.id}/invites`, { maxUses: 10 })
        const code = inv.invite?.token ?? inv.token ?? inv.invite?.code ?? inv.code
        for (const p of missing) await p.client.req('POST', `/api/community/invites/${code}/join`, {})
      }
    }
    return { id: srv.id, name: srv.name, discriminator: srv.discriminator, channels }
  }

  const serverA = await ensureServer('PerfCheck Alpha', ['perf-small', 'perf-large', 'beta-dense', 'design-review', 'release-ops'])
  const serverB = await ensureServer('PerfCheck Beta', ['perf-large', 'beta-dense'])
  const folderServerA = await ensureServer('PerfCheck Folder Alpha', [], { withPeers: false })
  const folderServerB = await ensureServer('PerfCheck Folder Beta', [], { withPeers: false })

  const folderName = 'PerfCheck Folder'
  const existingFolders = (await owner.req('GET', '/api/community/users/me/server-folders')).folders ?? []
  let railFolder = existingFolders.find(f => f.name === folderName) ?? null
  if (!railFolder) {
    const clientId = 'perf-rail-folder'
    const created = await owner.req('PATCH', '/api/community/users/me/server-rail', {
      commands: [
        {
          kind: 'create-folder',
          clientId,
          name: folderName,
          serverIds: [folderServerA.id, folderServerB.id],
        },
      ],
    })
    const createdId = created?.createdFolderIds?.[clientId] ?? null
    if (!createdId) throw new Error('Failed to create seeded Server Rail folder')
    railFolder = { id: createdId, name: folderName, serverIds: [folderServerA.id, folderServerB.id] }
  } else {
    railFolder = {
      id: railFolder.id,
      name: railFolder.name,
      serverIds: (railFolder.servers ?? []).map(s => s.id),
    }
  }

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
  const releaseOpsCh = serverA.channels.find(c => c.name === 'release-ops')
  const serverBCh = serverB.channels.find(c => c.name === 'perf-large')
  const serverBBetaCh = serverB.channels.find(c => c.name === 'beta-dense')

  const smallMsgs = await seedMessages(smallCh.id, 25, [owner, peer1, peer2])
  const latestSmallMsg = [...smallMsgs].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)).at(-1)
  if (latestSmallMsg?.id) {
    await owner.req('PUT', `/api/community/channels/${smallCh.id}/read`, {
      lastReadMessageId: latestSmallMsg.id,
    })
  }
  const largeMsgs = await seedMessages(largeCh.id, 50, [owner, peer1, peer2])
  const betaMsgs = await seedMessages(betaCh.id, 50, [owner, peer1, peer2])
  const existingBetaPreview = betaMsgs.find(m => typeof m?.content === 'string' && m.content.includes('[alook-html-preview]('))
  let htmlPreviewAttachmentId = existingBetaPreview?.attachments?.[0]?.id ?? null
  if (!existingBetaPreview) {
    htmlPreviewAttachmentId = await owner.uploadHtmlPreview(betaCh.id)
    await owner.req(
      'POST',
      `/api/community/channels/${betaCh.id}/messages`,
      {
        content: `[alook-html-preview](${htmlPreviewAttachmentId})`,
        attachments: [htmlPreviewAttachmentId],
        nonce: `perfcheck-html-preview-${betaCh.id}`,
      },
      { pace: true },
    )
  }
  if (releaseOpsCh) {
    await seedMessages(releaseOpsCh.id, 15, [owner, peer1, peer2])
  }
  await seedMessages(serverBCh.id, 50, [owner, peer1, peer2])
  if (serverBBetaCh) {
    await seedMessages(serverBBetaCh.id, 15, [owner, peer1, peer2])
  }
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
      const embed = [...(msg.pages ?? []), ...(msg.embeds ?? [])].find(e => e?.kind === 'alook_page' && e?.type === 'docs')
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
          daemonVersion: CURRENT_DAEMON_VERSION,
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
      htmlPreviewAttachmentId,
      docsCh: designReviewCh?.id ?? null,
      releaseOpsCh: releaseOpsCh?.id ?? null,
      docsPageId,
      docsBytes,
      forumCh: forumCh.id,
      forumThreadId: forumThreadIds[0] ?? null,
      threadAnchorMsgId: anchor?.id ?? null,
      threadId,
    },
    serverB: { id: serverB.id, largeCh: serverBCh.id, betaCh: serverBBetaCh?.id ?? null },
    railFolder,
    dm1: dm1.id,
    dm2: dm2.id,
  }
}

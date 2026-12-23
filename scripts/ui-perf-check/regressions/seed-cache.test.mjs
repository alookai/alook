import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { seedDataset } from '../probes/dataset-seeder.mjs'
import {
  computeUiPerfSeedHash,
  resolveDependencyVersion,
  restoreUiPerfSeedSnapshot,
  saveUiPerfSeedSnapshot,
  seedSnapshotPaths,
} from '../seed-cache.mjs'

function createTempFixture() {
  const root = mkdtempSync(join(tmpdir(), 'alook-ui-perf-seed-cache-'))
  mkdirSync(join(root, 'src/shared/src'), { recursive: true })
  mkdirSync(join(root, 'src/api'), { recursive: true })
  mkdirSync(join(root, 'src/web/migrations'), { recursive: true })
  mkdirSync(join(root, 'src/web/node_modules/wrangler'), { recursive: true })
  mkdirSync(join(root, 'src/web/node_modules/better-auth'), { recursive: true })
  mkdirSync(join(root, 'scripts/ci/runners'), { recursive: true })
  mkdirSync(join(root, 'scripts/ui-perf-check/probes'), { recursive: true })
  writeFileSync(join(root, 'src/shared/src/business-schema-version.ts'), 'export const BUSINESS_SCHEMA_VERSION = 17\n')
  writeFileSync(join(root, 'src/api/wrangler.toml'), 'name = "alook-api"\n')
  writeFileSync(join(root, 'src/web/node_modules/wrangler/package.json'), '{"name":"wrangler","version":"4.0.0"}\n')
  writeFileSync(join(root, 'src/web/node_modules/better-auth/package.json'), '{"name":"better-auth","version":"1.0.0"}\n')
  writeFileSync(join(root, 'scripts/ci/runners/write-ui-fixture-env.mjs'), 'export const env = 1\n')
  writeFileSync(join(root, 'scripts/ui-perf-check/probes/dataset-seeder.mjs'), 'export const v = 1\n')
  writeFileSync(join(root, 'scripts/ui-perf-check/probes/work-threads-probe.mjs'), 'export const v = 1\n')
  writeFileSync(join(root, 'scripts/ui-perf-check/probes/work-threads-stream-probe.mjs'), 'export const v = 1\n')
  writeFileSync(join(root, 'src/web/migrations/0001_init.sql'), 'CREATE TABLE test (id TEXT);\n')
  return root
}

test('computeUiPerfSeedHash is deterministic and invalidates when migrations, deps, fixture env, or seeder change', () => {
  const root = createTempFixture()
  try {
    const h1 = computeUiPerfSeedHash(root)
    const h2 = computeUiPerfSeedHash(root)
    assert.equal(h1, h2)
    assert.match(h1, /^[0-9a-f]{64}$/)

    writeFileSync(join(root, 'src/web/migrations/0002_extra.sql'), 'CREATE TABLE extra (id TEXT);\n')
    const h3 = computeUiPerfSeedHash(root)
    assert.notEqual(h3, h1)

    writeFileSync(join(root, 'scripts/ci/runners/write-ui-fixture-env.mjs'), 'export const env = 2\n')
    const h4 = computeUiPerfSeedHash(root)
    assert.notEqual(h4, h3)

    writeFileSync(join(root, 'scripts/ui-perf-check/probes/dataset-seeder.mjs'), 'export const v = 2\n')
    const h5 = computeUiPerfSeedHash(root)
    assert.notEqual(h5, h4)

    writeFileSync(join(root, 'src/web/node_modules/wrangler/package.json'), '{"name":"wrangler","version":"4.1.0"}\n')
    const h6 = computeUiPerfSeedHash(root)
    assert.notEqual(h6, h5)

    writeFileSync(join(root, 'src/web/node_modules/better-auth/package.json'), '{"name":"better-auth","version":"1.1.0"}\n')
    const h7 = computeUiPerfSeedHash(root)
    assert.notEqual(h7, h6)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('resolveDependencyVersion fails closed on missing or invalid manifests and resolves real workspace versions', () => {
  const root = createTempFixture()
  try {
    rmSync(join(root, 'src/web/node_modules/better-auth/package.json'))
    assert.throws(() => computeUiPerfSeedHash(root), /dependency manifest missing: src\/web\/node_modules\/better-auth\/package\.json/)

    writeFileSync(join(root, 'src/web/node_modules/better-auth/package.json'), '{"name":"better-auth"}\n')
    assert.throws(() => computeUiPerfSeedHash(root), /dependency version missing: src\/web\/node_modules\/better-auth\/package\.json/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  const repoRoot = resolve(import.meta.dirname, '../../..')
  assert.match(resolveDependencyVersion(repoRoot, 'wrangler'), /^\d+\.\d+\.\d+/)
  assert.match(resolveDependencyVersion(repoRoot, 'better-auth'), /^\d+\.\d+\.\d+/)
})

test('saveUiPerfSeedSnapshot and restoreUiPerfSeedSnapshot round-trip D1 state and fail safe on sentinel corruption', () => {
  const root = createTempFixture()
  try {
    const cacheDir = join(root, '.ci/ui-perf-seed-cache')
    const stateDir = join(root, 'src/web/.wrangler/state')
    const d1Dir = join(stateDir, 'v3/d1/miniflare-D1DatabaseObject')
    mkdirSync(d1Dir, { recursive: true })
    writeFileSync(join(d1Dir, 'db.sqlite'), 'seeded-sqlite-bytes')

    const hash = computeUiPerfSeedHash(root)
    const miss = restoreUiPerfSeedSnapshot({ root, cacheDir, stateDir, hash })
    assert.equal(miss.restored, false)
    assert.equal(miss.reason, 'cache_miss')

    const saved = saveUiPerfSeedSnapshot({ root, cacheDir, stateDir, hash })
    assert.equal(saved.saved, true)
    const paths = seedSnapshotPaths(cacheDir, hash)
    assert.equal(existsSync(paths.ready), true)

    rmSync(stateDir, { recursive: true, force: true })
    const hit = restoreUiPerfSeedSnapshot({ root, cacheDir, stateDir, hash })
    assert.equal(hit.restored, true)
    assert.equal(hit.reason, 'hit')
    assert.equal(readFileSync(join(d1Dir, 'db.sqlite'), 'utf8'), 'seeded-sqlite-bytes')

    writeFileSync(paths.ready, '{corrupt')
    rmSync(stateDir, { recursive: true, force: true })
    const corrupt = restoreUiPerfSeedSnapshot({ root, cacheDir, stateDir, hash })
    assert.equal(corrupt.restored, false)
    assert.equal(corrupt.reason, 'invalid_sentinel')
    assert.equal(existsSync(resolve(stateDir, 'v3/d1')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('seedDataset idempotently reuses slugified servers and recovers docsPageId from msg.pages or msg.embeds', async () => {
  for (const mode of ['pages', 'embeds']) {
    const createdServers = []
    const designMsg = mode === 'pages'
      ? { id: 'm_doc', seq: 1, pages: [{ kind: 'alook_page', type: 'docs', id: 'page_doc_50kb' }], embeds: [] }
      : { id: 'm_doc', seq: 1, embeds: [{ kind: 'alook_page', type: 'docs', id: 'page_doc_50kb' }] }

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const send = (status, body) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(body))
        }
        const path = url.pathname
        if (req.method === 'POST' && path === '/api/auth/sign-in/email') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          const id = body.email.includes('owner') ? 'u_owner' : body.email.includes('peer1') ? 'u_p1' : 'u_p2'
          return send(200, { user: { id, email: body.email } })
        }
        if (req.method === 'POST' && path === '/api/community/friends/request') return send(409, { error: 'exists' })
        if (req.method === 'GET' && path === '/api/community/servers') {
          return send(200, {
            servers: [
              { id: 'srv_a', name: 'PerfCheck-Alpha', discriminator: '1001' },
              { id: 'srv_b', name: 'PerfCheck-Beta', discriminator: '1002' },
              { id: 'srv_fa', name: 'PerfCheck-Folder-Alpha', discriminator: '1003' },
              { id: 'srv_fb', name: 'PerfCheck-Folder-Beta', discriminator: '1004' },
            ],
          })
        }
        if (req.method === 'GET' && path === '/api/community/users/me/server-folders') {
          return send(200, {
            folders: mode === 'pages'
              ? [{ id: 'fld_existing', name: 'PerfCheck Folder', servers: [{ id: 'srv_fa' }, { id: 'srv_fb' }] }]
              : [],
            topOrder: [],
          })
        }
        if (req.method === 'PATCH' && path === '/api/community/users/me/server-rail') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          const cmd = body.commands?.[0]
          return send(200, { createdFolderIds: { [cmd.clientId]: 'fld_created' } })
        }
        if (req.method === 'POST' && path === '/api/community/servers') {
          createdServers.push(Buffer.concat(chunks).toString('utf8'))
          return send(500, { error: 'should not recreate existing slugified server' })
        }
        if (req.method === 'GET' && path === '/api/community/servers/srv_a/channels') {
          return send(200, {
            channels: [
              { id: 'ch_small', name: 'perf-small', type: 'text' },
              { id: 'ch_large', name: 'perf-large', type: 'text' },
              { id: 'ch_beta', name: 'beta-dense', type: 'text' },
              { id: 'ch_design', name: 'design-review', type: 'text' },
              { id: 'ch_ops', name: 'release-ops', type: 'text' },
              { id: 'ch_forum', name: 'perf-forum', type: 'forum' },
            ],
          })
        }
        if (req.method === 'GET' && path === '/api/community/servers/srv_b/channels') {
          return send(200, {
            channels: [
              { id: 'ch_b_large', name: 'perf-large', type: 'text' },
              { id: 'ch_b_beta', name: 'beta-dense', type: 'text' },
            ],
          })
        }
        if (req.method === 'GET' && (path === '/api/community/servers/srv_fa/channels' || path === '/api/community/servers/srv_fb/channels')) {
          return send(200, { channels: [] })
        }
        if (req.method === 'GET' && path.endsWith('/members')) {
          return send(200, { members: [{ userId: 'u_owner' }, { userId: 'u_p1' }, { userId: 'u_p2' }] })
        }
        if (req.method === 'GET' && path === '/api/community/channels/ch_forum/threads') {
          return send(200, { threads: Array.from({ length: 12 }, (_, i) => ({ id: `fth_${i}` })) })
        }
        if (req.method === 'POST' && path === '/api/community/channels') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          return send(200, { conversation: { id: `dm_${body.userId}` } })
        }
        if (req.method === 'PUT' && path.endsWith('/read')) return send(200, { ok: true })
        if (req.method === 'POST' && path.endsWith('/attachments')) {
          return send(200, { id: 'att_perf_html_1' })
        }
        if (req.method === 'POST' && path.endsWith('/messages')) {
          return send(201, { message: { id: 'm_html_preview_1' } })
        }
        if (req.method === 'GET' && path === '/api/community/channels/ch_design/messages') {
          return send(200, { messages: [designMsg] })
        }
        if (req.method === 'GET' && path.endsWith('/messages')) {
          const msgs = Array.from({ length: 50 }, (_, i) => ({
            id: `m_${i + 1}`,
            seq: i + 1,
            threadId: i === 47 ? 'th_side' : null,
          }))
          return send(200, { messages: msgs, hasMore: false })
        }
        if (req.method === 'GET' && path === '/api/community/machines') {
          return send(200, { machines: [{ id: 'cm_offline_1', hostname: 'perf-offline-host', status: 'offline' }] })
        }
        if (req.method === 'GET' && path === '/api/work/threads') {
          const projects = Array.from({ length: 30 }, (_, i) => ({
            id: `proj_${i + 1}`,
            name: `PerfProject ${String(i + 1).padStart(2, '0')}`,
          }))
          const threads = [
            { id: 'wt_1', channelId: 'wt_ch_1', title: 'PerfCheck Thread A Heavy', projectId: 'proj_1', archivedAt: null, pinnedAt: null, messageCount: 1 },
            { id: 'wt_2', channelId: 'wt_ch_2', title: 'PerfCheck Thread B Stream', projectId: 'proj_1', archivedAt: null, pinnedAt: null, messageCount: 0 },
            { id: 'wt_3', channelId: 'wt_ch_3', title: 'PerfCheck Working Active', projectId: 'proj_1', archivedAt: null, pinnedAt: null, messageCount: 0 },
          ]
          return send(200, { projects, threads })
        }
        if (req.method === 'POST' && path === '/api/work/projects') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          return send(201, { project: { id: `proj_${Math.random().toString(36).slice(2)}`, name: body.name } })
        }
        if (req.method === 'POST' && path === '/api/work/threads') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          return send(201, { thread: { id: `wt_${Math.random().toString(36).slice(2)}`, channelId: 'wt_ch_new', title: body.title, projectId: body.projectId } })
        }
        if (req.method === 'PATCH' && path.startsWith('/api/work/threads/')) return send(200, { ok: true })
        return send(404, { error: `unhandled ${req.method} ${path}` })
      })
    })

    await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
    try {
      const { port } = server.address()
      const dataset = await seedDataset(`http://127.0.0.1:${port}`, null)
      assert.equal(createdServers.length, 0, `expected zero duplicate server creates (${mode})`)
      assert.equal(dataset.serverA.id, 'srv_a')
      assert.equal(dataset.serverB.id, 'srv_b')
      assert.equal(dataset.railFolder.id, mode === 'pages' ? 'fld_existing' : 'fld_created')
      assert.deepEqual(dataset.railFolder.serverIds, ['srv_fa', 'srv_fb'])
      assert.equal(dataset.offlineMachineId, 'cm_offline_1')
      assert.equal(dataset.serverA.docsPageId, 'page_doc_50kb')
      assert.equal(dataset.serverA.htmlPreviewAttachmentId, 'att_perf_html_1')
    } finally {
      await new Promise(resolveClose => server.close(resolveClose))
    }
  }
})

import { readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { instrumentModule } from './source-context.mjs'
import { selectWebDbTestFiles } from './select-tests.mjs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { defineConfig, mergeConfig } from 'vitest/config'
import shared from '../../src/shared/vitest.config.mts'
import web from '../../src/web/vitest.config.mts'
import auth from '../../src/web/auth/vitest.config.mts'
import ws from '../../src/ws-do/vitest.config.mts'
import email from '../../src/email-worker/vitest.config.mts'
import queue from '../../src/queue-worker/vitest.config.mts'

const root = fileURLToPath(new URL('../../', import.meta.url))
const setup = fileURLToPath(new URL('./setup.mjs', import.meta.url))
const nonWebProjects = [
  ['shared', shared, 'src/shared'],
  ['auth', auth, 'src/web/auth'],
  ['ws', ws, 'src/ws-do'],
  ['email', email, 'src/email-worker'],
  ['queue', queue, 'src/queue-worker'],
]
const fsModuleCachePath = resolve(process.env.ALOOK_DB_QUERY_CAPTURE_DIR, 'vitest-cache')
const inventory = JSON.parse(readFileSync(process.env.ALOOK_DB_QUERY_INVENTORY, 'utf8'))
const sites = [...inventory.sites, ...(inventory.fixtureSites ?? [])]
const plugin = { name: 'db-query-source', enforce: 'pre', transform(code, id) {
  const transformed = instrumentModule(code, id, root, sites)
  return transformed === undefined ? undefined : { code: transformed, map: null }
} }

const requestedWorkers = Number(process.env.ALOOK_DB_QUERY_WORKERS)
const maxWorkers = Number.isInteger(requestedWorkers) && requestedWorkers > 0
  ? requestedWorkers
  : Math.min(4, Math.max(2, availableParallelism()))

const filterWeb = process.env.ALOOK_DB_QUERY_FILTER_WEB === '1'
const webProjects = []
function makeWebProject(name, include, extraEnv) {
  const merged = mergeConfig(web, {
    root: resolve(root, 'src/web'),
    plugins: [plugin],
    test: {
      name,
      setupFiles: [setup],
      fsModuleCachePath,
      ...(extraEnv ? { env: extraEnv } : {}),
    },
  })
  if (include) merged.test.include = include
  return merged
}
if (filterWeb) {
  const selected = selectWebDbTestFiles(root, inventory)
  if (selected.dbTestFiles.length > 0) {
    webProjects.push(makeWebProject('db-web', selected.dbTestFiles))
  }
  if (selected.authTestFiles.length > 0) {
    webProjects.push(makeWebProject('db-web-auth', selected.authTestFiles, { ALOOK_DB_QUERY_AUTH_TRACE: '1' }))
  }
} else {
  webProjects.push(makeWebProject('db-web', null, { ALOOK_DB_QUERY_AUTH_TRACE: '1' }))
}

export default defineConfig({
  test: {
    projects: [
      ...nonWebProjects.map(([name, config, directory]) => mergeConfig(config, {
        root: resolve(root, directory),
        plugins: [plugin],
        test: { name: `db-${name}`, setupFiles: [setup], fsModuleCachePath },
      })),
      ...webProjects,
      {
        root,
        plugins: [plugin],
        test: {
          name: 'db-tool-integration',
          environment: 'node',
          include: ['scripts/db-query-check/native-queries.test.ts', 'scripts/db-query-check/hot-path-budgets.test.ts'],
          setupFiles: [setup],
          fsModuleCachePath,
        },
      },
    ],
    maxWorkers,
    fileParallelism: true,
    fsModuleCachePath,
  },
})

import { readFileSync } from 'node:fs'
import { instrumentModule } from './source-context.mjs'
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
const projects = [['shared', shared, 'src/shared'], ['web', web, 'src/web'], ['auth', auth, 'src/web/auth'], ['ws', ws, 'src/ws-do'], ['email', email, 'src/email-worker'], ['queue', queue, 'src/queue-worker']]
const fsModuleCachePath = resolve(process.env.ALOOK_DB_QUERY_CAPTURE_DIR, 'vitest-cache')
const inventory = JSON.parse(readFileSync(process.env.ALOOK_DB_QUERY_INVENTORY, 'utf8'))
const sites = [...inventory.sites, ...(inventory.fixtureSites ?? [])]
const plugin = { name: 'db-query-source', enforce: 'pre', transform(code, id) {
  const transformed = instrumentModule(code, id, root, sites)
  return transformed === undefined ? undefined : { code: transformed, map: null }
} }
export default defineConfig({
  test: {
    projects: [...projects.map(([name, config, directory]) => mergeConfig(config, {
      root: resolve(root, directory),
      plugins: [plugin],
      test: { name: `db-${name}`, setupFiles: [setup], fsModuleCachePath, ...(name === 'web' && { env: { ALOOK_DB_QUERY_AUTH_TRACE: '1' } }) },
    })), { root, plugins: [plugin], test: { name: 'db-tool-integration', environment: 'node', include: ['scripts/db-query-check/native-queries.test.ts', 'scripts/db-query-check/hot-path-budgets.test.ts'], setupFiles: [setup], fsModuleCachePath } }],
    maxWorkers: 1,
    fileParallelism: false,
    fsModuleCachePath,
  },
})

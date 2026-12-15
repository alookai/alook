import { createVitestConfig } from './lib.mjs'
import shared from '../../src/shared/vitest.config.mts'
import web from '../../src/web/vitest.config.mts'
import auth from '../../src/web/auth/vitest.config.mts'
import api from '../../src/api/vitest.config.mts'
import ws from '../../src/ws-do/vitest.config.mts'
import email from '../../src/email-worker/vitest.config.mts'
import queue from '../../src/queue-worker/vitest.config.mts'
import { alookConfig } from './config.mjs'

export default createVitestConfig({
  ...alookConfig,
  vitest: {
    ...alookConfig.vitest,
    projects: [
      { name: 'db-shared', config: shared, directory: 'src/shared' },
      { name: 'db-auth', config: auth, directory: 'src/web/auth' },
      { name: 'db-api', config: api, directory: 'src/api', extraEnv: { DB_QUERY_CHECK_AUTH_TRACE: '1', DB_QUERY_CHECK_AUTH_MANIFEST: 'src/api/package.json' } },
      { name: 'db-ws', config: ws, directory: 'src/ws-do' },
      { name: 'db-email', config: email, directory: 'src/email-worker' },
      { name: 'db-queue', config: queue, directory: 'src/queue-worker' },
    ],
    filteredProject: {
      name: 'db-web',
      authName: 'db-web-auth',
      config: web,
      directory: 'src/web',
    },
  },
})

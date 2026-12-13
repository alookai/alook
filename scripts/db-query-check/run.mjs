import { runDbQueryCheck } from '@alook/db-query-check'
import { alookConfig } from './config.mjs'

process.exitCode = runDbQueryCheck(alookConfig, process.argv.slice(2))

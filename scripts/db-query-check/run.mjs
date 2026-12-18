import { runDbQueryCheck } from './lib.mjs'
import { alookConfig } from './config.mjs'
import { withLocalCheckSlot } from '../ci/runners/local-resource-guard.mjs'

const argv = process.argv.slice(2)
const skipGuard = argv.includes('--print-input-hash') || argv.includes('--help') || argv.includes('-h')
process.exitCode = skipGuard
  ? await runDbQueryCheck(alookConfig, argv)
  : await withLocalCheckSlot(() => runDbQueryCheck(alookConfig, argv), { label: 'db-query-check' })

import { runUiPerfCheck } from './lib.mjs'
import { alookConfig } from './config.mjs'
import { withLocalCheckSlot } from '../ci/runners/local-resource-guard.mjs'

const argv = process.argv.slice(2)
const skipGuard = argv.includes('--help') || argv.includes('-h')
process.exitCode = skipGuard
  ? await runUiPerfCheck(alookConfig, argv)
  : await withLocalCheckSlot(() => runUiPerfCheck(alookConfig, argv), { label: 'ui-perf-check' })

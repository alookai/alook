import { runDbQueryCheck } from './lib.mjs'
import { alookConfig } from './config.mjs'

process.exitCode = await runDbQueryCheck(alookConfig, process.argv.slice(2))

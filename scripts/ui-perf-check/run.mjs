import { runUiPerfCheck } from './lib.mjs'
import { alookConfig } from './config.mjs'

process.exitCode = await runUiPerfCheck(alookConfig, process.argv.slice(2))

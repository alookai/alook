import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { resolveWranglerBin } from '../loadtest/static-session.mjs'
import {
  DEFAULT_LOCAL_PERSIST_TO,
  DEFAULT_WRANGLER_CONFIG,
  EXPECTED_STAGING_D1_ID,
  EXPECTED_STAGING_D1_NAME,
  FORBIDDEN_PROD_D1_ID,
  FORBIDDEN_PROD_D1_NAME,
  LOCAL_D1_BINDING_NAME,
} from './constants.mjs'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')

export function parseStagingD1BindingFromWranglerToml(tomlText) {
  if (typeof tomlText !== 'string' || !tomlText.trim()) {
    throw new Error('wrangler.toml content is empty')
  }
  const lines = tomlText.split(/\r?\n/)
  let inStagingD1Block = false
  const bindings = []
  let current = null

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    if (line.startsWith('[')) {
      if (current) {
        bindings.push(current)
        current = null
      }
      inStagingD1Block = line === '[[env.staging.d1_databases]]'
      if (inStagingD1Block) current = {}
      continue
    }
    if (!inStagingD1Block || !current) continue
    const match = /^([a-zA-Z0-9_]+)\s*=\s*"([^"]*)"$/.exec(line)
    if (match) current[match[1]] = match[2]
  }
  if (current) bindings.push(current)

  return bindings
}

export function assertSafeD1Target({
  target,
  d1DatabaseName,
  d1DatabaseId,
  persistTo,
  remote,
  wranglerConfig,
  repoRoot = REPO_ROOT,
} = {}) {
  if (target !== 'staging' && target !== 'local') {
    throw new Error(`Invalid --target "${String(target)}"; expected "staging" or "local"`)
  }

  const resolvedConfig = resolve(repoRoot, wranglerConfig ?? DEFAULT_WRANGLER_CONFIG)

  if (target === 'staging') {
    if (persistTo !== undefined && persistTo !== null && String(persistTo).trim() !== '') {
      throw new Error('Refusing --persist-to when --target staging is specified; staging mode operates strictly on remote alook-app-staging')
    }
    if (remote === false) {
      throw new Error('Staging target requires remote D1 execution (cannot disable remote for --target staging)')
    }
    if (d1DatabaseName !== undefined && d1DatabaseName !== EXPECTED_STAGING_D1_NAME) {
      throw new Error(`Refusing D1 database "${d1DatabaseName}"; staging mode ONLY allows "${EXPECTED_STAGING_D1_NAME}"`)
    }
    if (d1DatabaseId !== undefined && d1DatabaseId !== EXPECTED_STAGING_D1_ID) {
      throw new Error(`Refusing D1 database_id "${d1DatabaseId}"; staging mode ONLY allows "${EXPECTED_STAGING_D1_ID}"`)
    }
    if (d1DatabaseName === FORBIDDEN_PROD_D1_NAME || d1DatabaseId === FORBIDDEN_PROD_D1_ID) {
      throw new Error('Refusing production D1 database')
    }

    if (!existsSync(resolvedConfig)) {
      throw new Error(`Wrangler config not found at ${resolvedConfig}`)
    }
    const tomlText = readFileSync(resolvedConfig, 'utf8')
    const stagingBindings = parseStagingD1BindingFromWranglerToml(tomlText)
    const dbBinding = stagingBindings.find(item => item.binding === 'DB') ?? stagingBindings[0]
    if (!dbBinding) {
      throw new Error(`No [[env.staging.d1_databases]] binding found in ${resolvedConfig}`)
    }
    if (dbBinding.database_id === FORBIDDEN_PROD_D1_ID || dbBinding.database_name === FORBIDDEN_PROD_D1_NAME) {
      throw new Error(`Refusing production D1 binding in ${resolvedConfig}`)
    }
    if (dbBinding.database_name !== EXPECTED_STAGING_D1_NAME || dbBinding.database_id !== EXPECTED_STAGING_D1_ID) {
      throw new Error(
        `Refusing unexpected staging D1 binding in ${resolvedConfig}: ` +
        `got ${dbBinding.database_name} (${dbBinding.database_id}), expected ${EXPECTED_STAGING_D1_NAME} (${EXPECTED_STAGING_D1_ID})`,
      )
    }

    return {
      target: 'staging',
      remote: true,
      databaseName: EXPECTED_STAGING_D1_NAME,
      databaseId: EXPECTED_STAGING_D1_ID,
      wranglerConfig: resolvedConfig,
      wranglerEnv: 'staging',
      persistTo: null,
    }
  }

  // Local Miniflare mode
  if (remote === true) {
    throw new Error('Refusing --remote when --target local is specified; local mode ONLY allows local Miniflare (--local --persist-to)')
  }
  if (d1DatabaseName !== undefined && d1DatabaseName !== LOCAL_D1_BINDING_NAME) {
    throw new Error(`Refusing D1 database "${d1DatabaseName}" in local mode; expected local binding "${LOCAL_D1_BINDING_NAME}"`)
  }
  if (d1DatabaseId === FORBIDDEN_PROD_D1_ID) {
    throw new Error('Refusing production D1 database_id')
  }
  const resolvedPersistTo = resolve(repoRoot, persistTo ?? DEFAULT_LOCAL_PERSIST_TO)
  if (!existsSync(resolvedConfig)) {
    throw new Error(`Wrangler config not found at ${resolvedConfig}`)
  }

  return {
    target: 'local',
    remote: false,
    databaseName: LOCAL_D1_BINDING_NAME,
    databaseId: null,
    wranglerConfig: resolvedConfig,
    wranglerEnv: null,
    persistTo: resolvedPersistTo,
  }
}

export function buildWranglerD1Args(guard, { sqlFile, command, json = false } = {}) {
  const args = ['d1', 'execute', guard.databaseName]
  if (guard.target === 'staging') {
    if (!guard.remote || guard.databaseName !== EXPECTED_STAGING_D1_NAME || guard.persistTo !== null) {
      throw new Error('Invariant violation: staging Wrangler command must target remote alook-app-staging without --persist-to')
    }
    args.push('--remote', '--config', guard.wranglerConfig, '--env', 'staging', '--yes')
  } else {
    if (guard.remote || !guard.persistTo) {
      throw new Error('Invariant violation: local Wrangler command must use --local --persist-to and never --remote')
    }
    args.push('--local', '--persist-to', guard.persistTo, '--config', guard.wranglerConfig, '--yes')
  }
  if (json) args.push('--json')
  if (sqlFile) args.push('--file', sqlFile)
  else if (command) args.push('--command', command)
  else throw new Error('buildWranglerD1Args requires sqlFile or command')
  return args
}

export async function runWranglerD1(guard, { sqlFile, command, json = false, wranglerBin, timeoutMs = 120000, executeWrangler } = {}) {
  const args = buildWranglerD1Args(guard, { sqlFile, command, json })
  if (executeWrangler) {
    return executeWrangler({ args, guard, sqlFile, command, json })
  }
  const bin = resolveWranglerBin({ wranglerBin })
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    })
    return { stdout, stderr, args }
  } catch (error) {
    const detail = [error?.stderr, error?.stdout].filter(Boolean).join('\n').trim()
    throw new Error(detail ? `Wrangler D1 command failed: ${detail}` : (error?.message ?? 'Wrangler D1 command failed'))
  }
}

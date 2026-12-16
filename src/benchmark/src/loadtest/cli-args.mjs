function parseIntFlag(name, raw) {
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid integer for --${name}: ${raw}`)
  return Number.parseInt(raw, 10)
}

function parseNumberFlag(name, raw) {
  const value = Number(raw)
  if (!Number.isFinite(value)) throw new Error(`Invalid number for --${name}: ${raw}`)
  return value
}

export function parseLoadtestFlags(args, spec) {
  const result = {}
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (!token.startsWith('--')) throw new Error(`Unexpected positional argument: ${token}`)
    const eqIndex = token.indexOf('=')
    const flag = eqIndex >= 0 ? token.slice(2, eqIndex) : token.slice(2)
    const entry = spec[flag]
    if (!entry) throw new Error(`Unknown option: --${flag}`)

    if (entry.type === 'boolean') {
      if (eqIndex >= 0) {
        const raw = token.slice(eqIndex + 1).toLowerCase()
        if (raw !== 'true' && raw !== 'false') throw new Error(`Invalid boolean for --${flag}: ${raw}`)
        result[entry.key] = raw === 'true'
      } else {
        result[entry.key] = true
      }
      continue
    }

    const raw = eqIndex >= 0 ? token.slice(eqIndex + 1) : args[++i]
    if (raw === undefined) throw new Error(`Missing value for --${flag}`)
    if (entry.type === 'int') result[entry.key] = parseIntFlag(flag, raw)
    else if (entry.type === 'number') result[entry.key] = parseNumberFlag(flag, raw)
    else result[entry.key] = raw
  }
  return result
}

export const SEED_FLAG_SPEC = {
  'base-url': { key: 'baseUrl', type: 'string' },
  'auth-mode': { key: 'authMode', type: 'string' },
  'seed-d1': { key: 'seedD1', type: 'boolean' },
  'wrangler-config': { key: 'wranglerConfig', type: 'string' },
  'wrangler-env': { key: 'wranglerEnv', type: 'string' },
  users: { key: 'users', type: 'int' },
  'server-name': { key: 'serverName', type: 'string' },
  'channel-name': { key: 'channelName', type: 'string' },
  concurrency: { key: 'concurrency', type: 'int' },
  'timeout-ms': { key: 'timeoutMs', type: 'int' },
  'email-prefix': { key: 'emailPrefix', type: 'string' },
  'email-domain': { key: 'emailDomain', type: 'string' },
}

export const LOAD_FLAG_SPEC = {
  scenario: { key: 'scenario', type: 'string' },
  'auth-mode': { key: 'authMode', type: 'string' },
  'base-url': { key: 'baseUrl', type: 'string' },
  'ws-url': { key: 'wsUrl', type: 'string' },
  users: { key: 'users', type: 'int' },
  'duration-sec': { key: 'durationSec', type: 'number' },
  'rate-per-sec': { key: 'ratePerSec', type: 'number' },
  'browser-probes': { key: 'browserProbes', type: 'int' },
  'payload-bytes': { key: 'payloadBytes', type: 'int' },
  'drain-ms': { key: 'drainMs', type: 'int' },
  'timeout-ms': { key: 'timeoutMs', type: 'int' },
  'login-concurrency': { key: 'loginConcurrency', type: 'int' },
  'ws-concurrency': { key: 'wsConcurrency', type: 'int' },
  'server-name': { key: 'serverName', type: 'string' },
  'channel-name': { key: 'channelName', type: 'string' },
  'server-id': { key: 'serverId', type: 'string' },
  'channel-id': { key: 'channelId', type: 'string' },
  'email-prefix': { key: 'emailPrefix', type: 'string' },
  'email-domain': { key: 'emailDomain', type: 'string' },
  'out-dir': { key: 'outDir', type: 'string' },
  'seed-if-missing': { key: 'seedIfMissing', type: 'boolean' },
  headless: { key: 'headless', type: 'boolean' },
  'bucket-sec': { key: 'bucketSec', type: 'number' },
  'snapshot-interval-sec': { key: 'snapshotIntervalSec', type: 'number' },
}

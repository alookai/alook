import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, relative, resolve } from 'node:path'

const API_PATH_PREFIXES = ['/api', '/p/', '/auth/native/', '/c/preview/']
const MIGRATE_TIMEOUT_MS = 60_000
const tomlRel = (fromDir, targetPath) => relative(fromDir, targetPath).replaceAll('\\', '/')

function stripTopLevelRoutes(toml) {
  const out = []
  let skipping = false
  for (const line of toml.replaceAll('\r\n', '\n').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '[[routes]]') {
      skipping = true
      continue
    }
    if (skipping && trimmed.startsWith('[')) skipping = false
    if (!skipping) out.push(line)
  }
  return out.join('\n')
}

function resolveWranglerEntry(repoRoot) {
  const req = createRequire(resolve(repoRoot, 'src/web/package.json'))
  const pkgPath = req.resolve('wrangler/package.json')
  const entry = req(pkgPath)?.bin?.wrangler
  if (typeof entry !== 'string') throw new Error(`Missing wrangler binary in ${pkgPath}`)
  return resolve(dirname(pkgPath), entry)
}

async function pickDistinctFreePorts(count) {
  const servers = []
  try {
    for (let i = 0; i < count; i += 1) {
      servers.push(await new Promise((res, rej) => {
        const s = net.createServer()
        s.unref()
        s.once('error', rej)
        s.listen(0, '127.0.0.1', () => res(s))
      }))
    }
    return servers.map(s => (typeof s.address() === 'object' && s.address() ? s.address().port : 0))
  } finally {
    await Promise.all(servers.map(s => new Promise(r => s.close(() => r()))))
  }
}

export function killProcessTree(pid, signal, { killFn, platform = process.platform } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return false
  if (platform !== 'win32') {
    try {
      if (killFn) killFn(-pid, signal)
      else process.kill(-pid, signal)
      return true
    } catch (err) {
      if (err?.code === 'ESRCH') return false
    }
  }
  try {
    if (killFn) killFn(pid, signal)
    else process.kill(pid, signal)
    return true
  } catch {
    return false
  }
}

function writeRouterConfig(dir) {
  const routerDir = resolve(dir, 'router')
  mkdirSync(routerDir, { recursive: true })
  writeFileSync(
    resolve(routerDir, 'router.mjs'),
    `const API_PREFIXES = ${JSON.stringify(API_PATH_PREFIXES)}\n`
      + 'export default {\n'
      + '  async fetch(request, env) {\n'
      + '    const pathname = new URL(request.url).pathname\n'
      + '    const isApi = pathname === "/api" || pathname.startsWith("/api/")\n'
      + '      || API_PREFIXES.some(p => p !== "/api" && pathname.startsWith(p))\n'
      + '    return isApi ? env.API_WORKER.fetch(request) : env.WEB_WORKER.fetch(request)\n'
      + '  },\n}\n',
    'utf8',
  )
  const configPath = resolve(routerDir, 'wrangler.toml')
  writeFileSync(
    configPath,
    'name = "alook-video-bench-router"\nmain = "router.mjs"\ncompatibility_date = "2026-09-07"\n'
      + '[[services]]\nbinding = "WEB_WORKER"\nservice = "alook-web"\n'
      + '[[services]]\nbinding = "API_WORKER"\nservice = "alook-api"\n',
    'utf8',
  )
  return configPath
}

function writeTempConfigs(repoRoot, tempRoot, publicUrl, authSecret) {
  const webDir = resolve(repoRoot, 'src/web')
  const apiDir = resolve(repoRoot, 'src/api')
  const tempWebDir = resolve(tempRoot, 'web')
  const tempApiDir = resolve(tempRoot, 'api')
  mkdirSync(tempWebDir, { recursive: true })
  mkdirSync(tempApiDir, { recursive: true })

  const webOut = resolve(webDir, 'out/index.html')
  if (!existsSync(webOut)) {
    throw new Error(`Missing built web static export at ${webOut}. Run: pnpm --filter @alook/web build`)
  }

  const webConfigPath = resolve(tempWebDir, 'wrangler.toml')
  writeFileSync(
    webConfigPath,
    readFileSync(resolve(webDir, 'wrangler.toml'), 'utf8')
      .replace(/^main\s*=\s*"custom-worker\.ts"/m, `main = ${JSON.stringify(tomlRel(tempWebDir, resolve(webDir, 'custom-worker.ts')))}`)
      .replaceAll('directory = "out"', `directory = ${JSON.stringify(tomlRel(tempWebDir, resolve(webDir, 'out')))}`),
    'utf8',
  )
  writeFileSync(
    resolve(tempWebDir, '.dev.vars'),
    `BETTER_AUTH_URL=${publicUrl}\nDEV_WS_DO_URL=${publicUrl}\nBLOG_DISCOVERY_REQUIRED=false\n`,
    'utf8',
  )

  const apiConfigPath = resolve(tempApiDir, 'wrangler.toml')
  const migrationsRel = JSON.stringify(tomlRel(tempApiDir, resolve(webDir, 'migrations')))
  writeFileSync(
    apiConfigPath,
    stripTopLevelRoutes(readFileSync(resolve(apiDir, 'wrangler.toml'), 'utf8'))
      .replace(/^main\s*=\s*"src\/index\.ts"/m, `main = ${JSON.stringify(tomlRel(tempApiDir, resolve(apiDir, 'src/index.ts')))}`)
      .replaceAll('migrations_dir = "../web/migrations"', `migrations_dir = ${migrationsRel}`),
    'utf8',
  )
  writeFileSync(
    resolve(tempApiDir, '.dev.vars'),
    `BETTER_AUTH_SECRET=${authSecret}\nBETTER_AUTH_URL=${publicUrl}\nDEV_WS_DO_URL=${publicUrl}\n`
      + 'ENABLE_SERVER_TIMING=1\nRATE_LIMIT_MAX_MULTIPLIER=100\n',
    'utf8',
  )

  return {
    routerConfigPath: writeRouterConfig(tempRoot),
    webConfigPath,
    apiConfigPath,
    wsDoConfigPath: resolve(repoRoot, 'src/ws-do/wrangler.toml'),
    queueConfigPath: resolve(repoRoot, 'src/queue-worker/wrangler.toml'),
  }
}

async function waitForHealth(baseUrl, child, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  let lastErr = 'starting'
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Local wrangler stack exited early (code=${child.exitCode}, signal=${child.signalCode})`)
    }
    try {
      const [apiRes, webRes] = await Promise.all([
        fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2_500) }),
        fetch(`${baseUrl}/c`, { signal: AbortSignal.timeout(2_500) }),
      ])
      const apiBody = await apiRes.json().catch(() => null)
      await webRes.body?.cancel().catch(() => undefined)
      if (apiRes.status === 200 && apiBody?.status === 'ok' && webRes.status === 200) return
      lastErr = `api=${apiRes.status}, web=${webRes.status}`
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err)
    }
    await new Promise(r => setTimeout(r, 300))
  }
  throw new Error(`Local stack not ready after ${timeoutMs}ms (${lastErr})`)
}

export async function startLocalVideoBenchStack(repoRoot, { keepTemp = false, onCleanupHandle } = {}) {
  const tempRoot = mkdtempSync(resolve(tmpdir(), 'alook-video-bench-stack-'))
  const logChunks = []
  let child = null
  let stopPromise = null

  const stop = () => {
    if (stopPromise) return stopPromise
    stopPromise = (async () => {
      const pid = child?.pid
      // Always signal the process group when pid > 1 even if wrangler exited early while workerd remains alive.
      if (Number.isInteger(pid) && pid > 1 && killProcessTree(pid, 'SIGTERM')) {
        const parentAlive = child && child.exitCode === null && child.signalCode === null
        const deadline = Date.now() + (parentAlive ? 5_000 : 200)
        while (Date.now() < deadline) {
          if (parentAlive && (child.exitCode !== null || child.signalCode !== null)) break
          await new Promise(r => setTimeout(r, 100))
        }
        killProcessTree(pid, 'SIGKILL')
      }
      if (!keepTemp) rmSync(tempRoot, { recursive: true, force: true })
      else if (existsSync(tempRoot)) writeFileSync(resolve(tempRoot, 'wrangler.log'), logChunks.join(''), 'utf8')
    })()
    return stopPromise
  }
  onCleanupHandle?.(stop)

  try {
    const stateDir = resolve(tempRoot, 'state')
    const registryDir = resolve(tempRoot, 'registry')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(registryDir, { recursive: true })

    const [port, inspectorPort] = await pickDistinctFreePorts(2)
    const baseUrl = `http://127.0.0.1:${port}`
    const authSecret = randomBytes(32).toString('hex')
    const wranglerEntry = resolveWranglerEntry(repoRoot)
    const configs = writeTempConfigs(repoRoot, tempRoot, baseUrl, authSecret)
    const env = { ...process.env, WRANGLER_REGISTRY_PATH: registryDir, WRANGLER_SEND_METRICS: 'false' }

    const migrate = spawnSync(
      process.execPath,
      [wranglerEntry, 'd1', 'migrations', 'apply', 'alook-app', '--local', '--persist-to', stateDir, '--config', configs.apiConfigPath],
      { cwd: repoRoot, env, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: MIGRATE_TIMEOUT_MS },
    )
    if (migrate.error || migrate.status !== 0) {
      const detail = migrate.error?.message ?? (migrate.stderr ?? '').trim().slice(-600)
      throw new Error(`D1 migrations failed (${migrate.status ?? migrate.error?.code}): ${detail}`)
    }

    child = spawn(
      process.execPath,
      [
        wranglerEntry, 'dev',
        '--config', configs.routerConfigPath, '--config', configs.webConfigPath,
        '--config', configs.apiConfigPath, '--config', configs.wsDoConfigPath, '--config', configs.queueConfigPath,
        '--var', 'NODE_ENV:development', '--local', '--persist-to', stateDir,
        '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(inspectorPort),
        '--infer-origin-from-routes=false', '--show-interactive-dev-session=false',
      ],
      { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
    )
    const captureLog = chunk => {
      logChunks.push(chunk.toString('utf8'))
      if (logChunks.length > 80) logChunks.shift()
    }
    child.stdout?.on('data', captureLog)
    child.stderr?.on('data', captureLog)

    await waitForHealth(baseUrl, child)
    return { baseUrl, port, tempRoot, stateDir, authSecret, stop }
  } catch (err) {
    const tail = logChunks.join('').slice(-1500)
    await stop()
    throw new Error(`${err instanceof Error ? err.message : String(err)}${tail ? `\n--- wrangler log tail ---\n${tail}` : ''}`)
  }
}

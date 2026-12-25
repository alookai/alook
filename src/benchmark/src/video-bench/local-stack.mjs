import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { dirname, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const API_PATH_PREFIXES = ['/api', '/p/', '/auth/native/', '/c/preview/']
const BENCH_AUTH_SECRET = 'video-bench-local-auth-secret-32-bytes-01'

function tomlRel(fromDir, targetPath) {
  return relative(fromDir, targetPath).replaceAll('\\', '/')
}

function stripTopLevelRoutes(toml) {
  const lines = toml.replaceAll('\r\n', '\n').split('\n')
  const out = []
  let skipping = false
  for (const line of lines) {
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
  const manifest = req(pkgPath)
  const entry = manifest?.bin?.wrangler
  if (typeof entry !== 'string') throw new Error(`Missing wrangler binary in ${pkgPath}`)
  return resolve(dirname(pkgPath), entry)
}

function pickFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = net.createServer()
    server.unref()
    server.once('error', rejectPort)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      server.close(err => (err ? rejectPort(err) : resolvePort(port)))
    })
  })
}

function writeRouterConfig(dir) {
  const routerDir = resolve(dir, 'router')
  mkdirSync(routerDir, { recursive: true })
  const entryPath = resolve(routerDir, 'router.mjs')
  const configPath = resolve(routerDir, 'wrangler.toml')
  writeFileSync(
    entryPath,
    [
      `const API_PREFIXES = ${JSON.stringify(API_PATH_PREFIXES)}`,
      'export default {',
      '  async fetch(request, env) {',
      '    const pathname = new URL(request.url).pathname',
      '    const isApi = pathname === "/api" || pathname.startsWith("/api/")',
      '      || API_PREFIXES.some(p => p !== "/api" && pathname.startsWith(p))',
      '    return isApi ? env.API_WORKER.fetch(request) : env.WEB_WORKER.fetch(request)',
      '  },',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )
  writeFileSync(
    configPath,
    [
      'name = "alook-video-bench-router"',
      'main = "router.mjs"',
      'compatibility_date = "2026-09-07"',
      '',
      '[[services]]',
      'binding = "WEB_WORKER"',
      'service = "alook-web"',
      '',
      '[[services]]',
      'binding = "API_WORKER"',
      'service = "alook-api"',
      '',
    ].join('\n'),
    'utf8',
  )
  return configPath
}

function writeTempConfigs(repoRoot, tempRoot, publicUrl) {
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

  const webSource = readFileSync(resolve(webDir, 'wrangler.toml'), 'utf8')
  const webConfigPath = resolve(tempWebDir, 'wrangler.toml')
  const rewrittenWeb = webSource
    .replace(/^main\s*=\s*"custom-worker\.ts"/m, `main = ${JSON.stringify(tomlRel(tempWebDir, resolve(webDir, 'custom-worker.ts')))}`)
    .replaceAll('directory = "out"', `directory = ${JSON.stringify(tomlRel(tempWebDir, resolve(webDir, 'out')))}`)
  writeFileSync(webConfigPath, rewrittenWeb, 'utf8')
  writeFileSync(
    resolve(tempWebDir, '.dev.vars'),
    [
      `BETTER_AUTH_URL=${publicUrl}`,
      `DEV_WS_DO_URL=${publicUrl}`,
      `BLOG_DISCOVERY_REQUIRED=false`,
      '',
    ].join('\n'),
    'utf8',
  )

  const apiSource = readFileSync(resolve(apiDir, 'wrangler.toml'), 'utf8')
  const apiConfigPath = resolve(tempApiDir, 'wrangler.toml')
  const rewrittenApi = stripTopLevelRoutes(apiSource)
    .replace(/^main\s*=\s*"src\/index\.ts"/m, `main = ${JSON.stringify(tomlRel(tempApiDir, resolve(apiDir, 'src/index.ts')))}`)
    .replaceAll(
      'migrations_dir = "../web/migrations"',
      `migrations_dir = ${JSON.stringify(tomlRel(tempApiDir, resolve(webDir, 'migrations')))}`,
    )
  writeFileSync(apiConfigPath, rewrittenApi, 'utf8')
  writeFileSync(
    resolve(tempApiDir, '.dev.vars'),
    [
      `BETTER_AUTH_SECRET=${BENCH_AUTH_SECRET}`,
      `BETTER_AUTH_URL=${publicUrl}`,
      `DEV_WS_DO_URL=${publicUrl}`,
      `ENABLE_SERVER_TIMING=1`,
      `RATE_LIMIT_MAX_MULTIPLIER=100`,
      '',
    ].join('\n'),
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

export async function startLocalVideoBenchStack(repoRoot, { keepTemp = false } = {}) {
  const tempRoot = mkdtempSync(resolve(tmpdir(), 'alook-video-bench-stack-'))
  const stateDir = resolve(tempRoot, 'state')
  const registryDir = resolve(tempRoot, 'registry')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(registryDir, { recursive: true })

  const port = await pickFreePort()
  const inspectorPort = await pickFreePort()
  const baseUrl = `http://localhost:${port}`
  const wranglerEntry = resolveWranglerEntry(repoRoot)
  const configs = writeTempConfigs(repoRoot, tempRoot, baseUrl)

  const env = {
    ...process.env,
    WRANGLER_REGISTRY_PATH: registryDir,
    WRANGLER_SEND_METRICS: 'false',
  }

  const migrate = spawnSync(
    process.execPath,
    [
      wranglerEntry,
      'd1', 'migrations', 'apply', 'alook-app',
      '--local',
      '--persist-to', stateDir,
      '--config', configs.apiConfigPath,
    ],
    { cwd: repoRoot, env, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] },
  )
  if (migrate.status !== 0) {
    rmSync(tempRoot, { recursive: true, force: true })
    throw new Error(`D1 migrations failed (${migrate.status}): ${migrate.stderr ?? ''}`)
  }

  const logPath = resolve(tempRoot, 'wrangler.log')
  const logChunks = []
  const child = spawn(
    process.execPath,
    [
      wranglerEntry,
      'dev',
      '--config', configs.routerConfigPath,
      '--config', configs.webConfigPath,
      '--config', configs.apiConfigPath,
      '--config', configs.wsDoConfigPath,
      '--config', configs.queueConfigPath,
      '--var', 'NODE_ENV:development',
      '--local',
      '--persist-to', stateDir,
      '--ip', '127.0.0.1',
      '--port', String(port),
      '--inspector-port', String(inspectorPort),
      '--infer-origin-from-routes=false',
      '--show-interactive-dev-session=false',
    ],
    { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  )
  const captureLog = chunk => {
    logChunks.push(chunk.toString('utf8'))
    if (logChunks.length > 80) logChunks.shift()
  }
  child.stdout?.on('data', captureLog)
  child.stderr?.on('data', captureLog)

  let stopped = false
  async function stop() {
    if (stopped) return
    stopped = true
    const pid = child.pid
    if (child.exitCode === null && child.signalCode === null && Number.isInteger(pid) && pid > 1) {
      try { process.kill(-pid, 'SIGTERM') } catch {}
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
        await new Promise(r => setTimeout(r, 100))
      }
      if (child.exitCode === null && child.signalCode === null && Number.isInteger(pid) && pid > 1) {
        try { process.kill(-pid, 'SIGKILL') } catch {}
      }
    }
    if (!keepTemp) {
      rmSync(tempRoot, { recursive: true, force: true })
    } else {
      writeFileSync(logPath, logChunks.join(''), 'utf8')
    }
  }

  try {
    await waitForHealth(baseUrl, child)
  } catch (err) {
    const tail = logChunks.join('').slice(-1500)
    await stop()
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n--- wrangler log tail ---\n${tail}`)
  }

  return { baseUrl, port, tempRoot, stateDir, stop }
}

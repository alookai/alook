import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import net from "node:net"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { ensureParaglide } from "./ensure-paraglide.mjs"
import { createPhaseGate, createZoneIngress, DEV_ZONE_HEADER, parsePortOffset, resolveZoneBackends } from "./dev-zone-ingress.mjs"
import {
  createDevZoneRouterConfig,
  createLocalApiWorkerConfig,
  createLocalQueueWorkerConfig,
  createPortOffsetWorkerConfigs,
  exactWorkerDevArgs,
  mainWorkerConfigPaths,
  resolveWorkerEndpoints,
  workerDevArgs,
  assertPublicStaticInputs,
  assertPublicStaticWriteSeparation,
  phaseStableWorkerDefinitions,
  phaseWorkerDefinitions,
  phaseCommandDigest,
  readPhaseFile,
  readPublicStaticManifest,
  resolveZoneIngressBackends,
  validatePhaseCommand,
  writePhaseFile,
} from "./dev-zone-processes.mjs"

const packageManagerCli = process.env.npm_execpath
ensureParaglide(resolve(dirname(fileURLToPath(import.meta.url)), ".."))
const workerMode = process.argv.includes("--worker")
const withWsDo = process.argv.includes("--with-ws-do")
const withApi = process.argv.includes("--with-api")
const webOnly = process.argv.includes("--web-only")
if (webOnly && !workerMode) throw new Error("--web-only requires --worker")
if (withApi && !workerMode) throw new Error("--with-api requires --worker")
const wranglerEntryFlag = process.argv.indexOf("--wrangler-entry")
const wranglerEntry = wranglerEntryFlag === -1 ? undefined : process.argv[wranglerEntryFlag + 1]
if (!packageManagerCli && !wranglerEntry) throw new Error("npm_execpath is required")
if (wranglerEntryFlag !== -1 && (!wranglerEntry || wranglerEntry.startsWith("--"))) {
  throw new Error("--wrangler-entry requires a path")
}
if ((withWsDo || wranglerEntry) && !workerMode) {
  throw new Error("--with-ws-do and --wrangler-entry require --worker")
}
const portOffsetFlag = process.argv.indexOf("--port-offset")
const portOffsetArg = portOffsetFlag === -1 ? process.env.ALOOK_E2E_PORT_OFFSET : process.argv[portOffsetFlag + 1]
if (portOffsetFlag !== -1 && (!portOffsetArg || portOffsetArg.startsWith("--"))) {
  throw new Error("--port-offset requires a non-negative integer")
}
const portOffset = parsePortOffset(portOffsetArg)
const ingressPort = 3000 + portOffset
const zoneBackends = resolveZoneBackends(portOffset)
const workerEndpoints = resolveWorkerEndpoints(portOffset, {
  mainPersistTo: process.env.ALOOK_E2E_STATE_DIR || undefined,
  blogPersistTo: process.env.ALOOK_E2E_BLOG_STATE_DIR || undefined,
})

const manifestFlag = process.argv.indexOf("--public-static-manifest")
const ownerFlag = process.argv.indexOf("--public-static-owner-root")
const manifestPath = manifestFlag === -1 ? undefined : process.argv[manifestFlag + 1]
const ownerRoot = ownerFlag === -1 ? undefined : process.argv[ownerFlag + 1]
if ((manifestFlag !== -1 || ownerFlag !== -1) && (!manifestPath || !ownerRoot || !wranglerEntry || !workerMode || !withWsDo)) {
  throw new Error("Public static phases require their manifest, owner root and exact combined worker mode")
}
const manifest = manifestPath ? readPublicStaticManifest(manifestPath, ownerRoot) : undefined
if (manifest && webOnly) throw new Error("Public static release phases require both zones")
const runtimeRoot = resolve(process.cwd(), "../..")
if (manifest) assertPublicStaticWriteSeparation(manifest, [ownerRoot, resolve(runtimeRoot, "src/web/.wrangler/state"), resolve(runtimeRoot, "src/web/.wrangler/state.e2e-backup"), resolve(runtimeRoot, "src/web/blog/.wrangler/state"), resolve(runtimeRoot, "src/web/e2e-service-logs"), resolve(runtimeRoot, ".wrangler/registry")])
const phaseGate = manifest ? createPhaseGate() : undefined
const expectedExits = new WeakSet()
const phaseChildren = []
let phaseTimer
let phaseBusy = false
let receipt = manifest ? {
  schema: 1, runId: manifest.runId, manifestDigest: manifest.digest,
  sequence: 0, release: manifest.defaultRelease, status: "ready",
} : undefined
const receiptPath = manifest ? resolve(manifest.controlDirectory, "receipt.json") : undefined
if (manifest) {
  mkdirSync(manifest.controlDirectory, { recursive: true, mode: 0o700 })
  if (readPhaseFile(receiptPath)) throw new Error("Public static QA control directory has an unresolved previous owner")
  writePhaseFile(receiptPath, receipt)
}

const registryPath = process.env.ALOOK_E2E_WRANGLER_REGISTRY_DIR
  ? resolve(process.env.ALOOK_E2E_WRANGLER_REGISTRY_DIR)
  : portOffset > 0
    ? resolve(process.cwd(), `../../.wrangler/registry-e2e-${portOffset}`)
    : resolve(process.cwd(), "../../.wrangler/registry")
const childEnv = { ...process.env, WRANGLER_REGISTRY_PATH: registryPath }
const processes = []
let shuttingDown = false
const lifetime = new AbortController()

function assertLive(deadline = Infinity) {
  if (shuttingDown || lifetime.signal.aborted || receipt?.status === "failed") throw new Error("Managed development owner is retired")
  if (Date.now() >= deadline) throw new Error("Managed phase exceeded its original deadline")
}

function spawnBackend(label, command, args) {
  const child = spawn(command, args, {
    cwd: process.cwd(),
    env: childEnv,
    stdio: "inherit",
  })
  processes.push(child)

  child.once("error", (error) => {
    console.error(`${label} failed to start`, error)
    void shutdown(1)
  })
  child.once("exit", (code, signal) => {
    if (!shuttingDown && !expectedExits.has(child)) {
      console.error(`${label} exited (${signal ?? code ?? "unknown"})`)
      failPhase(new Error(`${label} exited unexpectedly (${signal ?? code ?? "unknown"})`))
      void shutdown(1)
    }
  })

  return child
}

function waitForPort(port, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolveReady, rejectReady) => {
    let socket
    let timer
    let finished = false
    const finish = (error) => {
      if (finished) return
      finished = true
      if (timer) clearTimeout(timer)
      lifetime.signal.removeEventListener("abort", abort)
      socket?.destroy()
      if (error) rejectReady(error)
      else resolveReady()
    }
    const abort = () => finish(new Error("Managed port probe cancelled"))
    function probe() {
      try { assertLive(deadline) } catch (error) { finish(error); return }
      socket = net.createConnection({ host: "127.0.0.1", port })
      socket.once("connect", () => {
        finish()
      })
      socket.setTimeout(Math.max(1, Math.min(1_000, deadline - Date.now())), () => socket.destroy(new Error("Port probe timed out")))
      socket.once("error", () => {
        socket.destroy()
        if (finished) return
        if (lifetime.signal.aborted || Date.now() >= deadline) finish(new Error(`Timed out or cancelled waiting for port ${port}`))
        else timer = setTimeout(probe, 200)
      })
    }
    lifetime.signal.addEventListener("abort", abort, { once: true })
    probe()
  })
}

async function waitForHttpOk(url, timeoutMs = 60_000, headers = undefined, attemptTimeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  let lastResult = "unreachable"

  while (Date.now() < deadline) {
    assertLive(deadline)
    try {
      const response = await fetch(url, {
        redirect: "manual",
        headers,
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(Math.max(1, Math.min(attemptTimeoutMs, deadline - Date.now())))]),
      })
      await response.body?.cancel()
      assertLive(deadline)
      if (response.ok) return
      lastResult = `HTTP ${response.status}`
    } catch (error) {
      lastResult = error instanceof Error ? error.message : String(error)
    }

    await new Promise((resolveRetry) => setTimeout(resolveRetry, 200))
  }

  throw new Error(`Timed out waiting for ${url} (${lastResult})`)
}

const apiRateLimitMultiplier = process.env.RATE_LIMIT_MAX_MULTIPLIER?.trim()
const apiEnvOverrides = apiRateLimitMultiplier
  ? { RATE_LIMIT_MAX_MULTIPLIER: apiRateLimitMultiplier }
  : undefined
const devZoneRouter = workerMode && withApi && !manifest
  ? createDevZoneRouterConfig()
  : undefined
const offsetWorkerConfigs = workerMode && !manifest && portOffset > 0
  ? createPortOffsetWorkerConfigs({
      webDir: process.cwd(),
      apiDir: devZoneRouter ? resolve(process.cwd(), "../api") : undefined,
      portOffset,
      apiEnvOverrides,
    })
  : undefined
const localApiWorkerConfig = devZoneRouter && !offsetWorkerConfigs
  ? createLocalApiWorkerConfig({
      apiDir: resolve(process.cwd(), "../api"),
      envOverrides: apiEnvOverrides,
    })
  : undefined
const localQueueWorkerConfig = workerMode && withWsDo && !manifest
  ? createLocalQueueWorkerConfig({
      queueWorkerDir: resolve(process.cwd(), "../queue-worker"),
      fallbackDevVarsDirs: [resolve(process.cwd(), "../api"), process.cwd()],
      envOverrides: portOffset > 0
        ? { ALOOK_PUBLIC_URL: `http://localhost:${ingressPort}` }
        : undefined,
    })
  : undefined
const mainWorkerConfigs = mainWorkerConfigPaths({
  withWsDo,
  withApi: Boolean(devZoneRouter),
  routerConfigPath: devZoneRouter?.configPath,
  ...(localQueueWorkerConfig ? { queueWorkerConfigPath: localQueueWorkerConfig.configPath } : {}),
  ...(offsetWorkerConfigs
    ? {
        webConfigPath: offsetWorkerConfigs.webConfigPath,
        ...(offsetWorkerConfigs.apiConfigPath ? { apiConfigPath: offsetWorkerConfigs.apiConfigPath } : {}),
      }
    : localApiWorkerConfig
      ? { apiConfigPath: localApiWorkerConfig.configPath }
      : {}),
})
const workerCommand = wranglerEntry ? process.execPath : packageManagerCli
const workerArgs = (configPaths, endpoint) => wranglerEntry
  ? exactWorkerDevArgs(wranglerEntry, configPaths, endpoint)
  : workerDevArgs(configPaths, endpoint)

const backends = workerMode
  ? [
      {
        label: "main backend",
        command: workerCommand,
        args: workerArgs(mainWorkerConfigs, workerEndpoints.main),
      },
      {
        label: "Blog backend",
        command: workerCommand,
        args: workerArgs(["blog/wrangler.toml"], workerEndpoints.blog),
      },
    ]
  : [
      {
        label: "main backend",
        command: packageManagerCli,
        args: ["exec", "next", "dev", "--hostname", "127.0.0.1", "--port", String(zoneBackends.main.port)],
      },
      {
        label: "Blog backend",
        command: packageManagerCli,
        args: ["exec", "next", "dev", "blog", "--hostname", "127.0.0.1", "--port", String(zoneBackends.blog.port)],
      },
    ]

const manifestApiConfig = manifest
  ? createLocalApiWorkerConfig({ apiDir: resolve(process.cwd(), "../api"), envOverrides: portOffset > 0 ? { BETTER_AUTH_URL: `http://localhost:${ingressPort}`, DEV_WS_DO_URL: `http://localhost:${ingressPort}`, ...apiEnvOverrides } : apiEnvOverrides })
  : undefined
const stableRouter = manifest ? createDevZoneRouterConfig(undefined, "alook-ws-do") : undefined
const workerConfigs = [
  devZoneRouter,
  offsetWorkerConfigs,
  localApiWorkerConfig,
  localQueueWorkerConfig,
  manifestApiConfig,
  stableRouter,
]
const cleanupWorkerConfigs = () => { for (const config of workerConfigs) config?.cleanup() }
process.once("exit", cleanupWorkerConfigs)
const stableManifestBackends = manifest
  ? phaseStableWorkerDefinitions(wranglerEntry, runtimeRoot, { routerConfigPath: stableRouter.configPath, apiConfigPath: manifestApiConfig?.configPath, endpoints: workerEndpoints })
  : []
const initialPhaseBackends = manifest
  ? phaseWorkerDefinitions(manifest, manifest.defaultRelease, wranglerEntry, runtimeRoot, workerEndpoints)
  : []
const selectedBackends = manifest
  ? [...stableManifestBackends, ...initialPhaseBackends]
  : backends.filter(backend => !webOnly || backend.label !== "Blog backend")

for (const backend of selectedBackends) {
  const child = spawnBackend(backend.label, backend.command, backend.args)
  if (manifest && initialPhaseBackends.includes(backend)) phaseChildren.push({ label: backend.label, child })
}

const ingress = createZoneIngress({
  port: ingressPort,
  backends: resolveZoneIngressBackends({
    workerMode,
    devZoneRouter: Boolean(devZoneRouter),
    manifest: Boolean(manifest),
    zoneBackends: manifest ? { ...zoneBackends, api: { hostname: "127.0.0.1", port: workerEndpoints.ws.port } } : zoneBackends,
  }),
  phaseGate,
  wsBackend: manifest ? { hostname: "127.0.0.1", port: workerEndpoints.ws.port } : undefined,
  qaFaultControlDir: manifest ? manifest.controlDirectory : undefined,
  localeDictsDir: !workerMode ? resolve(process.cwd(), ".cache/paraglide/dicts") : undefined,
})

function failPhase(error) {
  if (!manifest || receipt?.status === "failed") return
  phaseGate.fail(error)
  receipt = { ...receipt, status: "failed", failure: error instanceof Error ? error.message : String(error) }
  writePhaseFile(receiptPath, receipt)
}

async function phaseResponse(port, path, deadline) {
  assertLive(deadline)
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new Error("Public static phase readiness exceeded its case deadline")
  return fetch(`http://127.0.0.1:${port}${path}`, {
    redirect: "manual", signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(Math.min(remaining, 3_000))]),
    headers: { host: `localhost:${ingressPort}`, "x-forwarded-host": `localhost:${ingressPort}`, "x-forwarded-port": String(ingressPort), "x-forwarded-proto": "https" },
  })
}

async function verifyRelease(name, deadline) {
  const release = manifest.releases[name]
  let lastError
  while (Date.now() < deadline) {
    try {
      const main = await phaseResponse(workerEndpoints.main.port, "/", deadline)
      if (main.status !== 200 || !(main.headers.get("content-type") ?? "").includes("text/html")) throw new Error("Main phase document readiness did not match")
      await main.body?.cancel()
      assertLive(deadline)
      const blog = await phaseResponse(workerEndpoints.blog.port, "/blog", deadline)
      if (blog.status !== 200 || !(blog.headers.get("content-type") ?? "").includes("text/html")) throw new Error("Blog phase document readiness did not match")
      await blog.body?.cancel()
      assertLive(deadline)
      const sw = await phaseResponse(workerEndpoints.main.port, "/sw.js", deadline)
      if (sw.status !== 200 || createHash("sha256").update(Buffer.from(await sw.arrayBuffer())).digest("hex") !== release.swSha256) throw new Error("Served phase SW bytes do not match the bound release")
      assertLive(deadline)
      for (const [zone, buildId] of [["main", release.mainBuildId], ["blog", release.blogBuildId]]) {
        for (const helper of ["_buildManifest.js", "_clientMiddlewareManifest.js", "_ssgManifest.js"]) {
          const path = `${zone === "blog" ? "/blog-static" : ""}/_next/static/${buildId}/${helper}`
          const asset = release.assets.find(value => value.url === path && value.zone === zone)
          if (!asset) throw new Error(`Phase catalogue has no actual helper: ${path}`)
          const response = await phaseResponse(workerEndpoints[zone].port, path, deadline)
          const body = Buffer.from(await response.arrayBuffer())
          assertLive(deadline)
          if (response.status !== 200 || body.length !== asset.bytes || createHash("sha256").update(body).digest("hex") !== asset.sha256) throw new Error(`Phase helper bytes do not match: ${path}`)
        }
      }
      return
    } catch (error) {
      lastError = error
      assertLive(deadline)
      if (receipt.status === "failed") throw error
      await new Promise(resolveDelay => setTimeout(resolveDelay, 100))
    }
  }
  throw lastError ?? new Error("Public static phase readiness expired")
}

async function stopPhaseChild({ child }) {
  assertLive(receipt.deadline)
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) throw new Error("Expected phase child was not alive before registered stop")
  expectedExits.add(child)
  await new Promise((resolveStop, rejectStop) => {
    const done = (error) => { clearTimeout(timer); lifetime.signal.removeEventListener("abort", abort); child.removeListener("exit", closed); if (error) rejectStop(error); else resolveStop() }
    const abort = () => done(new Error("Registered child stop cancelled"))
    const closed = () => done()
    const timer = setTimeout(() => done(new Error("Registered phase child did not stop")), Math.max(1, Math.min(5_000, receipt.deadline - Date.now())))
    lifetime.signal.addEventListener("abort", abort, { once: true })
    child.once("exit", closed)
    child.kill("SIGTERM")
  })
}

async function pollPhase() {
  if (phaseBusy || shuttingDown) return
  phaseBusy = true
  try {
    const command = readPhaseFile(resolve(manifest.controlDirectory, "request.json"))
    if (!command || (command.sequence === receipt.sequence && phaseCommandDigest(command) === receipt.commandDigest)) return
    validatePhaseCommand(command, manifest, receipt)
    if (command.action === "release") {
      receipt = { schema: 1, runId: manifest.runId, manifestDigest: manifest.digest, sequence: command.sequence, commandDigest: phaseCommandDigest(command), release: receipt.release, status: "ready" }
      writePhaseFile(receiptPath, receipt)
      return
    }
    assertPublicStaticInputs(manifest)
    validatePhaseCommand(command, manifest, receipt)
    const previous = phaseChildren.splice(0)
    if (previous.length !== 2) throw new Error("Phase owner has no exact Main/Blog child pair")
    receipt = { ...receipt, sequence: command.sequence, caseId: command.caseId, status: "switching", deadline: command.deadline, expectedStops: previous.map(({ label, child }) => ({ label, pid: child.pid })) }
    writePhaseFile(receiptPath, receipt)
    phaseGate.hold()
    await Promise.all(previous.map(stopPhaseChild))
    assertLive(command.deadline)
    for (const definition of phaseWorkerDefinitions(manifest, command.to, wranglerEntry, runtimeRoot, workerEndpoints)) {
      assertLive(command.deadline)
      phaseChildren.push({ label: definition.label, child: spawnBackend(definition.label, definition.command, definition.args) })
    }
    await verifyRelease(command.to, command.deadline)
    assertLive(command.deadline)
    assertPublicStaticInputs(manifest)
    if (Date.now() >= command.deadline || receipt.status === "failed") throw new Error("Phase transition failed before commit")
    receipt = { schema: 1, runId: manifest.runId, manifestDigest: manifest.digest, commandDigest: phaseCommandDigest(command), sequence: command.sequence, caseId: command.caseId, release: command.to, status: "ready" }
    writePhaseFile(receiptPath, receipt)
    phaseGate.release()
  } catch (error) {
    failPhase(error)
    console.error(error)
    await shutdown(1)
  } finally {
    phaseBusy = false
  }
}

async function shutdown(exitCode = 0) {
  if (shuttingDown) return
  shuttingDown = true
  lifetime.abort(new Error("Managed development owner stopped"))
  if (phaseTimer) clearInterval(phaseTimer)
  phaseGate?.fail(new Error("Managed public static phase owner stopped"))
  if (manifest && receipt.status !== "failed") {
    receipt = { ...receipt, status: "stopped" }
    writePhaseFile(receiptPath, receipt)
  }

  for (const child of processes) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM")
  }
  try { await ingress.close() } catch (error) { console.error(error); exitCode = 1 }
  cleanupWorkerConfigs()
  process.exitCode = exitCode
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => { void shutdown(0) })
}

try {
  await Promise.all([
    waitForPort(workerEndpoints.main.port),
    ...(!webOnly ? [waitForPort(workerEndpoints.blog.port)] : []),
    ...(devZoneRouter
      ? [waitForHttpOk(
          `http://127.0.0.1:${workerEndpoints.main.port}/api/health`,
          60_000,
          { [DEV_ZONE_HEADER]: "api" },
        )]
      : []),
  ])
  assertLive()
  if (manifest) {
    await Promise.all([
      waitForHttpOk(`http://127.0.0.1:${workerEndpoints.ws.port}/health`),
      waitForHttpOk(`http://127.0.0.1:${workerEndpoints.ws.port}/api/health`, 60_000, { [DEV_ZONE_HEADER]: "api" }),
    ])
    assertLive()
    await verifyRelease(manifest.defaultRelease, Date.now() + 60_000)
    assertLive()
  }
  await ingress.listen()
  assertLive()
  if (manifest) phaseTimer = setInterval(() => { void pollPhase() }, 100)
  if (!workerMode) {
    await waitForHttpOk(`http://127.0.0.1:${ingressPort}/`, 120_000, undefined, 30_000).catch((err) => {
      console.warn("[dev-zones] initial / warmup skipped:", err instanceof Error ? err.message : String(err))
    })
  }
  console.log(
    `Alook multi-zone ${workerMode ? "Worker" : "Next"} development ready at http://127.0.0.1:${ingressPort}`,
  )
} catch (error) {
  console.error(error)
  await shutdown(1)
}

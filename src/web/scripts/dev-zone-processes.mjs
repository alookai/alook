import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import ts from "typescript"
import { parsePortOffset } from "./dev-zone-ingress.mjs"

export const DEV_ZONE_HEADER = "x-alook-dev-zone"
export { parsePortOffset as parseWorkerPortOffset }

export function resolveWorkerEndpoints(portOffset = 0, { mainPersistTo, blogPersistTo } = {}) {
  const offset = parsePortOffset(portOffset)
  const mainState = mainPersistTo || (offset === 0 ? ".wrangler/state" : `.wrangler/state-e2e-${offset}`)
  const blogState = blogPersistTo || (offset === 0 ? "blog/.wrangler/state" : `blog/.wrangler/state-e2e-${offset}`)
  return Object.freeze({
    main: Object.freeze({
      port: 3001 + offset,
      inspectorPort: 9229 + offset,
      persistTo: mainState,
    }),
    blog: Object.freeze({
      port: 3002 + offset,
      inspectorPort: 9231 + offset,
      persistTo: blogState,
    }),
    ws: Object.freeze({
      port: 8789 + offset,
      inspectorPort: 9230 + offset,
      persistTo: mainState,
    }),
  })
}

export const LOCAL_WORKER_ENDPOINTS = resolveWorkerEndpoints(0)

export function mainWorkerConfigPaths({
  withWsDo = false,
  withApi = false,
  routerConfigPath,
  webConfigPath = "wrangler.toml",
  apiConfigPath = "../api/wrangler.toml",
  queueWorkerConfigPath = "../queue-worker/wrangler.toml",
} = {}) {
  const configs = []
  if (withApi) {
    if (!routerConfigPath) throw new Error("routerConfigPath is required when withApi is enabled")
    configs.push(routerConfigPath)
  }
  configs.push(webConfigPath)
  if (withApi) configs.push(apiConfigPath)
  if (withWsDo) configs.push("../ws-do/wrangler.toml", queueWorkerConfigPath)
  return configs
}

function parseDevVars(source) {
  const entries = {}
  if (!source) return entries
  for (const rawLine of source.replaceAll("\r\n", "\n").split("\n")) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(rawLine)
    if (match) entries[match[1]] = match[2]
  }
  return entries
}

function rewriteDevVars(source, overrides) {
  const lines = source ? source.replaceAll("\r\n", "\n").split("\n") : []
  const seen = new Set()
  const updated = []
  for (const line of lines) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (match && Object.hasOwn(overrides, match[1])) {
      updated.push(`${match[1]}=${overrides[match[1]]}`)
      seen.add(match[1])
    } else if (line.length > 0) {
      updated.push(line)
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (!seen.has(key)) updated.push(`${key}=${value}`)
  }
  return `${updated.join("\n")}\n`
}

function tomlPath(fromDir, targetPath) {
  return relative(fromDir, targetPath).replaceAll("\\", "/")
}

function stripTopLevelRoutes(toml) {
  const lines = toml.replaceAll("\r\n", "\n").split("\n")
  const out = []
  let skippingRoute = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === "[[routes]]") {
      skippingRoute = true
      continue
    }
    if (skippingRoute && trimmed.startsWith("[")) {
      skippingRoute = false
    }
    if (!skippingRoute) out.push(line)
  }
  return out.join("\n")
}

function writeLocalApiWorkerConfig({ apiDir, tempApiDir, envOverrides }) {
  const apiConfigPath = resolve(tempApiDir, "wrangler.toml")
  const apiSource = readFileSync(resolve(apiDir, "wrangler.toml"), "utf8")
  const rewrittenApi = stripTopLevelRoutes(apiSource)
    .replace(/^main\s*=\s*"src\/index\.ts"/m, `main = ${JSON.stringify(tomlPath(tempApiDir, resolve(apiDir, "src/index.ts")))}`)
    .replaceAll('migrations_dir = "../web/migrations"', `migrations_dir = ${JSON.stringify(tomlPath(tempApiDir, resolve(apiDir, "../web/migrations")))}`)
  const apiDevVarsPath = resolve(apiDir, ".dev.vars")
  const apiDevVarsSource = existsSync(apiDevVarsPath) ? readFileSync(apiDevVarsPath, "utf8") : ""
  mkdirSync(tempApiDir, { recursive: true })
  writeFileSync(apiConfigPath, rewrittenApi, "utf8")
  writeFileSync(
    resolve(tempApiDir, ".dev.vars"),
    envOverrides ? rewriteDevVars(apiDevVarsSource, envOverrides) : apiDevVarsSource,
    "utf8",
  )
  return apiConfigPath
}

export function createLocalApiWorkerConfig({ apiDir, parentDir = tmpdir(), envOverrides }) {
  const dir = mkdtempSync(resolve(parentDir, "alook-dev-zone-api-"))
  const configPath = writeLocalApiWorkerConfig({ apiDir, tempApiDir: dir, envOverrides })
  let cleaned = false
  return {
    dir,
    configPath,
    cleanup() {
      if (cleaned) return
      cleaned = true
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const QUEUE_INHERITED_DEV_VAR_KEYS = ["ENCRYPTION_KEY", "MEDIA_SIGNING_SECRET", "ALOOK_PUBLIC_URL"]

function writeLocalQueueWorkerConfig({
  queueWorkerDir,
  tempQueueDir,
  fallbackDevVarsDirs = [],
  envOverrides,
}) {
  const queueConfigPath = resolve(tempQueueDir, "wrangler.toml")
  const queueSource = readFileSync(resolve(queueWorkerDir, "wrangler.toml"), "utf8")
  const rewrittenQueue = queueSource.replace(
    /^main\s*=\s*"src\/index\.ts"/m,
    `main = ${JSON.stringify(tomlPath(tempQueueDir, resolve(queueWorkerDir, "src/index.ts")))}`,
  )
  const queueDevVarsPath = resolve(queueWorkerDir, ".dev.vars")
  const queueDevVarsSource = existsSync(queueDevVarsPath)
    ? readFileSync(queueDevVarsPath, "utf8")
    : ""
  const existing = parseDevVars(queueDevVarsSource)
  const mergedOverrides = { NODE_ENV: "development" }
  for (const fallbackDir of fallbackDevVarsDirs) {
    const fallbackPath = resolve(fallbackDir, ".dev.vars")
    if (!existsSync(fallbackPath)) continue
    const fallbackVars = parseDevVars(readFileSync(fallbackPath, "utf8"))
    for (const key of QUEUE_INHERITED_DEV_VAR_KEYS) {
      if (!existing[key] && !mergedOverrides[key] && fallbackVars[key]) {
        mergedOverrides[key] = fallbackVars[key]
      }
    }
  }
  if (envOverrides) Object.assign(mergedOverrides, envOverrides)
  mkdirSync(tempQueueDir, { recursive: true })
  writeFileSync(queueConfigPath, rewrittenQueue, "utf8")
  writeFileSync(
    resolve(tempQueueDir, ".dev.vars"),
    rewriteDevVars(queueDevVarsSource, mergedOverrides),
    "utf8",
  )
  return queueConfigPath
}

/**
 * @param {{
 *   queueWorkerDir: string
 *   fallbackDevVarsDirs?: readonly string[]
 *   parentDir?: string
 *   envOverrides?: Record<string, string>
 * }} opts
 */
export function createLocalQueueWorkerConfig({
  queueWorkerDir,
  fallbackDevVarsDirs = [],
  parentDir = tmpdir(),
  envOverrides,
}) {
  const dir = mkdtempSync(resolve(parentDir, "alook-dev-zone-queue-"))
  const configPath = writeLocalQueueWorkerConfig({
    queueWorkerDir,
    tempQueueDir: dir,
    fallbackDevVarsDirs,
    envOverrides,
  })
  let cleaned = false
  return {
    dir,
    configPath,
    cleanup() {
      if (cleaned) return
      cleaned = true
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export function createPortOffsetWorkerConfigs({ webDir, apiDir, portOffset, parentDir = tmpdir(), apiEnvOverrides }) {
  const offset = parsePortOffset(portOffset)
  if (offset === 0) throw new Error("createPortOffsetWorkerConfigs requires a positive portOffset")
  const dir = mkdtempSync(resolve(parentDir, `alook-dev-zone-offset-${offset}-`))
  const tempWebDir = resolve(dir, "web")
  const tempApiDir = resolve(dir, "api")
  const publicUrl = `http://localhost:${3000 + offset}`
  const envOverrides = { BETTER_AUTH_URL: publicUrl, DEV_WS_DO_URL: publicUrl }

  const webConfigPath = resolve(tempWebDir, "wrangler.toml")
  const webSource = readFileSync(resolve(webDir, "wrangler.toml"), "utf8")
  const rewrittenWeb = webSource
    .replace(/^main\s*=\s*"custom-worker\.ts"/m, `main = ${JSON.stringify(tomlPath(tempWebDir, resolve(webDir, "custom-worker.ts")))}`)
    .replaceAll('directory = "out"', `directory = ${JSON.stringify(tomlPath(tempWebDir, resolve(webDir, "out")))}`)
  const webDevVarsPath = resolve(webDir, ".dev.vars")
  const webDevVarsSource = existsSync(webDevVarsPath) ? readFileSync(webDevVarsPath, "utf8") : ""

  mkdirSync(tempWebDir, { recursive: true })
  writeFileSync(webConfigPath, rewrittenWeb, "utf8")
  writeFileSync(resolve(tempWebDir, ".dev.vars"), rewriteDevVars(webDevVarsSource, envOverrides), "utf8")

  const apiConfigPath = apiDir
    ? writeLocalApiWorkerConfig({
        apiDir,
        tempApiDir,
        envOverrides: apiEnvOverrides ? { ...envOverrides, ...apiEnvOverrides } : envOverrides,
      })
    : undefined

  let cleaned = false
  return {
    dir,
    webConfigPath,
    apiConfigPath,
    cleanup() {
      if (cleaned) return
      cleaned = true
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export function createDevZoneRouterConfig(parentDir = tmpdir(), fallbackService = "alook-web") {
  const dir = mkdtempSync(resolve(parentDir, "alook-dev-zone-router-"))
  const entryPath = resolve(dir, "router.mjs")
  const configPath = resolve(dir, "wrangler.toml")
  writeFileSync(
    entryPath,
    [
      `const ZONE_HEADER = ${JSON.stringify(DEV_ZONE_HEADER)}`,
      "export default {",
      "  async fetch(request, env) {",
      "    const zone = request.headers.get(ZONE_HEADER)",
      "    const headers = new Headers(request.headers)",
      "    headers.delete(ZONE_HEADER)",
      '    const forwarded = new Request(request, { headers, redirect: "manual" })',
      '    return zone === "api"',
      "      ? env.API_WORKER.fetch(forwarded)",
      "      : env.WEB_WORKER.fetch(forwarded)",
      "  },",
      "}",
      "",
    ].join("\n"),
    "utf8",
  )
  writeFileSync(
    configPath,
    [
      'name = "alook-dev-zone-router"',
      'main = "router.mjs"',
      'compatibility_date = "2026-09-07"',
      "",
      "[[services]]",
      'binding = "WEB_WORKER"',
      `service = ${JSON.stringify(fallbackService)}`,
      "",
      "[[services]]",
      'binding = "API_WORKER"',
      'service = "alook-api"',
      "",
    ].join("\n"),
    "utf8",
  )
  let cleaned = false
  return {
    dir,
    configPath,
    cleanup() {
      if (cleaned) return
      cleaned = true
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export function wranglerDevArgs(configPaths, endpoint) {
  const configs = Array.isArray(configPaths) ? configPaths : [configPaths]
  const devNodeEnvVars = configs.some(
    (configPath) => !configPath.includes("blog/wrangler.toml") && !configPath.includes("blog\\wrangler.toml"),
  )
    ? ["--var", "NODE_ENV:development"]
    : []
  return [
    "dev",
    ...configs.flatMap((configPath) => ["--config", configPath]),
    ...devNodeEnvVars,
    "--local",
    "--persist-to",
    endpoint.persistTo,
    "--ip",
    "127.0.0.1",
    "--port",
    String(endpoint.port),
    "--inspector-port",
    String(endpoint.inspectorPort),
    "--infer-origin-from-routes=false",
    "--show-interactive-dev-session=false",
  ]
}

export function workerDevArgs(configPaths, endpoint) {
  return ["exec", "wrangler", ...wranglerDevArgs(configPaths, endpoint)]
}

export function exactWorkerDevArgs(wranglerEntry, configPaths, endpoint) {
  return [wranglerEntry, ...wranglerDevArgs(configPaths, endpoint)]
}


export const PUBLIC_STATIC_RELEASES = Object.freeze(["N", "Nplus1", "PrevRelease"])

function requireString(value, label, pattern) {
  if (typeof value !== "string" || !value || (pattern && !pattern.test(value))) {
    throw new Error(`Invalid public static QA ${label}`)
  }
  return value
}

export function containedPath(root, path) {
  const target = resolve(root, path)
  const suffix = relative(root, target)
  if (!suffix || suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) {
    throw new Error("Public static QA path escapes its owned root")
  }
  return target
}

export function canonicalPhasePath(path) {
  const absolute = resolve(path)
  if (existsSync(absolute)) return realpathSync(absolute)
  const parent = dirname(absolute)
  if (parent === absolute) throw new Error("Cannot resolve public static QA owned path")
  return resolve(canonicalPhasePath(parent), relative(parent, absolute))
}

function isWithin(root, path) {
  const suffix = relative(root, path)
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix))
}

export function assertPublicStaticWriteSeparation(manifest, mutablePaths) {
  const writes = [...mutablePaths, manifest.controlDirectory].map(canonicalPhasePath)
  for (const release of Object.values(manifest.releases)) {
    const root = canonicalPhasePath(release.root)
    if (writes.some(write => isWithin(write, root))) throw new Error("Release root is inside a mutable/reset area")
    for (const input of release.inputs) {
      const file = canonicalPhasePath(containedPath(root, input.path))
      if (writes.some(write => isWithin(write, file) || isWithin(file, write))) throw new Error("Bound release input intersects a mutable/reset area")
    }
    for (const output of ["src/web/out", "src/web/.next", "src/web/public", "src/web/blog/out", "src/web/blog/.next", "src/web/blog/public"]) {
      const sealed = canonicalPhasePath(resolve(root, output))
      if (writes.some(write => isWithin(sealed, write) || isWithin(write, sealed))) throw new Error("Mutable area intersects sealed release output")
    }
  }
}

export function validatePublicStaticManifest(value, ownedRoot) {
  if (!value || value.schema !== 1) throw new Error("Invalid public static QA manifest schema")
  const runId = requireString(value.runId, "run ID", /^[a-zA-Z0-9_-]{8,80}$/)
  const owner = canonicalPhasePath(ownedRoot)
  const controlDirectory = canonicalPhasePath(containedPath(resolve(ownedRoot), requireString(value.controlDirectory, "control directory")))
  containedPath(owner, controlDirectory)
  if (!value.releases || !value.releases.N || !value.releases.Nplus1 || Object.keys(value.releases).some(key => !PUBLIC_STATIC_RELEASES.includes(key))) {
    throw new Error("Public static QA requires N and Nplus1 (and optional PrevRelease)")
  }
  if (!PUBLIC_STATIC_RELEASES.includes(value.defaultRelease) || !value.releases[value.defaultRelease]) throw new Error("Invalid default QA release")
  const releaseNames = PUBLIC_STATIC_RELEASES.filter(name => name in value.releases)
  const releases = Object.fromEntries(releaseNames.map(name => {
    const release = value.releases[name]
    const root = requireString(release?.root, `${name} root`)
    if (!isAbsolute(root)) throw new Error("Release root must be absolute")
    requireString(release.head, `${name} head`, /^[0-9a-f]{40}$/)
    requireString(release.tree, `${name} tree`, /^[0-9a-f]{40}$/)
    requireString(release.swSha256, `${name} worker digest`, /^[0-9a-f]{64}$/)
    for (const field of ["mainBuildId", "blogBuildId"]) requireString(release[field], `${name} ${field}`, /^[a-zA-Z0-9_-]+$/)
    if (!Array.isArray(release.inputs) || release.inputs.length === 0) throw new Error("Release inputs are required")
    const paths = new Set()
    for (const input of release.inputs) {
      requireString(input.path, "input path")
      containedPath(root, input.path)
      if (isAbsolute(input.path) || paths.has(input.path)) throw new Error("Release input paths must be relative and unique")
      paths.add(input.path)
      requireString(input.sha256, "input digest", /^[0-9a-f]{64}$/)
      if (!Number.isSafeInteger(input.bytes) || input.bytes < 0) throw new Error("Invalid release input byte count")
    }
    for (const path of ["src/web/wrangler.toml", "src/web/blog/wrangler.toml", "src/web/custom-worker.ts", "src/web/blog/custom-worker.ts", "src/web/blog/out/blog.html", "src/web/out/index.html", "src/web/out/sw.js"]) {
      if (!paths.has(path)) throw new Error(`Missing required release input: ${path}`)
    }
    if (release.inputs.find(input => input.path === "src/web/out/sw.js").sha256 !== release.swSha256) {
      throw new Error("Release SW inputs do not match its declared digest")
    }
    if (!Array.isArray(release.assets) || release.assets.length === 0) throw new Error("Release asset catalogue is required")
    const urls = new Set()
    for (const asset of release.assets) {
      if (typeof asset.url !== "string" || !asset.url.startsWith("/") || asset.url.startsWith("//") || /[?#]/.test(asset.url) || urls.has(asset.url)) throw new Error("Invalid or duplicate release asset URL")
      urls.add(asset.url)
      const input = release.inputs.find(input => input.path === asset.path)
      if (!input || asset.sha256 !== input.sha256 || asset.bytes !== input.bytes || !["main", "blog"].includes(asset.zone)) throw new Error("Asset is not bound to a release input")
      if (asset.kind !== undefined && !["code", "fonts", "images"].includes(asset.kind)) throw new Error("Invalid runtime asset kind")
      if (asset.precache !== undefined && typeof asset.precache !== "boolean") throw new Error("Invalid precache marker")
      if (asset.precache && asset.revision !== null && (typeof asset.revision !== "string" || !asset.revision)) throw new Error("A precache asset requires its actual emitted revision or null")
    }
    for (const [zone, buildId] of [["main", release.mainBuildId], ["blog", release.blogBuildId]]) {
      for (const helper of ["_buildManifest.js", "_clientMiddlewareManifest.js", "_ssgManifest.js"]) {
        if (!release.assets.some(asset => asset.zone === zone && asset.url === `${zone === "blog" ? "/blog-static" : ""}/_next/static/${buildId}/${helper}`)) throw new Error("Release catalogue is missing an actual build helper")
      }
    }
    return [name, { ...release, root: resolve(root) }]
  }))
  const manifest = { schema: 1, runId, controlDirectory, defaultRelease: value.defaultRelease, releases }
  assertPublicStaticWriteSeparation(manifest, [owner])
  return manifest
}

export function assertPublicStaticInputs(manifest) {
  for (const release of Object.values(manifest.releases)) {
    for (const input of release.inputs) {
      const path = containedPath(release.root, input.path)
      containedPath(realpathSync(release.root), realpathSync(path))
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== input.bytes
        || createHash("sha256").update(readFileSync(path)).digest("hex") !== input.sha256) {
        throw new Error(`Public static QA input changed: ${input.path}`)
      }
    }
    const emitted = builtPrecacheEntries(readFileSync(resolve(release.root, "src/web/out/sw.js"), "utf8"))
    const declared = release.assets.filter(asset => asset.precache).map(({ url, revision }) => ({ url, revision }))
    const normalized = entries => JSON.stringify(entries.toSorted((a, b) => a.url.localeCompare(b.url)))
    if (normalized(emitted) !== normalized(declared)) throw new Error("Release precache catalogue does not match its actual emitted worker entries")
  }
}

export function builtPrecacheEntries(source) {
  const fileName = "/frozen-public-worker.js"
  const ast = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  if (ast.parseDiagnostics.length) throw new Error("Frozen worker has invalid JavaScript syntax")
  const options = { allowJs: true, noLib: true, noResolve: true, noEmit: true, target: ts.ScriptTarget.Latest }
  const host = { ...ts.createCompilerHost(options), getSourceFile: file => file === fileName ? ast : undefined, fileExists: file => file === fileName, readFile: file => file === fileName ? source : undefined }
  const checker = ts.createProgram([fileName], options, host).getTypeChecker()
  const nodes = []
  const visit = node => { nodes.push(node); ts.forEachChild(node, visit) }
  visit(ast)
  const nameOf = node => ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : undefined
  const candidates = nodes.filter(node => ts.isPropertyAssignment(node) && nameOf(node.name) === "precacheEntries" && ts.isNewExpression(node.parent.parent))
  if (candidates.length !== 1) throw new Error("Frozen worker must expose exactly one unambiguous precache constructor input")
  const fail = () => { throw new Error("Frozen precache input is not an unambiguous static array binding") }
  const statement = node => {
    let current = node
    while (current && !ts.isStatement(current)) current = current.parent
    return current
  }
  const directAssignment = node => {
    let current = node
    while (current.parent && !ts.isExpressionStatement(current.parent)) {
      const parent = current.parent
      if (!ts.isParenthesizedExpression(parent) && !(ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.CommaToken)) return false
      current = parent
    }
    return ts.isExpressionStatement(current.parent)
  }
  const linearScope = scope => {
    if (!scope) return false
    if (ts.isSourceFile(scope)) return true
    if (!ts.isBlock(scope) || (!ts.isArrowFunction(scope.parent) && !ts.isFunctionExpression(scope.parent))) return false
    if (scope.parent.asteriskToken || scope.parent.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)) return false
    let expression = scope.parent
    while (ts.isParenthesizedExpression(expression.parent)) expression = expression.parent
    const call = expression.parent
    return ts.isCallExpression(call) && call.expression === expression && ts.isExpressionStatement(call.parent) && linearScope(call.parent.parent)
  }
  const candidate = candidates[0]
  const optionsObject = candidate.parent
  const optionNames = new Set()
  for (const property of optionsObject.properties) {
    if (!ts.isPropertyAssignment(property)) return fail()
    const name = nameOf(property.name)
    if (!name || optionNames.has(name)) return fail()
    optionNames.add(name)
  }
  const constructor = optionsObject.parent
  let consumer = constructor
  while (ts.isParenthesizedExpression(consumer.parent)) consumer = consumer.parent
  const parent = consumer.parent
  if (!(ts.isVariableDeclaration(parent) && parent.initializer === consumer) && !(ts.isExpressionStatement(parent) && parent.expression === consumer)) return fail()
  if (!linearScope(statement(consumer)?.parent)) return fail()
  const unwrap = node => ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node
  const guards = new Set()
  const guardBinding = node => {
    if (!ts.isIfStatement(node) || node.elseStatement) return undefined
    const condition = unwrap(node.expression)
    if (!ts.isBinaryExpression(condition) || ![ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(condition.operatorToken.kind)) return undefined
    const operands = [unwrap(condition.left), unwrap(condition.right)]
    const length = operands.find(value => ts.isPropertyAccessExpression(value) && value.name.text === "length" && ts.isIdentifier(value.expression))
    if (!length || !operands.some(value => ts.isNumericLiteral(value) && value.text === "1")) return undefined
    const body = ts.isBlock(node.thenStatement) && node.thenStatement.statements.length === 1 ? node.thenStatement.statements[0] : node.thenStatement
    if (!ts.isThrowStatement(body) || !body.expression) return undefined
    const error = unwrap(body.expression)
    if (!ts.isNewExpression(error) || !ts.isIdentifier(error.expression) || error.expression.text !== "Error"
      || checker.getSymbolAtLocation(error.expression)?.declarations?.length || error.arguments?.length !== 1 || !ts.isStringLiteral(error.arguments[0])) return undefined
    return length.expression
  }
  const linearBefore = node => {
    const current = statement(node), scope = current?.parent
    if (!scope || (!ts.isSourceFile(scope) && !ts.isBlock(scope))) return false
    const index = scope.statements.indexOf(current)
    return index >= 0 && scope.statements.slice(0, index).every(value => ts.isVariableStatement(value) || ts.isExpressionStatement(value) || ts.isClassDeclaration(value) || ts.isFunctionDeclaration(value) || ts.isEmptyStatement(value) || (guardBinding(value) && (guards.add(value), true)))
  }
  if (!linearBefore(consumer)) return fail()
  if (nodes.some(node => ts.isWithStatement(node) || (ts.isIdentifier(node) && node.text === "eval"))) return fail()
  const symbolFor = node => ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
    ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node)
  const references = symbol => nodes.filter(node => ts.isIdentifier(node) && symbolFor(node) === symbol)
  const shape = root => {
    const names = new Map()
    const encode = node => {
      let value
      if (ts.isIdentifier(node)) { if (!names.has(node.text)) names.set(node.text, names.size); value = names.get(node.text) }
      else if (ts.isStringLiteral(node) || ts.isNumericLiteral(node)) value = node.text
      const children = []
      ts.forEachChild(node, child => { children.push(encode(child)) })
      return [node.kind, value, children]
    }
    return JSON.stringify(encode(root))
  }
  const template = ts.createSourceFile("initializer.js", "var init=(e,t,s)=>()=>{if(s)throw s[0];try{return e&&(t=e(e=0)),t}catch(r){throw s=[r],r}}", ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const initializerShape = shape(template.statements[0].declarationList.declarations[0].initializer)
  const emittedInitialization = (assignment, scope, use) => {
    const body = statement(assignment)?.parent, callback = body?.parent
    if (!body || !ts.isBlock(body) || body.statements.length !== 1 || !callback || !ts.isArrowFunction(callback) || callback.modifiers?.length || callback.parameters.length) return false
    const onlyStatement = body.statements[0]
    if (!ts.isExpressionStatement(onlyStatement)) return false
    let expression = onlyStatement.expression
    while (ts.isParenthesizedExpression(expression)) expression = expression.expression
    if (expression !== assignment) return false
    const factoryCall = callback.parent
    if (!ts.isCallExpression(factoryCall) || factoryCall.arguments.length !== 1 || factoryCall.arguments[0] !== callback || !ts.isIdentifier(factoryCall.expression)) return false
    const initialized = factoryCall.parent
    if (!ts.isVariableDeclaration(initialized) || initialized.initializer !== factoryCall || !ts.isIdentifier(initialized.name) || statement(initialized)?.parent !== scope) return false
    const factorySymbol = symbolFor(factoryCall.expression), initSymbol = symbolFor(initialized.name)
    const factory = factorySymbol?.declarations?.length === 1 ? factorySymbol.declarations[0] : undefined
    if (!factory || !ts.isVariableDeclaration(factory) || !factory.initializer || factory.initializer.end >= factoryCall.pos || shape(factory.initializer) !== initializerShape || statement(factory)?.parent !== scope) return false
    if (!references(factorySymbol).every(node => node === factory.name || (ts.isCallExpression(node.parent) && node.parent.expression === node))) return false
    const calls = references(initSymbol).filter(node => node !== initialized.name)
    if (!calls.length || !calls.every(node => ts.isCallExpression(node.parent) && node.parent.expression === node && !node.parent.arguments.length)) return false
    return calls.some(node => node.pos > initialized.end && node.pos < use.pos && directAssignment(node.parent) && statement(node)?.parent === scope && linearBefore(node))
  }
  const catalogueSymbols = new Set()
  const pureUrlMap = call => {
    if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== "map" || call.arguments.length !== 1) return false
    const callback = unwrap(call.arguments[0])
    if (!ts.isArrowFunction(callback) || callback.modifiers?.length || callback.parameters.length !== 1) return false
    const parameter = callback.parameters[0]
    if (!ts.isIdentifier(parameter.name) || parameter.initializer || parameter.dotDotDotToken || ts.isBlock(callback.body)) return false
    const symbol = symbolFor(parameter.name)
    const isParameter = node => ts.isIdentifier(unwrap(node)) && symbolFor(unwrap(node)) === symbol
    const isUrl = node => ts.isPropertyAccessExpression(unwrap(node)) && unwrap(node).name.text === "url" && isParameter(unwrap(node).expression)
    const body = unwrap(callback.body)
    if (isUrl(body)) return true
    if (!ts.isConditionalExpression(body)) return false
    const condition = unwrap(body.condition)
    if (!ts.isBinaryExpression(condition)) return false
    const equals = [ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken].includes(condition.operatorToken.kind)
    const differs = [ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(condition.operatorToken.kind)
    if (!equals && !differs) return false
    const values = [unwrap(condition.left), unwrap(condition.right)]
    if (!values.some(node => ts.isTypeOfExpression(node) && isParameter(node.expression)) || !values.some(node => ts.isStringLiteral(node) && node.text === "string")) return false
    return equals ? isParameter(body.whenTrue) && isUrl(body.whenFalse) : isUrl(body.whenTrue) && isParameter(body.whenFalse)
  }
  const mapRead = node => ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node && pureUrlMap(node.parent.parent)
  const readOnly = node => {
    const parent = node.parent
    return !(ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
      && !ts.isPrefixUnaryExpression(parent) && !ts.isPostfixUnaryExpression(parent) && !ts.isDeleteExpression(parent)
  }
  const arrayFor = (input, seen = new Set()) => {
    if (ts.isParenthesizedExpression(input)) return arrayFor(input.expression, seen)
    if (ts.isArrayLiteralExpression(input)) return input
    if (ts.isBinaryExpression(input) && input.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      && ts.isArrayLiteralExpression(unwrap(input.right)) && !unwrap(input.right).elements.length) return arrayFor(input.left, seen)
    if (!ts.isIdentifier(input)) return fail()
    const symbol = symbolFor(input)
    if (!symbol || seen.has(symbol) || symbol.declarations?.length !== 1) return fail()
    catalogueSymbols.add(symbol)
    const declaration = symbol.declarations[0]
    if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) return fail()
    const scope = statement(declaration)?.parent
    if (!scope || ts.isSourceFile(scope) || scope !== statement(input)?.parent || !linearScope(scope)) return fail()
    const writes = declaration.initializer ? [{ value: declaration.initializer, position: declaration.pos }] : []
    for (const node of nodes) {
      if (!ts.isIdentifier(node) || symbolFor(node) !== symbol || node === input || node === declaration.name) continue
      const parent = node.parent
      if (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && directAssignment(parent)
        && (statement(parent)?.parent === scope || emittedInitialization(parent, scope, input))) writes.push({ value: parent.right, position: parent.pos })
      else if (!mapRead(node)) return fail()
    }
    if (writes.length !== 1 || writes[0].position >= input.pos) return fail()
    return arrayFor(writes[0].value, new Set([...seen, symbol]))
  }
  const array = arrayFor(candidate.initializer)
  for (const guard of guards) {
    const symbol = symbolFor(guardBinding(guard))
    const declaration = symbol?.declarations?.length === 1 ? symbol.declarations[0] : undefined
    if (!declaration || !ts.isVariableDeclaration(declaration) || statement(declaration)?.parent !== statement(guard)?.parent || declaration.end >= guard.pos || !declaration.initializer) return fail()
    const filter = unwrap(declaration.initializer)
    if (!ts.isCallExpression(filter) || !ts.isPropertyAccessExpression(filter.expression) || filter.expression.name.text !== "filter" || filter.arguments.length !== 1) return fail()
    const map = unwrap(filter.expression.expression)
    if (!pureUrlMap(map)) return fail()
    const receiver = unwrap(map.expression.expression)
    if (!ts.isIdentifier(receiver) || !catalogueSymbols.has(symbolFor(receiver))) return fail()
    for (const reference of references(symbol)) {
      if (reference === declaration.name) continue
      const access = reference.parent
      if (!(ts.isPropertyAccessExpression(access) && access.expression === reference && access.name.text === "length" && readOnly(access))
        && !(ts.isElementAccessExpression(access) && access.expression === reference && ts.isNumericLiteral(access.argumentExpression) && access.argumentExpression.text === "0" && readOnly(access))) return fail()
    }
  }
  if (nodes.some(node => ts.isPropertyAccessExpression(node) && node.name.text === "prototype" && ts.isIdentifier(node.expression) && node.expression.text === "Array")) return fail()
  const entries = array.elements.map(element => {
    if (!ts.isObjectLiteralExpression(element)) return fail()
    const fields = new Map()
    for (const property of element.properties) {
      if (!ts.isPropertyAssignment(property)) return fail()
      const name = nameOf(property.name)
      if (!name || !["url", "revision", "integrity"].includes(name) || fields.has(name)) return fail()
      fields.set(name, property.initializer)
    }
    const url = fields.get("url"), revision = fields.get("revision")
    if (!url || !ts.isStringLiteral(url) || !url.text || !revision || (revision.kind !== ts.SyntaxKind.NullKeyword && !ts.isStringLiteral(revision))) return fail()
    if (fields.has("integrity") && !ts.isStringLiteral(fields.get("integrity"))) return fail()
    return { url: url.text, revision: revision.kind === ts.SyntaxKind.NullKeyword ? null : revision.text }
  })
  if (!entries.length || new Set(entries.map(entry => entry.url)).size !== entries.length) return fail()
  return entries
}

export function readPublicStaticManifest(path, ownedRoot, verify = true) {
  const bytes = readFileSync(path)
  const manifest = validatePublicStaticManifest(JSON.parse(bytes.toString("utf8")), ownedRoot)
  if (verify) assertPublicStaticInputs(manifest)
  return { ...manifest, digest: createHash("sha256").update(bytes).digest("hex") }
}

export function writePhaseFile(path, value) {
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
}

export function readPhaseFile(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null
}

export function validatePhaseCommand(command, manifest, receipt, now = Date.now()) {
  if (!command || command.runId !== manifest.runId || command.manifestDigest !== manifest.digest
    || !Number.isSafeInteger(command.sequence) || command.sequence !== receipt.sequence + 1
    || command.from !== receipt.release || !(command.to in manifest.releases)
    || !["switch", "release"].includes(command.action) || typeof command.caseId !== "string" || !command.caseId
    || (receipt.caseId !== undefined && command.caseId !== receipt.caseId)
    || (command.action === "switch" && command.to === command.from)
    || (command.action === "release" && (receipt.caseId !== command.caseId || command.to !== command.from || command.to !== manifest.defaultRelease))
    || !Number.isSafeInteger(command.deadline) || command.deadline <= now || command.deadline - now > 60_000
    || receipt.status !== "ready") throw new Error("Invalid, expired or foreign public static QA phase command")
  return command
}

export function phaseCommandDigest(command) {
  return createHash("sha256").update(JSON.stringify(command)).digest("hex")
}

const statePath = (runtimeRoot, endpoint) => ({ ...endpoint, persistTo: resolve(runtimeRoot, "src/web", endpoint.persistTo) })

export function phaseStableWorkerDefinitions(wranglerEntry, runtimeRoot, { routerConfigPath, apiConfigPath = "../api/wrangler.toml", endpoints = LOCAL_WORKER_ENDPOINTS }) {
  return [{
    label: "stable API/WS/queue",
    command: process.execPath,
    args: exactWorkerDevArgs(wranglerEntry, [routerConfigPath, apiConfigPath, "../ws-do/wrangler.toml", "../queue-worker/wrangler.toml"], statePath(runtimeRoot, endpoints.ws)),
  }]
}

export function resolveZoneIngressBackends({ workerMode, devZoneRouter, manifest, zoneBackends }) {
  if (!workerMode) return zoneBackends
  if (manifest) {
    return {
      main: zoneBackends.main,
      blog: zoneBackends.blog,
      api: { ...zoneBackends.api, headers: { [DEV_ZONE_HEADER]: "api" } },
    }
  }
  if (devZoneRouter) {
    return {
      main: zoneBackends.main,
      blog: zoneBackends.blog,
      api: { ...zoneBackends.main, headers: { [DEV_ZONE_HEADER]: "api" } },
    }
  }
  return {
    main: zoneBackends.main,
    blog: zoneBackends.blog,
  }
}

export function phaseWorkerDefinitions(manifest, releaseName, wranglerEntry, runtimeRoot, endpoints = LOCAL_WORKER_ENDPOINTS) {
  if (!manifest.releases?.[releaseName]) throw new Error("Unknown public static QA release")
  const release = manifest.releases[releaseName]
  return ["main", "blog"].map(zone => ({
    label: zone === "main" ? "main backend" : "Blog backend",
    command: process.execPath,
    args: exactWorkerDevArgs(wranglerEntry,
      [resolve(release.root, zone === "main" ? "src/web/wrangler.toml" : "src/web/blog/wrangler.toml")],
      statePath(runtimeRoot, endpoints[zone])),
  }))
}

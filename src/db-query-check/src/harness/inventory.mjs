import { availableParallelism } from 'node:os'
import { relative, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import ts from 'typescript'
import { walkMatchingFiles } from '../config.mjs'
import { fixedD1Read, sourceDrizzleRead, standaloneExistsReturn } from './source-plans.mjs'

const operations = new Set(['select', 'selectDistinct', 'insert', 'update', 'delete', 'prepare', 'exec', 'execute', 'run', 'all', 'get', 'findFirst', 'findMany'])

export function productionFile(file) {
  return !/(?:^|\/)(?:node_modules|dist|test|tests|__tests__|test-runtime|test-integration|e2e|e2e-ui|__mocks__|fixtures)(?:\/|$)|\.(?:test|spec|d)\.[cm]?[jt]sx?$/.test(file)
}

export function backendFiles(config, includeFixtures = false) {
  const { root, inventory } = config
  const directories = [...inventory.backendRoots, ...(includeFixtures ? inventory.fixtureRoots : [])]
  const files = directories.flatMap(directory =>
    walkMatchingFiles(root, directory, (relPath, name) => {
      if (!/\.[cm]?[jt]sx?$/.test(name)) return false
      if (includeFixtures) return !/\.d\.[cm]?[jt]s$/.test(relPath)
      return productionFile(relPath)
    }).map(relPath => resolve(root, relPath)),
  )
  return [...new Set(files)].sort()
}

function enclosingFunction(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) return parent.name?.getText() ?? '<anonymous>'
    if ((ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) && ts.isVariableDeclaration(parent.parent)) return parent.parent.name.getText()
  }
  return '<module>'
}

function countsCompiledParameters(builder, checker) {
  const { expression, parent: params } = builder
  if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== 'toSQL' || builder.arguments.length) return false
  if (!params || !ts.isPropertyAccessExpression(params) || params.name.text !== 'params') return false
  const count = params.parent
  return count && ts.isPropertyAccessExpression(count) && count.name.text === 'length' &&
    checker.getSymbolAtLocation(expression.name)?.declarations?.some(declaration =>
      declaration.getSourceFile().fileName.replaceAll('\\', '/').includes('/drizzle-orm/'))
}

function groupFilesByProject(config, override, includeFixtures) {
  const { root, inventory: invConfig } = config
  const files = override ? Object.keys(override).map(file => resolve(root, file)) : backendFiles(config, includeFixtures)
  const projects = new Map()
  for (const file of files) {
    const path = relative(root, file).replaceAll('\\', '/')
    const project = invConfig.resolveTsProject(path)
    if (!projects.has(project)) projects.set(project, [])
    projects.get(project).push(file)
  }
  return { files, projects }
}

export function scanProjectInventory({
  root,
  project,
  projectFiles,
  includeFixtures = false,
  override = null,
  workerTypePaths = null,
  drizzleDbTypeFiles = null,
  drizzleSchemaDir = null,
  drizzleSchemaFilePattern = null,
}) {
  const generatedWorkerTypes = workerTypePaths?.generated
    ? resolve(root, workerTypePaths.generated).replaceAll('\\', '/')
    : null
  const sharedWorkerTypes = workerTypePaths?.workersTypes
    ? resolve(root, workerTypePaths.workersTypes)
    : null
  const sites = []
  const fixtureSites = []
  const sourceStatements = []
  const sourceDrizzlePlans = []
  const ordinals = new Map()
  const configPath = resolve(root, project, 'tsconfig.json')
  const settings = ts.readConfigFile(configPath, ts.sys.readFile)
  if (settings.error) throw new Error(ts.flattenDiagnosticMessageText(settings.error.messageText, '\n'))
  const parsed = ts.parseJsonConfigFileContent(settings.config, ts.sys, resolve(root, project), undefined, configPath)
  const options = {
    ...parsed.options,
    ...(sharedWorkerTypes ? { paths: { '@cloudflare/workers-types': [sharedWorkerTypes], ...parsed.options.paths } } : {}),
  }
  const host = ts.createCompilerHost(options)
  if (override) {
    const read = host.readFile
    host.readFile = file => override[relative(root, file).replaceAll('\\', '/')] ?? read(file)
  }
  const ambientFiles = parsed.fileNames.filter(file => /\.d\.[cm]?ts$/.test(file))
  const program = ts.createProgram([...projectFiles, ...ambientFiles], options, host)
  const checker = program.getTypeChecker()
  for (const file of projectFiles) {
    const source = program.getSourceFile(file)
    if (!source) continue
    const path = relative(root, file).replaceAll('\\', '/')
    const fixture = !productionFile(path)
    const insertSelectReceivers = new Map()
    const visit = node => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && operations.has(node.expression.name.text)) {
        const method = node.expression.name.text
        if (fixture && (!includeFixtures || !['select', 'selectDistinct', 'insert', 'update', 'delete', 'prepare'].includes(method))) return ts.forEachChild(node, visit)
        const receiver = node.expression.expression
        const fluentTerminal = ['all', 'get', 'run', 'execute'].includes(method) && ts.isCallExpression(receiver)
        const declarations = fluentTerminal ? [] : checker.getPropertyOfType(checker.getNonNullableType(checker.getTypeAtLocation(receiver)), method)?.declarations ?? []
        const declarationFiles = declarations.map(item => item.getSourceFile().fileName.replaceAll('\\', '/'))
        const isWorkerSql = declarations.some((declaration, index) =>
          (declarationFiles[index].includes('@cloudflare/workers-types/') || (generatedWorkerTypes && declarationFiles[index] === generatedWorkerTypes)) &&
          /^(?:D1Database|D1DatabaseSession|D1PreparedStatement|SqlStorage)$/.test(declaration.parent?.name?.getText() ?? ''),
        )
        const isDrizzle = declarationFiles.some(declPath => declPath.includes('/drizzle-orm/'))
        const isDb = isWorkerSql || declarationFiles.some(declPath => /(?:drizzle-orm|better-sqlite3|@types\/node\/sqlite)/.test(declPath))
        const unknown = !declarations.length
        let fixtureProof
        if (fixture && isDb) {
          if (method === 'prepare' && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) fixtureProof = 'literal-sql'
          else if (method !== 'prepare' && declarationFiles.some(declPath => declPath.includes('drizzle-orm/'))) fixtureProof = 'orm-builder'
        }
        if ((fixture ? fixtureProof : isDb || unknown) && !fluentTerminal) {
          let chain = node
          while (chain.parent && (ts.isPropertyAccessExpression(chain.parent) || ts.isCallExpression(chain.parent) && chain.parent.expression === chain)) chain = chain.parent
          let builder = node
          let beforeAlias
          while (ts.isPropertyAccessExpression(builder.parent) && ts.isCallExpression(builder.parent.parent) && builder.parent.parent.expression === builder.parent) {
            if (['all', 'get', 'run', 'execute', 'then', 'catch', 'finally'].includes(builder.parent.name.text)) break
            if (builder.parent.name.text === 'as' && ['select', 'selectDistinct'].includes(method)) beforeAlias ??= builder
            builder = builder.parent.parent
          }
          const functionName = enclosingFunction(node)
          const prefix = `${path}:${functionName}:${method}`
          const ordinal = (ordinals.get(prefix) ?? 0) + 1
          ordinals.set(prefix, ordinal)
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1
          const endLine = source.getLineAndCharacterOfPosition(chain.getEnd()).line + 1
          const site = { key: `${prefix}:${ordinal}`, file: path, functionName, method, line, endLine, start: node.getStart(), builderEnd: (beforeAlias ?? builder).getEnd(), resolution: isDb ? 'database-type' : 'unresolved-receiver', instrumentation: ts.isOptionalChain(builder) ? 'optional-chain-unverified' : 'construction' }
          if (!fixture && !beforeAlias && isDrizzle && site.instrumentation === 'construction' && countsCompiledParameters(builder, checker)) site.compilationOnly = 'parameter-count'
          if (fixture) fixtureSites.push({ ...site, kind: 'test-fixture', proof: fixtureProof, literalSql: fixtureProof === 'literal-sql' ? node.arguments[0].text : undefined })
          else {
            sites.push(site)
            if (isDrizzle && site.instrumentation === 'construction') {
              if (method === 'select' && ts.isCallExpression(receiver) &&
                  ts.isPropertyAccessExpression(receiver.expression) && receiver.expression.name.text === 'insert') {
                insertSelectReceivers.set(receiver, site)
              }
              const selectSite = insertSelectReceivers.get(node)
              if (method === 'insert' && selectSite?.start === site.start && selectSite.builderEnd === site.builderEnd) {
                selectSite.insertBuilderSiteKey = site.key
              }
            }
            if (method === 'prepare' && isWorkerSql && site.instrumentation === 'construction') {
              const statement = fixedD1Read(node, checker)
              if (statement) sourceStatements.push({ siteKey: site.key, ...statement })
            }
            if (['select', 'selectDistinct'].includes(method) && isDb && site.instrumentation === 'construction') {
              const standaloneExists = isDrizzle && !beforeAlias && standaloneExistsReturn(builder, checker)
              const statement = sourceDrizzleRead(node, builder, checker, root, {
                standaloneExists,
                drizzleDbTypeFiles,
                drizzleSchemaDir,
                drizzleSchemaFilePattern,
              })
              if (statement && standaloneExists) site.compilationOnly = 'standalone-exists'
              else if (statement) sourceDrizzlePlans.push({ siteKey: site.key, ...statement })
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return { sites, fixtureSites, sourceStatements, sourceDrizzlePlans }
}

function mergeProjectResults(root, files, results) {
  const sites = []
  const fixtureSites = []
  const sourceStatements = []
  const sourceDrizzlePlans = []
  for (const result of results) {
    sites.push(...result.sites)
    fixtureSites.push(...result.fixtureSites)
    sourceStatements.push(...result.sourceStatements)
    sourceDrizzlePlans.push(...result.sourceDrizzlePlans)
  }
  return {
    filesScanned: files.filter(file => productionFile(relative(root, file).replaceAll('\\', '/'))).length,
    sites,
    fixtureSites,
    sourceStatements,
    sourceDrizzlePlans,
  }
}

export function inventoryQueries(config, override, { includeFixtures = false } = {}) {
  const { root, inventory: invConfig } = config
  const { files, projects } = groupFilesByProject(config, override, includeFixtures)
  const results = []
  for (const [project, projectFiles] of projects) {
    results.push(scanProjectInventory({
      root,
      project,
      projectFiles,
      includeFixtures,
      override,
      workerTypePaths: invConfig.workerTypePaths,
      drizzleDbTypeFiles: invConfig.drizzleDbTypeFiles,
      drizzleSchemaDir: invConfig.drizzleSchemaDir,
      drizzleSchemaFilePattern: invConfig.drizzleSchemaFilePattern,
    }))
  }
  return mergeProjectResults(root, files, results)
}

function runProjectWorker(workerUrl, payload) {
  return new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(workerUrl, { workerData: payload })
    let settled = false
    worker.once('message', value => {
      settled = true
      resolvePromise(value)
    })
    worker.once('error', error => {
      if (!settled) {
        settled = true
        rejectPromise(error)
      }
    })
    worker.once('exit', code => {
      if (!settled) {
        settled = true
        rejectPromise(new Error(`Inventory worker for ${payload.project} exited with code ${code}`))
      }
    })
  })
}

export async function inventoryQueriesAsync(config, override, { includeFixtures = false, concurrency } = {}) {
  if (override) return inventoryQueries(config, override, { includeFixtures })
  const { root, inventory: invConfig } = config
  const { files, projects } = groupFilesByProject(config, undefined, includeFixtures)
  const entries = [...projects.entries()]
  if (entries.length <= 1) return inventoryQueries(config, undefined, { includeFixtures })
  const workerUrl = new URL('./inventory-worker.mjs', import.meta.url)
  const maxConcurrency = Math.max(1, Math.min(entries.length, concurrency ?? availableParallelism()))
  const results = Array.from({ length: entries.length })
  // Run larger TS projects first so tail latency is bounded by the single largest project.
  const order = entries.map(([, projectFiles], index) => ({ index, size: projectFiles.length }))
    .sort((left, right) => right.size - left.size)
  let nextCursor = 0
  const workers = Array.from({ length: maxConcurrency }, async () => {
    while (nextCursor < order.length) {
      const { index } = order[nextCursor++]
      const [project, projectFiles] = entries[index]
      results[index] = await runProjectWorker(workerUrl, {
        root,
        project,
        projectFiles,
        includeFixtures,
        workerTypePaths: invConfig.workerTypePaths,
        drizzleDbTypeFiles: invConfig.drizzleDbTypeFiles,
        drizzleSchemaDir: invConfig.drizzleSchemaDir,
        drizzleSchemaFilePattern: invConfig.drizzleSchemaFilePattern,
      })
    }
  })
  await Promise.all(workers)
  return mergeProjectResults(root, files, results)
}

export function sourceFrames(root, stack, backendRoots = []) {
  const frames = []
  const windows = /^[A-Za-z]:[\\/]/.test(root) || root.startsWith('\\\\')
  for (const rawLine of stack.split('\n')) {
    let end = rawLine.length
    while (end > 0 && (rawLine[end - 1] === '\r' || rawLine[end - 1] === ' ' || rawLine[end - 1] === '\t')) end -= 1
    if (end > 0 && rawLine[end - 1] === ')') end -= 1
    const colSep = rawLine.lastIndexOf(':', end - 1)
    if (colSep <= 0) continue
    const lineSep = rawLine.lastIndexOf(':', colSep - 1)
    if (lineSep <= 0) continue
    const lineText = rawLine.slice(lineSep + 1, colSep)
    const colText = rawLine.slice(colSep + 1, end)
    if (!/^\d+$/.test(lineText) || !/^\d+$/.test(colText)) continue
    const prefix = rawLine.slice(0, lineSep)
    const boundary = Math.max(prefix.lastIndexOf('('), prefix.lastIndexOf(')'))
    const candidate = boundary !== -1 ? prefix.slice(boundary + 1) : prefix
    const start = candidate.search(/(?:file:\/\/\/|[A-Za-z]:[\\/]|\/)/)
    if (start === -1) continue
    let file = candidate.slice(start)
    if (file.startsWith('file:')) {
      try { file = fileURLToPath(file, { windows }) } catch { continue }
    }
    file = (windows ? win32.relative(root, file) : relative(root, file)).replaceAll('\\', '/')
    if (backendRoots.some(directory => file.startsWith(`${directory}/`)) && productionFile(file)) {
      frames.push({ file, line: Number(lineText), column: Number(colText) })
    }
  }
  return frames
}

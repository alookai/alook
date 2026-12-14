import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, mergeConfig } from 'vitest/config'
import { instrumentModule } from './source-context.mjs'
import { selectFilteredDbTestFiles } from './select-tests.mjs'

export function createVitestConfig(config) {
  const { root } = config
  const setup = fileURLToPath(new URL('./setup.mjs', import.meta.url))
  const captureDir = process.env.DB_QUERY_CHECK_CAPTURE_DIR
  const inventoryPath = process.env.DB_QUERY_CHECK_INVENTORY
  if (!captureDir || !inventoryPath) {
    throw new Error('DB query Vitest config requires DB_QUERY_CHECK_CAPTURE_DIR and DB_QUERY_CHECK_INVENTORY')
  }
  const configuredCacheDir = process.env.DB_QUERY_CHECK_VITEST_CACHE_DIR?.trim()
  const fsModuleCachePath = configuredCacheDir
    ? resolve(root, configuredCacheDir)
    : resolve(root, 'node_modules/.cache/db-query-check/vitest-cache')
  const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'))
  const sites = [...inventory.sites, ...(inventory.fixtureSites ?? [])]
  const sitesByFile = new Map()
  for (const site of sites) {
    if (site.instrumentation === 'optional-chain-unverified') continue
    let list = sitesByFile.get(site.file)
    if (!list) {
      list = []
      sitesByFile.set(site.file, list)
    }
    list.push(site)
  }
  const sourceContextHash = createHash('sha256')
    .update(readFileSync(new URL('./source-context.mjs', import.meta.url)))
    .digest('hex')
    .slice(0, 12)
  const siteHashByFile = new Map()
  for (const [file, fileSites] of sitesByFile) {
    siteHashByFile.set(
      file,
      `db-query-source:v1:${sourceContextHash}:${createHash('sha256').update(JSON.stringify(fileSites)).digest('hex').slice(0, 16)}`,
    )
  }
  const plugin = {
    name: 'db-query-source',
    enforce: 'pre',
    configureVitest({ defineCacheKeyGenerator }) {
      defineCacheKeyGenerator(({ id }) => {
        const separator = id.indexOf('?')
        const file = relative(root, separator < 0 ? id : id.slice(0, separator)).replaceAll('\\', '/')
        return siteHashByFile.get(file) ?? `db-query-source:v1:${sourceContextHash}:none`
      })
    },
    transform(code, id) {
      const transformed = instrumentModule(code, id, root, sitesByFile)
      return transformed === undefined ? undefined : { code: transformed, map: null }
    },
  }

  const resolvedEnv = config.hooks?.resolveEnv ? config.hooks.resolveEnv(process.env) : {}
  const requestedWorkers = Number(process.env.DB_QUERY_CHECK_WORKERS || resolvedEnv.workers)
  const maxWorkers = Number.isInteger(requestedWorkers) && requestedWorkers > 0
    ? requestedWorkers
    : Math.min(8, Math.max(2, availableParallelism()))

  const projects = config.vitest.projects.map(project =>
    mergeConfig(project.config, {
      root: resolve(root, project.directory),
      plugins: [plugin],
      test: {
        name: project.name,
        setupFiles: [setup],
        fsModuleCachePath,
        ...(project.extraEnv ? { env: project.extraEnv } : {}),
      },
    }),
  )

  if (config.vitest.filteredProject) {
    const filtered = config.vitest.filteredProject
    const filterEnabled = process.env.DB_QUERY_CHECK_FILTER === '1'
    const makeFilteredProject = (name, include, extraEnv) => {
      const merged = mergeConfig(filtered.config, {
        root: resolve(root, filtered.directory),
        plugins: [plugin],
        test: {
          name,
          setupFiles: [setup],
          fsModuleCachePath,
          ...(extraEnv ? { env: extraEnv } : {}),
        },
      })
      if (include) merged.test.include = include
      return merged
    }

    if (filterEnabled && config.testSelection) {
      const selected = selectFilteredDbTestFiles(root, config.testSelection, inventory)
      if (selected.dbTestFiles.length > 0) {
        projects.push(makeFilteredProject(filtered.name, selected.dbTestFiles))
      }
      if (selected.authTestFiles.length > 0) {
        projects.push(makeFilteredProject(filtered.authName ?? `${filtered.name}-auth`, selected.authTestFiles, { DB_QUERY_CHECK_AUTH_TRACE: '1' }))
      }
    } else {
      projects.push(makeFilteredProject(filtered.name, null, { DB_QUERY_CHECK_AUTH_TRACE: '1' }))
    }
  }

  if (config.vitest.integrationTests.length > 0) {
    projects.push({
      root,
      plugins: [plugin],
      test: {
        name: 'db-tool-integration',
        environment: 'node',
        include: config.vitest.integrationTests,
        setupFiles: [setup],
        fsModuleCachePath,
      },
    })
  }

  return defineConfig({
    test: {
      projects,
      maxWorkers,
      fileParallelism: true,
      fsModuleCachePath,
    },
  })
}

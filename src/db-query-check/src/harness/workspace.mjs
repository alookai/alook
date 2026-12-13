import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

export function readWorkspacePackageRoots(root) {
  const manifestPath = resolve(root, 'pnpm-workspace.yaml')
  if (!existsSync(manifestPath)) return []
  return [...readFileSync(manifestPath, 'utf8')
    .matchAll(/^[ ]{2}- ["']([^"']+)["']$/gm)]
    .map(match => match[1].replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, ''))
}

export function verifyWorkspacePackages(root) {
  const packages = readWorkspacePackageRoots(root).map(directory => ({
    directory,
    ...JSON.parse(readFileSync(resolve(root, directory, 'package.json'), 'utf8')),
  }))
  const byName = new Map(packages.map(pkg => [pkg.name, pkg]))
  if (!packages.length || byName.size !== packages.length) {
    throw new Error('Workspace manifest must identify distinct local packages')
  }
  const consumers = [...packages]
  const rootManifestPath = resolve(root, 'package.json')
  if (existsSync(rootManifestPath)) {
    consumers.unshift({ directory: '.', ...JSON.parse(readFileSync(rootManifestPath, 'utf8')) })
  }
  const links = []
  const failures = []
  for (const pkg of consumers) {
    const manifestFile = pkg.directory === '.' ? rootManifestPath : resolve(root, pkg.directory, 'package.json')
    const require = createRequire(manifestFile)
    const dependencies = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies }
    for (const name of Object.keys(dependencies).filter(dep => byName.has(dep))) {
      const expected = byName.get(name).directory
      const actual = (require.resolve.paths(name) ?? [])
        .map(directory => resolve(directory, name))
        .find(directory => existsSync(resolve(directory, 'package.json')))
      if (!actual) failures.push(`${pkg.directory}: missing workspace dependency ${name}`)
      else if (realpathSync(actual) !== realpathSync(resolve(root, expected))) {
        failures.push(`${pkg.directory}: ${name} resolves to ${realpathSync(actual)}, expected this worktree's ${expected}`)
      } else links.push({ consumer: pkg.directory, dependency: name, target: expected })
    }
  }
  if (failures.length) {
    throw new Error(`Mixed or incomplete workspace dependencies; install dependencies in this worktree before checking SQL. Shared external package stores are allowed.\n${failures.join('\n')}`)
  }
  return links
}

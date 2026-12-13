import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyWorkspacePackages } from '../src/index.mjs'

test('workspace source checks reject foreign or missing internal links and allow external package stores', t => {
  const directory = mkdtempSync(join(tmpdir(), 'query-workspace-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const root = join(directory, 'candidate')
  const foreign = join(directory, 'other-checkout')
  for (const path of ['packages/core', 'packages/app/node_modules/@fixture']) mkdirSync(join(root, path), { recursive: true })
  mkdirSync(foreign)
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/core"\n  - "packages/app"\n')
  writeFileSync(join(root, 'packages/core/package.json'), JSON.stringify({ name: '@fixture/core' }))
  writeFileSync(join(root, 'packages/app/package.json'), JSON.stringify({ name: '@fixture/app', dependencies: { '@fixture/core': 'workspace:*', 'external-library': '1' } }))
  writeFileSync(join(foreign, 'package.json'), JSON.stringify({ name: '@fixture/core' }))
  const link = join(root, 'packages/app/node_modules/@fixture/core')
  symlinkSync(foreign, link, 'junction')
  assert.throws(() => verifyWorkspacePackages(root), /Mixed or incomplete workspace dependencies/)
  rmSync(link)
  symlinkSync(join(root, 'packages/core'), link, 'junction')
  symlinkSync(foreign, join(root, 'packages/app/node_modules/external-library'), 'junction')
  assert.deepEqual(verifyWorkspacePackages(root), [{ consumer: 'packages/app', dependency: '@fixture/core', target: 'packages/core' }])
  rmSync(link)
  assert.throws(() => verifyWorkspacePackages(root), /missing workspace dependency @fixture\/shared|missing workspace dependency @fixture\/core/)
})

test('workspace source checks also validate root package.json workspace symlinks', t => {
  const directory = mkdtempSync(join(tmpdir(), 'query-workspace-root-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const root = join(directory, 'candidate')
  const foreign = join(directory, 'other-checkout')
  for (const path of ['packages/core', 'node_modules/@fixture']) mkdirSync(join(root, path), { recursive: true })
  mkdirSync(foreign)
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/core"\n')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'root-monorepo', private: true, devDependencies: { '@fixture/core': 'workspace:*' } }))
  writeFileSync(join(root, 'packages/core/package.json'), JSON.stringify({ name: '@fixture/core' }))
  writeFileSync(join(foreign, 'package.json'), JSON.stringify({ name: '@fixture/core' }))
  const rootLink = join(root, 'node_modules/@fixture/core')
  symlinkSync(foreign, rootLink, 'junction')
  assert.throws(() => verifyWorkspacePackages(root), /Mixed or incomplete workspace dependencies/)
  rmSync(rootLink)
  symlinkSync(join(root, 'packages/core'), rootLink, 'junction')
  assert.deepEqual(verifyWorkspacePackages(root), [{ consumer: '.', dependency: '@fixture/core', target: 'packages/core' }])
  rmSync(rootLink)
  assert.throws(() => verifyWorkspacePackages(root), /\.: missing workspace dependency @fixture\/core/)
})

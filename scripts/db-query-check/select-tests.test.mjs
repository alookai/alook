import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { selectWebDbTestFiles } from './select-tests.mjs'

function writeFixture(root, relPath, content) {
  const target = join(root, relPath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

test('selectWebDbTestFiles includes SQLite, Drizzle, fixture, compilation-only, and Better Auth tests while skipping pure UI/util tests', () => {
  const root = mkdtempSync(join(tmpdir(), 'alook-db-select-test-'))
  try {
    writeFixture(root, 'src/web/src/lib/pure.ts', 'export const add = (a: number, b: number) => a + b\n')
    writeFixture(root, 'src/web/src/lib/pure.test.ts', 'import { add } from "./pure"\nexport const ok = add(1, 2)\n')

    writeFixture(root, 'src/web/src/lib/sqlite-helper.ts', 'import Database from "better-sqlite3"\nexport const open = () => new Database(":memory:")\n')
    writeFixture(root, 'src/web/src/app/api/items/route.test.ts', 'import { open } from "@/lib/sqlite-helper"\nexport const db = open()\n')

    writeFixture(root, 'src/web/src/lib/auth.ts', 'import { betterAuth } from "better-auth"\nexport const auth = betterAuth({})\n')
    writeFixture(root, 'src/web/src/app/api/auth/session.test.ts', 'import { auth } from "@/lib/auth"\nexport const s = auth\n')
    writeFixture(
      root,
      'src/web/src/app/api/mocked-auth/route.test.ts',
      'import { vi } from "vitest"\nvi.mock("@/lib/auth", () => ({ auth: {} }))\nimport { auth } from "@/lib/auth"\nimport { open } from "@/lib/sqlite-helper"\nexport const x = [auth, open]\n',
    )
    writeFixture(
      root,
      'src/web/src/app/api/mocked-all/route.test.ts',
      'import { vi } from "vitest"\nvi.mock("@/lib/auth", () => ({ auth: {} }))\nimport { auth } from "@/lib/auth"\nexport const x = auth\n',
    )

    writeFixture(root, 'src/web/src/lib/compile-only.ts', 'export const countParams = () => 1\n')
    writeFixture(root, 'src/web/src/lib/compile-only.test.ts', 'import { countParams } from "./compile-only"\nexport const n = countParams()\n')

    writeFixture(root, 'src/web/src/lib/fixture-sql.test.ts', 'export const run = () => "SELECT 1"\n')
    writeFixture(root, 'src/web/src/components/button.dom.test.tsx', 'import Database from "better-sqlite3"\nexport const d = Database\n')

    const selection = selectWebDbTestFiles(root, {
      sites: [{ file: 'src/web/src/lib/compile-only.ts', compilationOnly: 'parameter-count' }],
      fixtureSites: [{ file: 'src/web/src/lib/fixture-sql.test.ts' }],
    })

    assert.equal(selection.totalWebTests, 7)
    assert.deepEqual(selection.dbTestFiles, [
      'src/app/api/items/route.test.ts',
      'src/app/api/mocked-auth/route.test.ts',
      'src/lib/compile-only.test.ts',
      'src/lib/fixture-sql.test.ts',
    ])
    assert.deepEqual(selection.authTestFiles, [
      'src/app/api/auth/session.test.ts',
    ])
    assert.equal(selection.skippedCount, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

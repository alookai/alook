import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { selectFilteredDbTestFiles } from '../src/index.mjs'

function writeFixture(root, relPath, content) {
  const target = join(root, relPath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

test('selectFilteredDbTestFiles includes SQLite, Drizzle, fixture, compilation-only, and Better Auth tests while skipping pure UI/util tests', () => {
  const root = mkdtempSync(join(tmpdir(), 'db-query-select-test-'))
  try {
    writeFixture(root, 'packages/app/src/lib/pure.ts', 'export const add = (a: number, b: number) => a + b\n')
    writeFixture(root, 'packages/app/src/lib/pure.test.ts', 'import { add } from "./pure"\nexport const ok = add(1, 2)\n')

    writeFixture(root, 'packages/app/src/lib/sqlite-helper.ts', 'import Database from "better-sqlite3"\nexport const open = () => new Database(":memory:")\n')
    writeFixture(root, 'packages/app/src/routes/items/route.test.ts', 'import { open } from "@/lib/sqlite-helper"\nexport const db = open()\n')

    writeFixture(root, 'packages/app/src/lib/auth.ts', 'import { betterAuth } from "better-auth"\nexport const auth = betterAuth({})\n')
    writeFixture(root, 'packages/app/src/routes/auth/session.test.ts', 'import { auth } from "@/lib/auth"\nexport const s = auth\n')
    writeFixture(
      root,
      'packages/app/src/routes/mocked-auth/route.test.ts',
      'import { vi } from "vitest"\nvi.mock("@/lib/auth", () => ({ auth: {} }))\nimport { auth } from "@/lib/auth"\nimport { open } from "@/lib/sqlite-helper"\nexport const x = [auth, open]\n',
    )
    writeFixture(
      root,
      'packages/app/src/routes/mocked-all/route.test.ts',
      'import { vi } from "vitest"\nvi.mock("@/lib/auth", () => ({ auth: {} }))\nimport { auth } from "@/lib/auth"\nexport const x = auth\n',
    )

    writeFixture(root, 'packages/app/src/lib/compile-only.ts', 'export const countParams = () => 1\n')
    writeFixture(root, 'packages/app/src/lib/compile-only.test.ts', 'import { countParams } from "./compile-only"\nexport const n = countParams()\n')

    writeFixture(root, 'packages/app/src/lib/fixture-sql.test.ts', 'export const run = () => "SELECT 1"\n')
    writeFixture(root, 'packages/app/src/components/button.dom.test.tsx', 'import Database from "better-sqlite3"\nexport const d = Database\n')

    const selection = selectFilteredDbTestFiles(
      root,
      {
        projectRoot: 'packages/app',
        scanDir: 'packages/app/src',
        aliases: { '@/': 'packages/app/src' },
        authEntryFile: 'packages/app/src/lib/auth.ts',
        includeTestFile: rel => /\.test\.tsx?$/.test(rel) && !/\.dom\.test\.tsx?$/.test(rel),
      },
      {
        sites: [{ file: 'packages/app/src/lib/compile-only.ts', compilationOnly: 'parameter-count' }],
        fixtureSites: [{ file: 'packages/app/src/lib/fixture-sql.test.ts' }],
      },
    )

    assert.equal(selection.totalTests, 7)
    assert.deepEqual(selection.dbTestFiles, [
      'src/lib/compile-only.test.ts',
      'src/lib/fixture-sql.test.ts',
      'src/routes/items/route.test.ts',
      'src/routes/mocked-auth/route.test.ts',
    ])
    assert.deepEqual(selection.authTestFiles, [
      'src/routes/auth/session.test.ts',
    ])
    assert.equal(selection.skippedCount, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

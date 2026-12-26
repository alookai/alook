import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const sdkDir = path.resolve(import.meta.dirname, "..")
const require = createRequire(import.meta.url)
const tscEntry = require.resolve("typescript/bin/tsc")
const isWindows = process.platform === "win32"

function parseTarballArg(argv) {
  const idx = argv.indexOf("--tarball")
  return idx >= 0 && argv[idx + 1] ? path.resolve(argv[idx + 1]) : null
}

function assert(cond, message) {
  if (!cond) throw new Error(`@alook/sdk packed verification failed: ${message}`)
}

export function verifyPackedSdk(options = {}) {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "alook-sdk-packed-"))
  try {
    let tarball = options.tarballPath ?? null
    if (!tarball) {
      const packDir = path.join(tmpRoot, "pack")
      mkdirSync(packDir, { recursive: true })
      const distReady = existsSync(path.join(sdkDir, "dist", "index.js"))
        && existsSync(path.join(sdkDir, "LICENSE"))
      execFileSync("pnpm", ["pack", "--pack-destination", packDir], {
        cwd: sdkDir,
        stdio: "pipe",
        shell: isWindows,
        env: distReady ? { ...process.env, ALOOK_SDK_SKIP_PREPACK: "1" } : process.env,
      })
      const tgz = readdirSync(packDir).find((name) => name.endsWith(".tgz"))
      assert(tgz, "pnpm pack did not emit a .tgz tarball")
      tarball = path.join(packDir, tgz)
    }
    assert(existsSync(tarball), `tarball not found: ${tarball}`)

    const entries = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).split(/\r?\n/).filter(Boolean)
    assert(entries.includes("package/package.json"), "missing package/package.json")
    assert(entries.includes("package/README.md"), "missing package/README.md")
    assert(entries.includes("package/LICENSE"), "missing package/LICENSE")

    const srcPkg = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8"))
    const pubExports = srcPkg.publishConfig?.exports ?? {}
    const internalSubpaths = Object.keys(srcPkg.exports ?? {}).filter((k) => !(k in pubExports))
    const internalStems = internalSubpaths.flatMap((sub) => {
      const devTarget = srcPkg.exports?.[sub]
      const devPath = typeof devTarget === "string" ? devTarget : devTarget?.import
      return devPath?.startsWith("./src/") && devPath.endsWith(".ts")
        ? [devPath.slice("./src/".length, -".ts".length)]
        : []
    })

    for (const entry of entries) {
      assert(!entry.startsWith("package/src/"), `source file leaked into tarball: ${entry}`)
      assert(!entry.includes(".test."), `test file leaked into tarball: ${entry}`)
      for (const stem of internalStems) {
        assert(!entry.includes(stem), `internal adapter "${stem}" leaked into tarball: ${entry}`)
      }
    }

    const pkgText = execFileSync("tar", ["-xOf", tarball, "package/package.json"], { encoding: "utf8" })
    assert(!pkgText.includes("workspace:"), "packed package.json contains workspace: protocol")
    assert(!pkgText.includes("./src/"), "packed package.json still references ./src/")
    for (const internalSub of internalSubpaths) {
      assert(!pkgText.includes(internalSub), `packed package.json leaks internal subpath ${internalSub}`)
    }

    const pkg = JSON.parse(pkgText)
    assert(pkg.private !== true, "packed package.json must not be private")
    assert(pkg.sideEffects === false, "packed package.json must set sideEffects: false")
    assert(pkg.license === "Apache-2.0", `unexpected license: ${pkg.license}`)
    assert(Object.keys(pkg.dependencies ?? {}).length === 0, "packed package.json must have 0 runtime deps")
    assert(pkg.publishConfig?.access === "public", "missing publishConfig.access: public")

    const subpaths = Object.keys(pkg.exports ?? {})
    assert(subpaths.includes("."), "missing root export '.'")
    for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
      assert(!subpath.includes("internal"), `internal subpath exported: ${subpath}`)
      const jsRel = `package/${String(target.import).replace(/^\.\//, "")}`
      const dtsRel = `package/${String(target.types).replace(/^\.\//, "")}`
      assert(entries.includes(jsRel), `missing tarball JS entry ${jsRel} for ${subpath}`)
      assert(entries.includes(dtsRel), `missing tarball DTS entry ${dtsRel} for ${subpath}`)
    }

    const consumerDir = path.join(tmpRoot, "consumer")
    const pkgInstallDir = path.join(consumerDir, "node_modules", "@alook", "sdk")
    mkdirSync(pkgInstallDir, { recursive: true })
    execFileSync("tar", ["-xzf", tarball, "--strip-components=1", "-C", pkgInstallDir], { stdio: "pipe" })

    for (const entry of entries.filter((e) => e.startsWith("package/dist/"))) {
      const content = readFileSync(path.join(pkgInstallDir, entry.slice("package/".length)), "utf8")
      assert(!content.includes("@alook/shared"), `@alook/shared reference found in ${entry}`)
      if (entry.endsWith(".js") && entry !== "package/dist/read-response.js") {
        assert(!content.includes("ZodError"), `Zod leaked into eager dist chunk ${entry}`)
        assert(
          !/(?:import|from)\s*["']\.\/read-response\.js["']/.test(content),
          `Eager chunk ${entry} statically imports lazy ./read-response.js`,
        )
      }
    }

    writeFileSync(
      path.join(consumerDir, "package.json"),
      JSON.stringify({ name: "external-consumer-smoke", private: true, type: "module" }, null, 2),
    )

    const allSpecs = subpaths.map((sub) => (sub === "." ? "@alook/sdk" : `@alook/sdk/${sub.slice(2)}`))
    const internalSpecs = internalSubpaths.map((sub) => `@alook/sdk/${sub.slice(2)}`)
    const runtimeScript = path.join(consumerDir, "smoke.mjs")
    writeFileSync(
      runtimeScript,
      `
import assert from "node:assert/strict"
import { createAlookClient, AlookApiError } from "@alook/sdk"
import { decodeCommunityReadResponse } from "@alook/sdk/read-response"

for (const spec of ${JSON.stringify(allSpecs)}) {
  const mod = await import(spec)
  assert.ok(Object.keys(mod).length > 0, "empty module for " + spec)
}

assert.equal(new AlookApiError("boom", 500).isNetworkError, false)
let contractHeader = null
const client = createAlookClient({
  baseUrl: "https://alook.example",
  token: "aac_test_token",
  fetch: async (_input, init) => {
    const h = new Headers(init?.headers)
    assert.equal(h.get("Authorization"), "Bearer aac_test_token")
    contractHeader = [...h.entries()].find(([k]) => k.toLowerCase().includes("contract"))
    assert.ok(contractHeader, "missing contract header")
    const body = {
      contractVersion: Number(contractHeader[1]),
      channelId: "ch1",
      changed: true,
      targetSeq: 4,
      revision: 2,
    }
    return new Response(
      JSON.stringify(body),
      { status: 200, headers: { "Content-Type": "application/json", [contractHeader[0]]: contractHeader[1] } },
    )
  },
})
const res = await client.channels.advanceRead("ch1", "msg_4")
assert.deepEqual(res, { changed: true, targetSeq: 4, revision: 2 })

const decoded = decodeCommunityReadResponse(
  "/api/community/channels/ch1/read",
  "PUT",
  new Response(null, { headers: { [contractHeader[0]]: contractHeader[1] } }),
  { contractVersion: Number(contractHeader[1]), channelId: "ch1", changed: true, targetSeq: 7, revision: 3 },
)
assert.deepEqual(decoded, { changed: true, targetSeq: 7, revision: 3 })

for (const spec of ${JSON.stringify(internalSpecs)}) {
  let blocked = false
  try { await import(spec) } catch (err) { blocked = err?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED" }
  assert.equal(blocked, true, spec + " must not be importable from packed package")
}
`,
    )
    execFileSync(process.execPath, [runtimeScript], { cwd: consumerDir, stdio: "pipe" })

    const dynamicTypeImports = allSpecs.map((spec, i) => `import * as _m${i} from ${JSON.stringify(spec)}`).join("\n")
    const dynamicTypeRefs = allSpecs.map((_, i) => `_m${i}`).join(", ")
    const tsConsumer = path.join(consumerDir, "consumer.ts")
    writeFileSync(
      tsConsumer,
      `
${dynamicTypeImports}
import { createAlookClient, type AlookClient, type AlookStream, type AlookStreamEvent } from "@alook/sdk"
import { AlookCommunityError, type CommunityApiErrorPayload } from "@alook/sdk/errors"

const client: AlookClient = createAlookClient({ baseUrl: "https://alook.ai", token: "aac_x" })
const stream: AlookStream = client.createStream({
  onError: (_err, ctx) => { const _p: string = ctx.phase; void _p },
})
const off = stream.on("community:message.create", (event) => {
  const _id: string = event.message.id
  void _id
})
off()
const _payload: CommunityApiErrorPayload = { code: "not_found", message: "missing", retryable: false }
const _err = new AlookCommunityError(_payload, 404, "missing")
const _code: string = _err.code
const _retry: boolean = _err.retryable
const _evt: AlookStreamEvent | null = null
void [${dynamicTypeRefs}, _code, _retry, _evt]
`,
    )

    for (const [label, opts] of [
      ["bundler", { module: "ESNext", moduleResolution: "bundler" }],
      ["nodenext", { module: "NodeNext", moduleResolution: "NodeNext" }],
    ]) {
      const tsconfigPath = path.join(consumerDir, `tsconfig.${label}.json`)
      writeFileSync(
        tsconfigPath,
        JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            strict: true,
            noEmit: true,
            skipLibCheck: false,
            lib: ["ES2022", "DOM"],
            ...opts,
          },
          include: ["consumer.ts"],
        }),
      )
      try {
        execFileSync(process.execPath, [tscEntry, "-p", tsconfigPath], { cwd: consumerDir, stdio: "pipe" })
      } catch (err) {
        const out = [err.stdout?.toString(), err.stderr?.toString()].filter(Boolean).join("\n")
        throw new Error(`tsc (${label}) failed on packed @alook/sdk:\n${out}`, { cause: err })
      }
    }

    return { tarball, fileCount: entries.length, subpathCount: subpaths.length }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = verifyPackedSdk({ tarballPath: parseTarballArg(process.argv.slice(2)) })
  console.log(`Verified @alook/sdk packed tarball (${result.fileCount} files, ${result.subpathCount} public subpaths)`)
}

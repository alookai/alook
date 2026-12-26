import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const sdkDir = path.resolve(import.meta.dirname, "..")
const require = createRequire(import.meta.url)
const tscEntry = require.resolve("typescript/bin/tsc")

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
      execFileSync("pnpm", ["pack", "--pack-destination", packDir], { cwd: sdkDir, stdio: "pipe" })
      const tgz = readdirSync(packDir).find((name) => name.endsWith(".tgz"))
      assert(tgz, "pnpm pack did not emit a .tgz tarball")
      tarball = path.join(packDir, tgz)
    }
    assert(existsSync(tarball), `tarball not found: ${tarball}`)

    const listRaw = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
    const entries = listRaw.split(/\r?\n/).filter(Boolean)
    assert(entries.includes("package/package.json"), "missing package/package.json")
    assert(entries.includes("package/README.md"), "missing package/README.md")
    assert(entries.includes("package/LICENSE"), "missing package/LICENSE")

    for (const entry of entries) {
      assert(!entry.startsWith("package/src/"), `source file leaked into tarball: ${entry}`)
      assert(!entry.includes(".test."), `test file leaked into tarball: ${entry}`)
      assert(!entry.includes("internal-web-ws"), `internal adapter leaked into tarball: ${entry}`)
    }

    const pkgText = execFileSync("tar", ["-xOf", tarball, "package/package.json"], { encoding: "utf8" })
    assert(!pkgText.includes("workspace:"), "packed package.json contains workspace: protocol")
    assert(!pkgText.includes("./src/"), "packed package.json still references ./src/")
    assert(!pkgText.includes("internal/web-ws"), "packed package.json leaks ./internal/web-ws")

    const pkg = JSON.parse(pkgText)
    assert(pkg.private !== true, "packed package.json must not be private")
    assert(pkg.sideEffects === false, "packed package.json must set sideEffects: false")
    assert(pkg.license === "Apache-2.0", `unexpected license: ${pkg.license}`)
    const runtimeDepCount = Object.keys(pkg.dependencies ?? {}).length
    assert(runtimeDepCount === 0, "packed package.json must have 0 runtime deps")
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

    const distEntries = entries.filter((entry) => entry.startsWith("package/dist/"))
    for (const entry of distEntries) {
      const content = readFileSync(path.join(pkgInstallDir, entry.slice("package/".length)), "utf8")
      assert(!content.includes("@alook/shared"), `@alook/shared reference found in ${entry}`)
      if (entry.endsWith(".js") && entry !== "package/dist/read-response.js") {
        assert(!content.includes("ZodError"), `Zod leaked into eager dist chunk ${entry}`)
      }
    }

    writeFileSync(
      path.join(consumerDir, "package.json"),
      JSON.stringify({ name: "external-consumer-smoke", private: true, type: "module" }, null, 2),
    )

    const runtimeScript = path.join(consumerDir, "smoke.mjs")
    writeFileSync(
      runtimeScript,
      `
import assert from "node:assert/strict"
import { createAlookClient, createAlookStream, AlookApiError } from "@alook/sdk"
import { createAlookClient as createFromSubpath } from "@alook/sdk/client"
import { AlookUnauthorizedError } from "@alook/sdk/errors"
import { communityReadTarget } from "@alook/sdk/read-target"
import { decodeCommunityReadResponse } from "@alook/sdk/read-response"
import { createAlookStream as createStreamSubpath } from "@alook/sdk/stream"
import { createAlookTransport, tokenAuth } from "@alook/sdk/transport"

assert.equal(typeof createAlookClient, "function")
assert.equal(typeof createFromSubpath, "function")
assert.equal(typeof createAlookStream, "function")
assert.equal(typeof createStreamSubpath, "function")
assert.equal(typeof createAlookTransport, "function")
assert.equal(typeof tokenAuth, "function")
assert.equal(new AlookApiError("boom", 500).isNetworkError, false)
assert.equal(new AlookUnauthorizedError().status, 401)
assert.deepEqual(communityReadTarget("/api/community/channels/ch1/messages", "GET"), {
  resource: "messages",
  channelId: "ch1",
})

let captured = null
const client = createAlookClient({
  baseUrl: "https://alook.example",
  token: "aac_test_token",
  fetch: async (input, init) => {
    const reqHeaders = new Headers(init?.headers)
    captured = { url: String(input), headers: reqHeaders }
    const contractHeader = [...reqHeaders.entries()].find(([k]) => k.toLowerCase().includes("contract"))
    assert.ok(contractHeader, "SDK must send community contract header")
    const contractVersion = Number(contractHeader[1])
    return new Response(
      JSON.stringify({ contractVersion, channelId: "ch1", changed: true, targetSeq: 4, revision: 2 }),
      {
        status: 200,
        headers: { "Content-Type": "application/json", [contractHeader[0]]: contractHeader[1] },
      },
    )
  },
})
const readResult = await client.channels.advanceRead("ch1", 4)
assert.equal(captured.url, "https://alook.example/api/community/channels/ch1/read")
assert.equal(captured.headers.get("Authorization"), "Bearer aac_test_token")
assert.deepEqual(readResult, { changed: true, targetSeq: 4, revision: 2 })

const contractEntry = [...captured.headers.entries()].find(([k]) => k.toLowerCase().includes("contract"))
const contractVersion = Number(contractEntry[1])
const decoded = decodeCommunityReadResponse(
  "/api/community/channels/ch1/read",
  "PUT",
  new Response(null, { headers: { [contractEntry[0]]: contractEntry[1] } }),
  { contractVersion, channelId: "ch1", changed: true, targetSeq: 7, revision: 3 },
)
assert.deepEqual(decoded, { changed: true, targetSeq: 7, revision: 3 })

let blocked = false
try {
  await import("@alook/sdk/internal/web-ws")
} catch (error) {
  blocked = error?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED"
}
assert.equal(blocked, true, "internal/web-ws must not be importable from packed package")
`,
    )
    execFileSync(process.execPath, [runtimeScript], { cwd: consumerDir, stdio: "pipe" })

    const tsConsumer = path.join(consumerDir, "consumer.ts")
    writeFileSync(
      tsConsumer,
      `
import { createAlookClient, type AlookClient, type AlookStream, type AlookStreamEvent } from "@alook/sdk"
import { createAlookClient as createClient } from "@alook/sdk/client"
import { AlookApiError, type CommunityApiErrorPayload } from "@alook/sdk/errors"
import { communityReadTarget } from "@alook/sdk/read-target"
import { decodeCommunityReadResponse } from "@alook/sdk/read-response"
import { createAlookStream } from "@alook/sdk/stream"
import { createAlookTransport, tokenAuth } from "@alook/sdk/transport"

const client: AlookClient = createAlookClient({ baseUrl: "https://alook.ai", token: "aac_x" })
const stream: AlookStream = client.createStream()
const off = stream.on("community:message.create", (event) => {
  const _id: string = event.message.id
  void _id
})
off()
const _altClient = createClient({ transport: createAlookTransport({ auth: tokenAuth("aac_x") }) })
const _altStream = createAlookStream({ baseUrl: "https://alook.ai", token: "aac_x" })
const _err = new AlookApiError("fail", 400)
const _target = communityReadTarget("/api/community/channels/c1/messages", "GET")
const _decode: typeof decodeCommunityReadResponse = decodeCommunityReadResponse
const _payload: CommunityApiErrorPayload | null = null
const _evt: AlookStreamEvent | null = null
void [_altClient, _altStream, _err, _target, _decode, _payload, _evt]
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

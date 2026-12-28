import { EventEmitter } from "node:events"
import type { ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  E2E_PREBUILT_ENTRYPOINTS,
  HEALTH_SUPERVISOR_PROBE_TIMEOUT_MS,
  hasExactHealth,
  readinessExitMessage,
  resolveE2EWranglerRuntime,
  serviceBuildCommands,
  serviceDefinitions,
  waitForHealth,
  waitForServicesReady,
  wranglerLogEnvironment,
} from "./e2e-ui/_setup/services"
import { AUTH_DIR, MACHINE_WS_URL, parsePortOffset, requiredE2EZones, resolveMachineWsUrl, resolveWsUrl, WEB_URL, WS_URL } from "./e2e-ui/_setup/paths"
import { restorePreseededAuth } from "./e2e-ui/_setup/auth"
import { USER_KEYS } from "./e2e-ui/_setup/users"

const temporaryRoots: string[] = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("UI E2E service definitions", () => {
  it("uses the native Worker graph and Web upgrade URLs by default locally", () => {
    expect(serviceDefinitions().map(({ name }) => name)).toEqual(["web-zones"])
    expect(WS_URL).toBe(WEB_URL)
    expect(MACHINE_WS_URL).toBe(`${WEB_URL}/api/ws/community-machine`)
    expect(serviceBuildCommands(undefined, false).map(({ name }) => name)).toEqual(["web worker", "Blog worker"])
  })

  it("launches the exact Web workspace Wrangler instead of a PATH-selected CLI", () => {
    const runtime = resolveE2EWranglerRuntime()
    const requireFromTest = createRequire(import.meta.url)
    const normalManifest = requireFromTest("wrangler/package.json") as { version: string }

    expect(runtime.version).toBe(normalManifest.version)
    expect(runtime.entry).toContain(`wrangler@${runtime.version}`)
    expect(runtime.entry).not.toContain("wrangler-e2e")
    expect(runtime.entry).toMatch(/bin[/\\]wrangler\.js$/)
  })

  it("runs both Worker zones while keeping main and ws-do in one pinned runtime", () => {
    const definitions = serviceDefinitions(true)
    const runtime = resolveE2EWranglerRuntime()

    expect(definitions).toEqual([{
      name: "web-zones",
      command: "pnpm",
      args: [
        "--filter",
        "@alook/web",
        "dev:zones:worker",
        "--with-ws-do",
        "--with-api",
        "--wrangler-entry",
        runtime.entry,
      ],
      healthUrl: "http://localhost:3000/api/health",
      expectedStatus: 200,
      expectedBody: { status: "ok" },
    }])
  })

  it("keeps the explicit split definition as a compatibility input with real worker URLs", () => {
    expect(serviceDefinitions(false).map(({ name, command }) => ({ name, command }))).toEqual([
      { name: "web", command: "pnpm" },
      { name: "ws-do", command: "pnpm" },
      { name: "queue-worker", command: "pnpm" },
      { name: "api", command: "pnpm" },
    ])
    expect(serviceDefinitions(false).find(({ name }) => name === "api")).toEqual({
      name: "api", command: "pnpm", args: ["--filter", "@alook/api", "dev"],
      healthUrl: "http://localhost:8791/api/health", expectedStatus: 200, expectedBody: { status: "ok" },
    })
    expect(serviceDefinitions(false).find(({ name }) => name === "queue-worker")).toEqual({
      name: "queue-worker", command: "pnpm", args: ["--filter", "@alook/queue-worker", "dev"],
      healthUrl: "http://localhost:8790/health", expectedStatus: 200, expectedBody: { status: "ok" },
    })
    expect(serviceDefinitions(false).find(({ name }) => name === "ws-do")?.healthUrl)
      .toBe("http://localhost:8789/health")
  })

  it("starts and verifies only Web for a Web-only journey", () => {
    const root = mkdtempSync(resolve(tmpdir(), "alook-web-only-services-"))
    temporaryRoots.push(root)
    const web = resolve(root, E2E_PREBUILT_ENTRYPOINTS[0])
    mkdirSync(dirname(web), { recursive: true })
    writeFileSync(web, "export default {}\n")
    expect(requiredE2EZones('["web"]')).toEqual(["web"])
    expect(requiredE2EZones('["web","api"]')).toEqual(["web", "api"])
    expect(requiredE2EZones('["web","blog","api"]')).toEqual(["web", "blog", "api"])
    expect(() => requiredE2EZones('["blog"]')).toThrow("Invalid E2E service zones")
    expect(() => requiredE2EZones('["api"]')).toThrow("Invalid E2E service zones")
    expect(serviceBuildCommands(true, true, root, ["web"])).toEqual([])
    expect(serviceBuildCommands(true, true, root, ["web", "api"])).toEqual([])
    expect(serviceBuildCommands(true, false, root, ["web"]).map(build => build.name)).toEqual(["web worker"])
    expect(serviceBuildCommands(true, false, root, ["web", "api"]).map(build => build.name)).toEqual(["web worker"])
    expect(serviceDefinitions(true, ["web"])[0].args).toContain("--web-only")
    expect(serviceDefinitions(true, ["web"])[0].args).toContain("--with-api")
    expect(serviceDefinitions(true, ["web", "api"])[0].args).toContain("--web-only")
    expect(serviceDefinitions(true, ["web", "api"])[0].args).toContain("--with-api")
    expect(serviceDefinitions(true, ["web", "blog"])[0].args).not.toContain("--web-only")
    expect(serviceDefinitions(true, ["web", "blog"])[0].args).toContain("--with-api")
    expect(serviceDefinitions(true, ["web", "blog", "api"])[0].args).toContain("--with-api")
  })

  it("keeps --with-api enabled in public-static-qa manifest mode and in package.json dev:zones:worker", () => {
    const webPackageJson = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../package.json"), "utf8")) as {
      scripts: Record<string, string>
    }
    expect(webPackageJson.scripts["dev:zones:worker"]).toContain("--with-api")

    const root = mkdtempSync(resolve(tmpdir(), "alook-public-static-def-"))
    temporaryRoots.push(root)
    const sha = (text: string) => createHash("sha256").update(text).digest("hex")
    const makeRelease = (name: string) => {
      const releaseRoot = resolve(root, name)
      const buildId = `build_${name}`
      const swBody = `self.sw="${name}"`
      const files: Array<{ path: string; body: string; url?: string; zone?: "main" | "blog" }> = [
        { path: "src/web/wrangler.toml", body: 'name = "alook-web"\n' },
        { path: "src/web/blog/wrangler.toml", body: 'name = "alook-blog"\n' },
        { path: "src/web/custom-worker.ts", body: "export default {}\n" },
        { path: "src/web/blog/custom-worker.ts", body: "export default {}\n" },
        { path: "src/web/blog/out/blog.html", body: "<!doctype html>\n" },
        { path: "src/web/out/index.html", body: "<!doctype html>\n" },
        { path: "src/web/out/sw.js", body: swBody },
        ...(["_buildManifest.js", "_clientMiddlewareManifest.js", "_ssgManifest.js"] as const).flatMap((helper) => [
          {
            path: `src/web/out/_next/static/${buildId}/${helper}`,
            body: `// main ${helper}`,
            url: `/_next/static/${buildId}/${helper}`,
            zone: "main" as const,
          },
          {
            path: `src/web/blog/out/blog-static/_next/static/${buildId}/${helper}`,
            body: `// blog ${helper}`,
            url: `/blog-static/_next/static/${buildId}/${helper}`,
            zone: "blog" as const,
          },
        ]),
      ]
      return {
        root: releaseRoot,
        head: "a".repeat(40),
        tree: "b".repeat(40),
        swSha256: sha(swBody),
        mainBuildId: buildId,
        blogBuildId: buildId,
        inputs: files.map((file) => ({
          path: file.path,
          sha256: sha(file.body),
          bytes: Buffer.byteLength(file.body),
        })),
        assets: files
          .filter((file): file is typeof file & { url: string; zone: "main" | "blog" } => Boolean(file.url && file.zone))
          .map((file) => ({
            url: file.url,
            zone: file.zone,
            path: file.path,
            sha256: sha(file.body),
            bytes: Buffer.byteLength(file.body),
          })),
      }
    }
    const manifestPath = resolve(root, "manifest.json")
    writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        runId: "public_static_qa_test",
        controlDirectory: resolve(AUTH_DIR, "public-static-control-test"),
        defaultRelease: "Nplus1",
        releases: { N: makeRelease("N"), Nplus1: makeRelease("Nplus1") },
      }),
    )

    const prevManifest = process.env.ALOOK_E2E_RELEASE_MANIFEST
    const prevQa = process.env.ALOOK_PUBLIC_STATIC_QA
    const prevPrebuilt = process.env.ALOOK_E2E_PREBUILT
    process.env.ALOOK_E2E_RELEASE_MANIFEST = manifestPath
    process.env.ALOOK_PUBLIC_STATIC_QA = "1"
    process.env.ALOOK_E2E_PREBUILT = "1"
    try {
      const defs = serviceDefinitions(true, ["web", "blog"])
      expect(defs[0].args).toContain("--public-static-manifest")
      expect(defs[0].args).toContain("--with-api")
    } finally {
      if (prevManifest === undefined) delete process.env.ALOOK_E2E_RELEASE_MANIFEST
      else process.env.ALOOK_E2E_RELEASE_MANIFEST = prevManifest
      if (prevQa === undefined) delete process.env.ALOOK_PUBLIC_STATIC_QA
      else process.env.ALOOK_PUBLIC_STATIC_QA = prevQa
      if (prevPrebuilt === undefined) delete process.env.ALOOK_E2E_PREBUILT
      else process.env.ALOOK_E2E_PREBUILT = prevPrebuilt
    }
  })

  it("skips both builds only when both prebuilt worker entrypoints exist", () => {
    const root = mkdtempSync(resolve(tmpdir(), "alook-prebuilt-services-"))
    temporaryRoots.push(root)
    for (const entrypoint of E2E_PREBUILT_ENTRYPOINTS) {
      mkdirSync(dirname(resolve(root, entrypoint)), { recursive: true })
      writeFileSync(resolve(root, entrypoint), "export default {}\n")
    }

    expect(serviceBuildCommands(true, true, root)).toEqual([])
    rmSync(resolve(root, E2E_PREBUILT_ENTRYPOINTS[1]))
    expect(() => serviceBuildCommands(true, true, root))
      .toThrow("prebuilt static export entrypoint is missing")
    expect(serviceBuildCommands(true, false, root)).toHaveLength(2)
    expect(serviceBuildCommands(false, true, root)).toEqual([])
  })

  it("uses the web URL for ws-do in the CI single-runtime topology", () => {
    expect(resolveWsUrl({
      webUrl: "http://localhost:3000",
      singleRuntime: true,
    })).toBe("http://localhost:3000")
  })

  it("keeps the local ws-do port for the split-runtime topology", () => {
    expect(resolveWsUrl({
      webUrl: "http://localhost:3000",
      singleRuntime: false,
    })).toBe("http://localhost:8789")
  })

  it("honors an explicit WS URL at the native graph's Web ingress", () => {
    expect(resolveWsUrl({
      webUrl: "http://localhost:9000",
      explicitWsUrl: "http://localhost:9000",
      singleRuntime: true,
    })).toBe("http://localhost:9000")
  })

  it("rejects a stale split WS override instead of leaving the native graph", () => {
    expect(() => resolveWsUrl({
      webUrl: "http://localhost:3000",
      explicitWsUrl: "http://localhost:8789",
      singleRuntime: true,
    })).toThrow("UI E2E WS URL must match the Web ingress")
  })

  it("routes machine upgrades through the web worker in the single runtime", () => {
    expect(resolveMachineWsUrl({
      wsUrl: "http://localhost:3000/",
      singleRuntime: true,
    })).toBe("http://localhost:3000/api/ws/community-machine")
  })

  it("connects machines directly to ws-do in the split runtime", () => {
    expect(resolveMachineWsUrl({
      wsUrl: "http://localhost:8789/",
      singleRuntime: false,
    })).toBe("http://localhost:8789")
  })

  it.each([
    [200, { status: "ok" }, true],
    [201, { status: "ok" }, false],
    [200, { status: "ok", extra: true }, false],
    [200, { status: "degraded" }, false],
  ] as const)("requires the exact health contract", async (status, body, expected) => {
    const result = await hasExactHealth(
      "http://service.test/health",
      async () => new Response(JSON.stringify(body), { status }),
    )

    expect(result.ok).toBe(expected)
    expect(result.status).toBe(status)
  })

  it("places sanitized debug logs inside the uploaded service-log tree", () => {
    expect(wranglerLogEnvironment("/logs/web-wrangler-internal")).toEqual({
      WRANGLER_LOG: "debug",
      WRANGLER_LOG_PATH: "/logs/web-wrangler-internal",
      WRANGLER_LOG_SANITIZE: "true",
    })
  })

  it("bounds a health probe even when fetch never resolves", async () => {
    const result = await hasExactHealth(
      "http://service.test/health",
      async () => new Promise<Response>(() => {}),
      { timeoutMs: 5 },
    )

    expect(result).toEqual({
      ok: false,
      status: null,
      detail: "health probe timed out after 5ms",
    })
  })

  it("gives the steady-state health supervisor headroom above 3s CI CPU bursts without masking hangs", () => {
    expect(HEALTH_SUPERVISOR_PROBE_TIMEOUT_MS).toBeGreaterThanOrEqual(5_000)
    expect(HEALTH_SUPERVISOR_PROBE_TIMEOUT_MS).toBeLessThanOrEqual(10_000)
  })

  it("turns a child close before readiness into an immediate failure", () => {
    expect(readinessExitMessage("web-ws-do", null, null)).toBeNull()
    expect(readinessExitMessage("web-ws-do", 1, null))
      .toBe("web-ws-do exited before readiness (code 1, signal null)")
    expect(readinessExitMessage("web-ws-do", null, "SIGTERM"))
      .toBe("web-ws-do exited before readiness (code null, signal SIGTERM)")
  })

  it("races a child close that occurs during an in-flight readiness probe", async () => {
    const procState = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
    })
    const proc = procState as unknown as ChildProcess
    const service = {
      name: "web-ws-do",
      proc,
      healthUrl: "http://service.test/health",
    }
    let probeSignal: AbortSignal | undefined
    const readiness = waitForHealth(
      service,
      1_000,
      async (_url, init) => {
        probeSignal = init?.signal ?? undefined
        return new Promise<Response>(() => {})
      },
      500,
    )

    await Promise.resolve()
    procState.exitCode = 1
    procState.emit("close", 1, null)

    await expect(readiness).rejects.toThrow("web-ws-do exited before readiness (code 1, signal null)")
    expect(probeSignal?.aborted).toBe(true)
  })

  it("does not pass the service array index as a readiness timeout", async () => {
    const observedTimeouts: Array<number | undefined> = []
    const services = [
      { name: "web", proc: {} as never, healthUrl: "http://localhost:3000/api/health" },
      { name: "ws-do", proc: {} as never, healthUrl: "http://localhost:8789/health" },
      { name: "queue-worker", proc: {} as never, healthUrl: "http://localhost:8790/health" },
    ]

    await waitForServicesReady(services, async (_service, timeoutMs) => {
      observedTimeouts.push(timeoutMs)
    })

    expect(observedTimeouts).toEqual([undefined, undefined, undefined])
  })

  it("propagates positive port offsets to dev:zones:worker and validates pre-seeded storageState auth", () => {
    expect(parsePortOffset(undefined)).toBe(0)
    expect(parsePortOffset("100")).toBe(100)
    expect(() => parsePortOffset("-1")).toThrow("Invalid E2E port offset")
    const offsetDefs = serviceDefinitions(true, ["web", "api"], 100)
    expect(offsetDefs[0]!.args).toContain("--port-offset")
    expect(offsetDefs[0]!.args).toContain("100")

    const cookies = [{
      name: "better-auth.session_token",
      value: "tok123",
      domain: "localhost",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: false,
      sameSite: "Lax",
    }]

    const root = mkdtempSync(resolve(tmpdir(), "alook-preseeded-auth-"))
    temporaryRoots.push(root)
    const preseededDir = resolve(root, "preseeded")
    const authDir = resolve(root, "auth")
    mkdirSync(preseededDir, { recursive: true })
    const users = Object.fromEntries(
      USER_KEYS.map((key) => {
        const statePath = resolve(preseededDir, `${key}.json`)
        writeFileSync(statePath, JSON.stringify({ cookies, origins: [] }))
        return [key, { key, email: `e2e-${key}-preseeded@alook.test`, name: `e2e-${key}`, userId: `u_${key}`, storageState: statePath }]
      }),
    )
    writeFileSync(resolve(preseededDir, "manifest.json"), JSON.stringify({ stamp: "preseeded", users }))

    const restored = restorePreseededAuth(preseededDir, authDir)
    expect(restored?.stamp).toBe("preseeded")
    for (const key of USER_KEYS) {
      expect(restored?.users[key].storageState).toBe(resolve(authDir, `${key}.json`))
    }
  })
})

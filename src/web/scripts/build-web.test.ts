import { afterEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_HEAP_MB } from "../../../scripts/ci/runners/run-web-typecheck.mjs"

const { spawnSyncMock, ensureParaglideMock, readConfiguredLocalesMock } = vi.hoisted(() => ({
  spawnSyncMock: vi.fn(() => ({ status: 1, error: undefined })),
  ensureParaglideMock: vi.fn(),
  readConfiguredLocalesMock: vi.fn(() => ({ baseLocale: "en", locales: ["en"] })),
}))

vi.mock("node:child_process", () => ({
  spawnSync: spawnSyncMock,
}))

vi.mock("./ensure-paraglide.mjs", () => ({
  ensureParaglide: ensureParaglideMock,
  readConfiguredLocales: readConfiguredLocalesMock,
}))

async function runBuildScript(nodeOptions?: string): Promise<Record<string, string | undefined>> {
  const prevNodeOptions = process.env.NODE_OPTIONS
  const prevExitCode = process.exitCode
  if (nodeOptions === undefined) delete process.env.NODE_OPTIONS
  else process.env.NODE_OPTIONS = nodeOptions
  spawnSyncMock.mockClear()
  ensureParaglideMock.mockClear()
  readConfiguredLocalesMock.mockClear()
  vi.resetModules()
  try {
    await import("./build-web")
    expect(ensureParaglideMock).toHaveBeenCalledTimes(1)
    expect(readConfiguredLocalesMock).toHaveBeenCalledTimes(1)
    expect(spawnSyncMock).toHaveBeenCalledTimes(1)
    const call = spawnSyncMock.mock.calls[0] as unknown as [
      string,
      string[],
      { env: Record<string, string | undefined> },
    ]
    expect(call[1][1]).toBe("build")
    return call[2].env
  } finally {
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = prevNodeOptions
    process.exitCode = prevExitCode
  }
}

describe("build-web", () => {
  afterEach(() => {
    vi.resetModules()
  })

  it("injects the default 6144 MiB heap limit and build ID when NODE_OPTIONS is unset", async () => {
    const env = await runBuildScript(undefined)
    expect(env.NODE_OPTIONS).toBe(`--max-old-space-size=${DEFAULT_HEAP_MB}`)
    expect(env.ALOOK_WEB_BUILD_ID).toMatch(/^[0-9a-f-]{36}$/i)
  })

  it("appends the default heap limit when other NODE_OPTIONS flags are set", async () => {
    const env = await runBuildScript("--enable-source-maps")
    expect(env.NODE_OPTIONS).toBe(`--enable-source-maps --max-old-space-size=${DEFAULT_HEAP_MB}`)
  })

  it("preserves explicit caller --max-old-space-size flags", async () => {
    const eqEnv = await runBuildScript("--max-old-space-size=8192")
    expect(eqEnv.NODE_OPTIONS).toBe("--max-old-space-size=8192")
    const spaceEnv = await runBuildScript("--max-old-space-size 8192")
    expect(spaceEnv.NODE_OPTIONS).toBe("--max-old-space-size 8192")
  })
})

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  DEFAULT_INDEXNOW_ENDPOINT,
  DEFAULT_INDEXNOW_KEY,
  DEFAULT_KEY_FILE,
  extractSitemapLocs,
  readAndVerifyKeyFile,
  runCli,
  submitIndexNow,
  validatePublicSitemapUrl,
  validateSitemapUrls,
} from "../../seo/submit-indexnow.mjs"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const WORKFLOW_PATH = resolve(REPO_ROOT, ".github/workflows/indexnow-sitemap-sync.yml")

const tempDirs: string[] = []

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "alook-indexnow-test-"))
  tempDirs.push(dir)
  return dir
}

function buildSitemapXml(urls: readonly string[]): string {
  const body = urls.map((url) => `  <url><loc>${url}</loc></url>`).join("\n")
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("submit-indexnow", () => {
  it("extracts, unescapes, and deduplicates URLs from a valid urlset sitemap", () => {
    const xml = buildSitemapXml([
      "https://alook.ai/",
      "  https://alook.ai/pricing  ",
      "https://alook.ai/changelog",
      "https://alook.ai/compare/alook-vs-openclaw",
      "https://alook.ai/pricing",
      "<![CDATA[https://alook.ai/tools/ai-agent-cost-calculator]]>",
    ])

    const locs = extractSitemapLocs(xml)
    expect(locs).toHaveLength(6)

    expect(extractSitemapLocs(buildSitemapXml(["https://alook.ai/blog/a&amp;lt;b"]))).toEqual([
      "https://alook.ai/blog/a&lt;b",
    ])

    const validation = validateSitemapUrls(locs)
    expect(validation.rejected).toEqual([])
    expect(validation.duplicatesRemoved).toBe(1)
    expect(validation.allowed).toEqual([
      "https://alook.ai/",
      "https://alook.ai/pricing",
      "https://alook.ai/changelog",
      "https://alook.ai/compare/alook-vs-openclaw",
      "https://alook.ai/tools/ai-agent-cost-calculator",
    ])
  })

  it("rejects empty, malformed, or sitemapindex XML", () => {
    expect(() => extractSitemapLocs("")).toThrow(/empty/i)
    expect(() => extractSitemapLocs("<html/>")).toThrow(/missing <urlset>/i)
    expect(() =>
      extractSitemapLocs(
        '<sitemapindex><sitemap><loc>https://alook.ai/sitemap-1.xml</loc></sitemap></sitemapindex>',
      ),
    ).toThrow(/sitemap index/i)
    expect(() => extractSitemapLocs("<urlset></urlset>")).toThrow(/zero <loc>/i)
  })

  it("blocks every disallowed private, auth, API, external, query, hash, and encoded path fail-closed", () => {
    const blockedCases = [
      "https://alook.ai/c",
      "https://alook.ai/c/",
      "https://alook.ai/c/me",
      "https://alook.ai/d/abc123",
      "https://alook.ai/_locales/zh-CN/pricing",
      "https://alook.ai/zh-cn/c",
      "https://alook.ai/zh-cn/c/me",
      "https://alook.ai/ja/sign-in",
      "https://alook.ai/ko/d/secret",
      "https://alook.ai/zh-tw/_locales/zh-TW/c",
      "https://alook.ai/en/c/me",
      "https://alook.ai/zh-cn/analytics-events.html",
      "https://alook.ai/c/invite/abc",
      "https://alook.ai/C/me",
      "https://alook.ai/%63/me",
      "https://alook.ai/sign-in",
      "https://alook.ai/sign-in/callback",
      "https://alook.ai/w/123",
      "https://alook.ai/api/x",
      "https://alook.ai/analytics-events",
      "https://alook.ai/analytics-events.html",
      "https://alook.ai/p/1",
      "https://alook.ai/invite/abc",
      "https://alook.ai/studio/new",
      "https://alook.ai/workspaces",
      "https://alook.ai/workspaces/team-1",
      "https://evil.example/blog/post",
      "https://www.alook.ai/",
      "http://alook.ai/pricing",
      "https://alook.ai/pricing?utm_source=test",
      "https://alook.ai/pricing#faq",
      "https://alook.ai/blog/../c/me",
    ]

    for (const url of blockedCases) {
      const verdict = validatePublicSitemapUrl(url)
      expect(verdict.ok, `expected ${url} to be rejected`).toBe(false)
    }

    const allowedCases = [
      "https://alook.ai/",
      "https://alook.ai/zh-cn",
      "https://alook.ai/zh-tw/solutions",
      "https://alook.ai/ja/multiplayer-ai",
      "https://alook.ai/ko/pricing",
      "https://alook.ai/changelog",
      "https://alook.ai/compare/alook-vs-openclaw",
      "https://alook.ai/contact",
      "https://alook.ai/pricing",
      "https://alook.ai/privacy",
      "https://alook.ai/tools/ai-agent-cost-calculator",
      "https://alook.ai/blog/remote-control-claude-code-and-codex-from-phone",
    ]

    for (const url of allowedCases) {
      const verdict = validatePublicSitemapUrl(url)
      expect(verdict.ok, `expected ${url} to be allowed`).toBe(true)
    }
  })

  it("aborts fail-closed with zero POST requests if any single URL in the sitemap is disallowed", async () => {
    const dir = makeTempDir()
    const sitemapFile = join(dir, "sitemap.xml")
    writeFileSync(
      sitemapFile,
      buildSitemapXml([
        "https://alook.ai/",
        "https://alook.ai/pricing",
        "https://alook.ai/c/me",
      "https://alook.ai/d/abc123",
      "https://alook.ai/_locales/zh-CN/pricing",
      "https://alook.ai/zh-cn/c",
      "https://alook.ai/zh-cn/c/me",
      "https://alook.ai/ja/sign-in",
      "https://alook.ai/ko/d/secret",
      "https://alook.ai/zh-tw/_locales/zh-TW/c",
      "https://alook.ai/en/c/me",
      "https://alook.ai/zh-cn/analytics-events.html",
      ]),
      "utf8",
    )

    const fetchMock = vi.fn()
    await expect(
      submitIndexNow({
        sitemapFile,
        keyFile: DEFAULT_KEY_FILE,
        dryRun: false,
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow(/Fail-closed abort.*https:\/\/alook\.ai\/c\/me/s)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("performs zero network requests in --dry-run mode with a local sitemap file", async () => {
    const dir = makeTempDir()
    const sitemapFile = join(dir, "sitemap.xml")
    writeFileSync(
      sitemapFile,
      buildSitemapXml([
        "https://alook.ai/",
        "https://alook.ai/changelog",
        "https://alook.ai/tools/ai-agent-cost-calculator",
      ]),
      "utf8",
    )

    const fetchMock = vi.fn()
    let stdoutText = ""
    let stderrText = ""
    const exitCode = await runCli(["--sitemap-file", sitemapFile, "--dry-run"], {
      fetchImpl: fetchMock,
      stdout: { write: (chunk: string) => { stdoutText += chunk } },
      stderr: { write: (chunk: string) => { stderrText += chunk } },
    })

    expect(exitCode).toBe(0)
    expect(stderrText).toBe("")
    expect(fetchMock).not.toHaveBeenCalled()
    expect(stdoutText).toContain("Dry-run enabled: 0 requests sent to IndexNow.")
    expect(stdoutText).toContain("https://alook.ai/tools/ai-agent-cost-calculator")
  })

  it("submits chunked JSON payloads with expected host, key, keyLocation, and urlList", async () => {
    const dir = makeTempDir()
    const sitemapFile = join(dir, "sitemap.xml")
    writeFileSync(
      sitemapFile,
      buildSitemapXml([
        "https://alook.ai/",
        "https://alook.ai/changelog",
        "https://alook.ai/tools/ai-agent-cost-calculator",
      ]),
      "utf8",
    )

    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response("", { status: calls.length === 1 ? 200 : 202 })
    })

    const result = await submitIndexNow({
      sitemapFile,
      keyFile: DEFAULT_KEY_FILE,
      batchSize: 2,
      dryRun: false,
      fetchImpl: fetchMock,
    })

    expect(result.mode).toBe("submit")
    expect(result.submittedCount).toBe(3)
    expect(result.batches).toBe(2)
    expect(calls).toHaveLength(2)
    expect(calls[0].url).toBe(DEFAULT_INDEXNOW_ENDPOINT)
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      host: "alook.ai",
      key: DEFAULT_INDEXNOW_KEY,
      keyLocation: `https://alook.ai/${DEFAULT_INDEXNOW_KEY}.txt`,
      urlList: ["https://alook.ai/", "https://alook.ai/changelog"],
    })
    expect(JSON.parse(String(calls[1].init.body))).toEqual({
      host: "alook.ai",
      key: DEFAULT_INDEXNOW_KEY,
      keyLocation: `https://alook.ai/${DEFAULT_INDEXNOW_KEY}.txt`,
      urlList: ["https://alook.ai/tools/ai-agent-cost-calculator"],
    })
  })

  it("throws a clear error when IndexNow rejects a submission with a non-200/202 status", async () => {
    const dir = makeTempDir()
    const sitemapFile = join(dir, "sitemap.xml")
    writeFileSync(sitemapFile, buildSitemapXml(["https://alook.ai/"]), "utf8")

    const fetchMock = vi.fn(async () => new Response("Invalid key", { status: 422, statusText: "Unprocessable Entity" }))
    await expect(
      submitIndexNow({
        sitemapFile,
        keyFile: DEFAULT_KEY_FILE,
        dryRun: false,
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow(/HTTP 422.*Invalid key/)
  })

  it("matches src/web/public/<key>.txt strictly to the script default 32-hex key", () => {
    expect(DEFAULT_INDEXNOW_KEY).toMatch(/^[a-f0-9]{32}$/)
    const expectedPath = resolve(REPO_ROOT, "src/web/public", `${DEFAULT_INDEXNOW_KEY}.txt`)
    expect(DEFAULT_KEY_FILE).toBe(expectedPath)

    const rawBytes = readFileSync(expectedPath, "utf8")
    expect(rawBytes).toBe(DEFAULT_INDEXNOW_KEY)
    expect(readAndVerifyKeyFile(expectedPath)).toBe(DEFAULT_INDEXNOW_KEY)
  })

  it("keeps the IndexNow workflow manual/scheduled-only with least privilege and pinned actions", () => {
    const workflow = readFileSync(WORKFLOW_PATH, "utf8").replace(/\r\n/g, "\n")
    expect(workflow).toContain("workflow_dispatch:")
    expect(workflow).toContain("dry_run:")
    expect(workflow).toContain("default: false")
    expect(workflow).toContain("schedule:")
    expect(workflow).not.toMatch(/^\s*(push|pull_request|release):/m)
    expect(workflow).toMatch(/permissions:\n\s+contents: read/)
    expect(workflow).toContain("node scripts/seo/submit-indexnow.mjs")
  })
})

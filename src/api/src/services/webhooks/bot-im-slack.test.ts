import { describe, expect, it, vi } from "vitest"
import { downloadSlackMedia } from "./bot-im-slack"

describe("downloadSlackMedia URL allowlist and cross-host Authorization stripping", () => {
  it("blocks non-files.slack.com hosts, non-file paths, credentials, custom ports, and traversal", async () => {
    const fetchMock = vi.fn()
    const blockedUrls = [
      "https://api.slack.com/api/auth.test",
      "https://myteam.slack.com/files-pri/T1-F1/secret.txt",
      "https://edge.slack-files.com/files-pri/T1-F1/secret.txt",
      "https://a.slack-edge.com/files-pri/T1-F1/secret.txt",
      "https://files.slack.com/api/auth.test",
      "https://files.slack.com/files-pri/../api/auth.test",
      "https://files.slack.com/files-pri/%2e%2e/api/auth.test",
      "https://files.slack.com/files-pri/..%2fapi/auth.test",
      "https://files.slack.com/files-pri/%2e%2e%2fapi/auth.test",
      "https://files.slack.com/files-pri/..%5capi/auth.test",
      "https://files.slack.com/files-pri/%252e%252e/api/auth.test",
      "http://files.slack.com/files-pri/T1-F1/secret.txt",
      "https://files.slack.com:8443/files-pri/T1-F1/secret.txt",
      "https://user:pass@files.slack.com/files-pri/T1-F1/secret.txt",
      "https://files.slack.com./files-pri/T1-F1/secret.txt",
      "not a valid url",
    ]
    for (const url of blockedUrls) {
      const res = await downloadSlackMedia("xoxb-secret", url, 1024, fetchMock as unknown as typeof fetch)
      expect(res.ok, url).toBe(false)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("attaches Bearer on files.slack.com /files-pri/ and /files-tmb/ and strips it on CDN redirects", async () => {
    const calls: Array<{ url: string; auth: string | null }> = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, auth: headers.get("authorization") })
      if (url === "https://files.slack.com/files-pri/T1-F1/doc.txt") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://files.slack.com/files-tmb/T1-F1/doc.txt" },
        })
      }
      if (url === "https://files.slack.com/files-tmb/T1-F1/doc.txt") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://edge-1.slack-files.com/signed/doc.txt?sig=abc" },
        })
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "text/plain" },
      })
    })

    const res = await downloadSlackMedia(
      "xoxb-secret",
      "https://files.slack.com/files-pri/T1-F1/doc.txt",
      1024,
      fetchMock as unknown as typeof fetch,
    )
    expect(res.ok).toBe(true)
    expect(calls).toEqual([
      { url: "https://files.slack.com/files-pri/T1-F1/doc.txt", auth: "Bearer xoxb-secret" },
      { url: "https://files.slack.com/files-tmb/T1-F1/doc.txt", auth: "Bearer xoxb-secret" },
      { url: "https://edge-1.slack-files.com/signed/doc.txt?sig=abc", auth: null },
    ])
  })

  it("never re-attaches Bearer if a CDN host redirects back to files.slack.com", async () => {
    const calls: Array<{ url: string; auth: string | null }> = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, auth: headers.get("authorization") })
      if (calls.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://a.slack-edge.com/redirect" },
        })
      }
      if (calls.length === 2) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://files.slack.com/files-pri/T1-F1/bounce.txt" },
        })
      }
      return new Response(new Uint8Array([4, 5]), { status: 200 })
    })

    const res = await downloadSlackMedia(
      "xoxb-secret",
      "https://files.slack.com/files-pri/T1-F1/start.txt",
      1024,
      fetchMock as unknown as typeof fetch,
    )
    expect(res.ok).toBe(true)
    expect(calls.map((c) => c.auth)).toEqual(["Bearer xoxb-secret", null, null])
  })

  it("blocks 3xx redirects to api.slack.com, arbitrary *.slack.com, HTTP downgrade, and non-Slack hosts", async () => {
    const badLocations = [
      "https://api.slack.com/api/auth.test",
      "https://workspace.slack.com/?redir=1",
      "https://evil.example.com/steal",
      "http://edge-1.slack-files.com/downgrade",
      "https://.slack-edge.com/leading-dot",
      "https://files.slack.com/signin",
    ]
    for (const location of badLocations) {
      const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location } }))
      const res = await downloadSlackMedia(
        "xoxb-secret",
        "https://files.slack.com/files-pri/T1-F1/doc.txt",
        1024,
        fetchMock as unknown as typeof fetch,
      )
      expect(res.ok, location).toBe(false)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    }
  })
})

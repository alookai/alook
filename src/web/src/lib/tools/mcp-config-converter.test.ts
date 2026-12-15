import { describe, expect, it } from "vitest"
import {
  MCP_CONFIG_EXAMPLES,
  MCP_SERVER_PRESETS,
  auditMcpConfig,
  buildMcpConverterEmbedCode,
  parseMcpConfig,
  sanitizeMcpConfigSecrets,
  serializeMcpConfig,
} from "./mcp-config-converter"
import { MAX_TEXT_TOOL_UPLOAD_BYTES, readBoundedLocalFile } from "./tool-browser-actions"

describe("mcp-config-converter", () => {
  it("parses all 5 formats and round-trips Codex TOML accurately", () => {
    expect(MCP_SERVER_PRESETS).toHaveLength(12)
    expect(MCP_CONFIG_EXAMPLES).toHaveLength(5)

    const claude = parseMcpConfig(MCP_CONFIG_EXAMPLES[0].content)
    expect(claude.detectedFormat).toBe("claude-code")
    expect(claude.servers.map((s) => s.name)).toEqual(["github", "playwright", "linear"])

    const toml = serializeMcpConfig(claude.servers, "codex")
    expect(toml).toContain("[mcp_servers.github]")
    expect(toml).toContain("[mcp_servers.github.env]")
    expect(toml).toContain('url = "https://mcp.linear.app/mcp"')

    const reparsedToml = parseMcpConfig(toml)
    expect(reparsedToml.detectedFormat).toBe("codex")
    expect(reparsedToml.servers).toEqual(claude.servers)

    const vscode = parseMcpConfig(MCP_CONFIG_EXAMPLES[2].content)
    expect(vscode.detectedFormat).toBe("vscode")
    expect(vscode.rawRootKey).toBe("servers")
    expect(vscode.servers.map((s) => s.name)).toEqual(["context7", "playwright"])

    const opencode = parseMcpConfig(MCP_CONFIG_EXAMPLES[3].content)
    expect(opencode.detectedFormat).toBe("opencode")
    expect(opencode.servers[0]).toMatchObject({ name: "github", command: "npx", transport: "stdio" })
    expect(opencode.servers[1]).toMatchObject({ name: "notion", transport: "http", url: "https://mcp.notion.com/mcp" })

    const cursorJson = serializeMcpConfig(claude.servers, "cursor")
    const reparsedCursor = parseMcpConfig(cursorJson)
    expect(reparsedCursor.detectedFormat).toBe("cursor")
    expect(reparsedCursor.servers).toHaveLength(3)

    const cli = serializeMcpConfig(claude.servers, "cli")
    expect(cli).toContain("claude mcp add 'github' -e GITHUB_PERSONAL_ACCESS_TOKEN=\"${GITHUB_PERSONAL_ACCESS_TOKEN}\" -- 'npx' '-y' '@modelcontextprotocol/server-github'")
    expect(cli).toContain("claude mcp add --transport http 'linear' 'https://mcp.linear.app/mcp'")
  })

  it("P1-1: single-quotes shell-unsafe values and rejects invalid env var names in CLI export", () => {
    const cli = serializeMcpConfig(
      [
        {
          name: "srv$(id)'x",
          transport: "stdio",
          command: "npx",
          args: ["`whoami`", "arg'with'quote", "$(rm -rf /)"],
          env: {
            SAFE_PLACEHOLDER: "${API_TOKEN}",
            LITERAL_SECRET: "$(id)`uname`",
            "BAD$(id)": "boom",
          },
        },
        {
          name: "remote`id`",
          transport: "http",
          url: "https://mcp.example.test/$(id)",
          headers: { Authorization: "Bearer $(whoami)" },
        },
      ],
      "cli",
    )

    expect(cli).toContain("claude mcp add 'srv$(id)'\\''x'")
    expect(cli).toContain('-e SAFE_PLACEHOLDER="${API_TOKEN}"')
    expect(cli).toContain("-e LITERAL_SECRET='$(id)`uname`'")
    expect(cli).not.toContain("-e BAD$(id)=")
    expect(cli).toContain("# Skipped invalid env var name")
    expect(cli).toContain("'`whoami`' 'arg'\\''with'\\''quote' '$(rm -rf /)'")
    expect(cli).toContain("claude mcp add --transport http 'remote`id`' 'https://mcp.example.test/$(id)' -H 'Authorization: Bearer $(whoami)'")

    const newlineCli = serializeMcpConfig(
      [{ name: "x\nid #", transport: "stdio", command: "npx", args: ["-y", "pkg"], env: { "BAD KEY": "1" } }],
      "cli",
    )
    const commentLine = newlineCli.split("\n")[0]
    expect(commentLine).toBe('# Skipped invalid env var name for "x\\nid #"')
    expect(newlineCli.split("\n").some((line) => line.trim() === "id #")).toBe(false)
  })

  it("P1-3: audits and sanitizes secrets in args and non-DB URL query params accurately", () => {
    const raw = JSON.stringify({
      mcpServers: {
        postgres: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-postgres", "postgres://admin:SuperSecret9@db.example.test:5432/prod"],
        },
        remoteApi: {
          type: "http",
          url: "https://mcp.example.test/sse?key=sk-proj-abcdefghijklmnop1234",
        },
      },
    })

    const audit = auditMcpConfig(raw)
    expect(audit.secretCount).toBe(2)
    expect(audit.checks.some((c) => c.id === "secrets" && c.status === "error")).toBe(true)

    const { sanitized, replacedCount } = sanitizeMcpConfigSecrets(raw)
    expect(replacedCount).toBe(2)
    expect(sanitized).toContain("postgres://${DB_USER}:${DB_PASSWORD}@db.example.test:5432/prod")
    expect(sanitized).toContain("https://mcp.example.test/sse?key=${API_KEY}")
    expect(sanitized).not.toContain("SuperSecret9")
    expect(sanitized).not.toContain("sk-proj-abcdef")
    expect(auditMcpConfig(sanitized).secretCount).toBe(0)
    // Idempotent second pass reports 0 replacements
    expect(sanitizeMcpConfigSecrets(sanitized).replacedCount).toBe(0)
  })

  it("P1-4: parses Codex TOML multiline arrays with brackets in strings, dotted server names, and [[array_of_tables]]", () => {
    const toml = [
      '[mcp_servers."my.server"]',
      'command = "npx"',
      "args = [",
      '  "-y",',
      '  "^[a-z",',
      '  "@scope/pkg"',
      "]",
      "",
      '[mcp_servers."my.server".env]',
      'TOKEN = "${MY_TOKEN}"',
      "",
      '[mcp_servers."my.server".http_headers]',
      'X-Custom = "ok"',
      "",
      "[[profiles]]",
      'command = "should-not-bleed"',
      'url = "https://should-not-bleed.test"',
    ].join("\n")

    const parsed = parseMcpConfig(toml)
    expect(parsed.error).toBeUndefined()
    expect(parsed.servers).toHaveLength(1)
    expect(parsed.servers[0]).toEqual({
      name: "my.server",
      transport: "stdio",
      command: "npx",
      args: ["-y", "^[a-z", "@scope/pkg"],
      env: { TOKEN: "${MY_TOKEN}" },
      headers: { "X-Custom": "ok" },
    })

    const roundTrip = parseMcpConfig(serializeMcpConfig(parsed.servers, "codex"))
    expect(roundTrip.servers).toEqual(parsed.servers)
  })

  it("audits syntax errors, VS Code root key, Windows npx pitfall, and sanitizes hardcoded secrets in 1 click", () => {
    const broken = auditMcpConfig("{ bad json")
    expect(broken.grade).toBe("F")
    expect(broken.checks[0].status).toBe("error")

    const vscodeAudit = auditMcpConfig(MCP_CONFIG_EXAMPLES[2].content)
    expect(vscodeAudit.checks.some((c) => c.id === "root-key" && c.status === "warning")).toBe(true)

    const risky = auditMcpConfig(MCP_CONFIG_EXAMPLES[4].content)
    expect(risky.secretCount).toBe(2)
    expect(risky.checks.some((c) => c.id === "secrets" && c.status === "error")).toBe(true)
    expect(risky.checks.some((c) => c.id === "win-npx" && c.status === "warning")).toBe(true)

    const { sanitized, replacedCount } = sanitizeMcpConfigSecrets(MCP_CONFIG_EXAMPLES[4].content)
    expect(replacedCount).toBe(2)
    expect(sanitized).toContain("${GITHUB_PERSONAL_ACCESS_TOKEN}")
    expect(sanitized).toContain("${STRIPE_SECRET_KEY}")
    expect(sanitized).not.toContain("ghp_AbCdEf")
    expect(sanitized).not.toContain("sk_live_987654")

    const afterSanitize = auditMcpConfig(sanitized)
    expect(afterSanitize.secretCount).toBe(0)
    expect(afterSanitize.score).toBeGreaterThan(risky.score)

    expect(buildMcpConverterEmbedCode()).toContain('allow="clipboard-write"')
  })

  it("enforces local file upload byte cap via readBoundedLocalFile", async () => {
    const small = new File(["{}"], "mcp.json", { type: "application/json" })
    expect(await readBoundedLocalFile(small, MAX_TEXT_TOOL_UPLOAD_BYTES)).toEqual({ text: "{}", name: "mcp.json" })

    const oversized = new File([new Uint8Array(MAX_TEXT_TOOL_UPLOAD_BYTES + 1)], "huge.json")
    const err = await readBoundedLocalFile(oversized, MAX_TEXT_TOOL_UPLOAD_BYTES)
    expect(err).toEqual({ error: '"huge.json" exceeds the 512 KiB local file limit — trim the file or paste the relevant section.' })

    const unreadable = {
      name: "folder",
      size: 10,
      text: () => Promise.reject(new Error("EISDIR")),
    } as unknown as File
    expect(await readBoundedLocalFile(unreadable, MAX_TEXT_TOOL_UPLOAD_BYTES)).toEqual({
      error: 'Could not read "folder". Drop a single text file rather than a folder.',
    })
  })
})

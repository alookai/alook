import { describe, expect, it } from "vitest"
import {
  SESSION_SAMPLES,
  buildSessionViewerEmbedCode,
  exportSessionHandoffPrompt,
  exportSessionHtml,
  exportSessionMarkdown,
  filterSessionTurns,
  formatCostUsd,
  formatTokenCount,
  parseSessionInput,
} from "./session-jsonl-parser"
import { DEFAULT_REDACTION_OPTIONS, redactText, tokenizeRedactedText } from "./session-redactor"
import { pluralize } from "./tool-shared"

describe("session-redactor", () => {
  it("redacts every supported secret, PII, local path, and custom term pattern", () => {
    const sample = [
      "Anthropic: sk-ant-api03-1234567890abcdef",
      "OpenAI: sk-proj-abcdefghijklmnop1234",
      "GitHub classic: ghp_1234567890abcdefghij123456",
      "GitHub PAT: github_pat_11ABCDEF1234567890_abcdefghij",
      "AWS: AKIAIOSFODNN7EXAMPLE",
      "Slack: xoxb-1234567890-abcdef123456",
      "Google: AIzaSyD-1234567890abcdefghijkl",
      "Header: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc123",
      "Postgres: postgresql://admin:SuperSecret9@db.example.test:5432/app",
      "MySQL: mysql://root:Pass1234@127.0.0.1:3306/db",
      "Mongo: mongodb+srv://svc:MongoPass99@cluster.example.test/main",
      "Env: STRIPE_WEBHOOK_SECRET=whsec_abcdef1234567890",
      "Env2: CUSTOM_API_SECRET=my_generic_secret_99",
      "Email: alice.dev@company.example",
      "IP: 10.24.8.19 and 54.210.12.9",
      "Paths: /Users/maya/src/app /home/ubuntu/repo C:\\Users\\alex\\project",
      "Codename: ProjectFalcon and acme-internal",
    ].join("\n")

    const result = redactText(sample, {
      secrets: true,
      pii: true,
      paths: true,
      customTerms: "ProjectFalcon, acme-internal",
    })

    expect(result.text).toContain("[REDACTED:ANTHROPIC_KEY]")
    expect(result.text).toContain("[REDACTED:API_KEY]")
    expect(result.text).toContain("[REDACTED:GITHUB_TOKEN]")
    expect(result.text).toContain("[REDACTED:AWS_KEY]")
    expect(result.text).toContain("[REDACTED:SLACK_TOKEN]")
    expect(result.text).toContain("[REDACTED:GOOGLE_KEY]")
    expect(result.text).toContain("Bearer [REDACTED:BEARER_TOKEN]")
    expect(result.text).toContain("postgresql://[REDACTED:DB_CREDS]@db.example.test:5432/app")
    expect(result.text).toContain("mysql://[REDACTED:DB_CREDS]@[REDACTED:IP]:3306/db")
    expect(result.text).toContain("mongodb+srv://[REDACTED:DB_CREDS]@cluster.example.test/main")
    expect(result.text).toContain("STRIPE_WEBHOOK_SECRET=[REDACTED:STRIPE_KEY]")
    expect(result.text).toContain("CUSTOM_API_SECRET=[REDACTED:ENV_SECRET]")
    expect(result.text).toContain("[REDACTED:EMAIL]")
    expect(result.text).toContain("[REDACTED:IP]")
    expect(result.text).toContain("/Users/[REDACTED]/src/app")
    expect(result.text).toContain("/home/[REDACTED]/repo")
    expect(result.text).toContain("C:\\Users\\[REDACTED]\\project")
    expect(result.text).toContain("[REDACTED:CUSTOM]")

    expect(result.text).not.toContain("sk-ant-api03")
    expect(result.text).not.toContain("SuperSecret9")
    expect(result.text).not.toContain("AKIAIOSFODNN7EXAMPLE")
    expect(result.text).not.toContain("alice.dev@company.example")
    expect(result.text).not.toContain("/Users/maya")
    expect(result.text).not.toContain("ProjectFalcon")

    expect(result.counts.secrets).toBeGreaterThanOrEqual(12)
    expect(result.counts.pii).toBeGreaterThanOrEqual(4)
    expect(result.counts.paths).toBe(3)
    expect(result.counts.custom).toBe(2)
    expect(result.counts.total).toBe(
      result.counts.secrets + result.counts.pii + result.counts.paths + result.counts.custom,
    )
  })

  it("respects independent rule toggles and tokenizes redacted spans cleanly", () => {
    const raw = "Email maya@acme.test key sk-ant-api03-1234567890abcdef path /Users/maya/app"
    const onlyPaths = redactText(raw, { secrets: false, pii: false, paths: true, customTerms: "" })
    expect(onlyPaths.text).toContain("maya@acme.test")
    expect(onlyPaths.text).toContain("sk-ant-api03-1234567890abcdef")
    expect(onlyPaths.text).toContain("/Users/[REDACTED]/app")
    expect(onlyPaths.counts).toEqual({ secrets: 0, pii: 0, paths: 1, custom: 0, total: 1 })

    const segments = tokenizeRedactedText("prefix [REDACTED:API_KEY] middle [REDACTED] suffix")
    expect(segments).toEqual([
      { text: "prefix ", redacted: false },
      { text: "[REDACTED:API_KEY]", redacted: true },
      { text: " middle ", redacted: false },
      { text: "[REDACTED]", redacted: true },
      { text: " suffix", redacted: false },
    ])
  })

  it("P1-2: redacts doubled and forward-slash Windows paths, PEM keys, Stripe keys, and JSON secrets", () => {
    const raw = [
      'Win escaped: "C:\\\\Users\\\\alex\\\\repos\\\\app"',
      "Win forward: C:/Users/jordan/work/notes.txt",
      "Stripe: sk_live_1234567890abcdef rk_live_1234567890abcdef whsec_1234567890abcdef",
      'JSON: {"api_key": "supersecretvalue99", "password": "MyDbPassword123"}',
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA123456\n-----END RSA PRIVATE KEY-----",
    ].join("\n")

    const redacted = redactText(raw, DEFAULT_REDACTION_OPTIONS)
    expect(redacted.text).toContain('"C:\\\\Users\\\\[REDACTED]\\\\repos\\\\app"')
    expect(redacted.text).toContain("C:/Users/[REDACTED]/work/notes.txt")
    expect(redacted.text).toContain("[REDACTED:STRIPE_KEY]")
    expect(redacted.text).toContain('"api_key": "[REDACTED:JSON_SECRET]"')
    expect(redacted.text).toContain('"password": "[REDACTED:JSON_SECRET]"')
    expect(redacted.text).toContain("[REDACTED:PRIVATE_KEY]")
    expect(redacted.text).not.toContain("alex")
    expect(redacted.text).not.toContain("jordan")
    expect(redacted.text).not.toContain("sk_live_1234567890")
    expect(redacted.text).not.toContain("supersecretvalue99")
    expect(redacted.text).not.toContain("MIIEpAIBAAKCAQEA")

    // Verify doubled Windows path inside Claude Code tool_use.input is also scrubbed
    const session = parseSessionInput(
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "t_win", name: "Read", input: { path: "C:\\Users\\maya\\secret\\file.ts" } }],
        },
      }),
      DEFAULT_REDACTION_OPTIONS,
    )
    expect(session.turns[0].toolCalls[0].input).toContain("C:\\\\Users\\\\[REDACTED]\\\\secret\\\\file.ts")
    expect(session.turns[0].toolCalls[0].input).not.toContain("maya")
  })
})

describe("session-jsonl-parser", () => {
  it("parses Claude Code JSONL with thinking, tool_use/tool_result pairing, tokens, and redaction", () => {
    const parsed = parseSessionInput(SESSION_SAMPLES[0].content, DEFAULT_REDACTION_OPTIONS)

    expect(parsed.format).toBe("claude-code")
    expect(parsed.stats.turnCount).toBe(3)
    expect(parsed.stats.userTurns).toBe(1)
    expect(parsed.stats.assistantTurns).toBe(2)
    expect(parsed.stats.toolCallCount).toBe(3)
    expect(parsed.stats.models).toEqual(["claude-sonnet-4-5"])
    expect(parsed.stats.inputTokens).toBe(9400)
    expect(parsed.stats.outputTokens).toBe(1450)
    expect(parsed.stats.cacheTokens).toBe(37600)
    expect(parsed.stats.estimatedCostUsd).toBeGreaterThan(0)
    expect(parsed.stats.redactionCounts.secrets).toBeGreaterThanOrEqual(3)
    expect(parsed.stats.redactionCounts.pii).toBeGreaterThanOrEqual(1)
    expect(parsed.stats.redactionCounts.paths).toBeGreaterThanOrEqual(3)
    expect(parsed.stats.cwd).toBe("/Users/[REDACTED]/work/billing-api")

    expect(parsed.turns[1].thinking).toHaveLength(1)
    expect(parsed.turns[1].toolCalls[0].output).toContain("verifyHmac")
    expect(parsed.turns[2].toolCalls[1].output).toContain("6 tests, 0 failed")
  })

  it("parses Codex CLI JSONL with session_meta, reasoning, function calls, and token_count", () => {
    const parsed = parseSessionInput(SESSION_SAMPLES[1].content, DEFAULT_REDACTION_OPTIONS)

    expect(parsed.format).toBe("codex")
    expect(parsed.stats.turnCount).toBe(3)
    expect(parsed.stats.toolCallCount).toBe(1)
    expect(parsed.stats.models).toEqual(["gpt-5.3-codex"])
    expect(parsed.stats.inputTokens).toBe(6840)
    expect(parsed.stats.outputTokens).toBe(1120)
    expect(parsed.stats.cacheTokens).toBe(12400)
    expect(parsed.stats.cwd).toBe("/Users/[REDACTED]/repos/payments-sdk")
    expect(parsed.turns[1].thinking).toHaveLength(1)
    expect(parsed.turns[1].toolCalls[0].name).toBe("apply_patch")
    expect(parsed.turns[1].toolCalls[0].output).toContain("/Users/[REDACTED]/repos/payments-sdk/src/retry.ts")
  })

  it("handles generic JSON arrays, empty input, and skips malformed JSONL lines gracefully", () => {
    const empty = parseSessionInput("   \n\n  ")
    expect(empty.format).toBe("empty")
    expect(empty.turns).toEqual([])
    expect(empty.stats.skippedLines).toBe(0)

    const mixed = [
      "{not valid json",
      "",
      JSON.stringify({ role: "user", content: "Inspect host 192.168.1.44" }),
      "42",
      JSON.stringify({ role: "assistant", model: "gpt-4.1", content: "Checked host 192.168.1.44", usage: { prompt_tokens: 120, completion_tokens: 45 } }),
    ].join("\n")

    const parsed = parseSessionInput(mixed, DEFAULT_REDACTION_OPTIONS)
    expect(parsed.format).toBe("generic")
    expect(parsed.stats.totalLines).toBe(4)
    expect(parsed.stats.skippedLines).toBe(2)
    expect(parsed.turns).toHaveLength(2)
    expect(parsed.stats.redactionCounts.pii).toBe(2)

    const jsonArray = parseSessionInput(JSON.stringify([{ role: "user", content: "Hello" }]))
    expect(jsonArray.turns).toHaveLength(1)
    expect(jsonArray.turns[0].text).toBe("Hello")
  })

  it("filters turns and generates safe redacted Markdown, escaped HTML, Handoff Prompt, and embed snippet", () => {
    const xssSession = parseSessionInput(
      JSON.stringify([
        { role: "user", content: "Fix <script>alert(1)</script> with key sk-ant-api03-1234567890abcdef" },
        { role: "assistant", content: "Fixed safely.", tool_calls: [{ id: "t1", name: "Bash", input: { cmd: "pnpm test" }, output: "ok" }] },
      ]),
      DEFAULT_REDACTION_OPTIONS,
    )

    expect(filterSessionTurns(xssSession.turns, "prompts")).toHaveLength(1)
    expect(filterSessionTurns(xssSession.turns, "tools")).toHaveLength(1)
    expect(filterSessionTurns(xssSession.turns, "redacted")).toHaveLength(1)

    const md = exportSessionMarkdown(xssSession)
    expect(md).toContain("# AI Coding Session Transcript (Redacted)")
    expect(md).toContain("[REDACTED:ANTHROPIC_KEY]")
    expect(md).not.toContain("sk-ant-api03")
    expect(md).toContain("<summary>Tool: Bash</summary>")

    const html = exportSessionHtml(xssSession)
    expect(html).toContain("<!doctype html>")
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")
    expect(html).not.toContain("<script>alert(1)</script>")
    expect(html).not.toContain("sk-ant-api03")

    const handoff = exportSessionHandoffPrompt(xssSession)
    expect(handoff).toContain("# Session Handoff Context (Redacted)")
    expect(handoff).toContain("[REDACTED:ANTHROPIC_KEY]")
    expect(handoff).toContain("- Bash")

    const embed = buildSessionViewerEmbedCode()
    expect(embed).toContain('src="https://alook.ai/tools/claude-code-session-viewer?embed=1"')
    expect(embed).toContain('allow="clipboard-write"')

    expect(formatTokenCount(1_250_000)).toBe("1.3M")
    expect(formatTokenCount(4_200)).toBe("4.2k")
    expect(formatCostUsd(0)).toBe("$0.00")
    expect(formatCostUsd(0.004)).toBe("<$0.01")
    expect(formatCostUsd(0.145)).toBe("$0.14")
  })

  it("enforces strict redaction count invariant across all 4 built-in samples and formats singular/plural grammar", () => {
    expect(SESSION_SAMPLES).toHaveLength(4)
    for (const sample of SESSION_SAMPLES) {
      const parsed = parseSessionInput(sample.content, DEFAULT_REDACTION_OPTIONS)
      const turnSum = parsed.turns.reduce((sum, turn) => sum + turn.redactionCount, 0)
      const categorySum =
        parsed.stats.redactionCounts.secrets +
        parsed.stats.redactionCounts.pii +
        parsed.stats.redactionCounts.paths +
        parsed.stats.redactionCounts.custom
      expect(parsed.stats.redactionCounts.total).toBe(turnSum)
      expect(parsed.stats.redactionCounts.total).toBe(categorySum)
    }

    const sample1 = parseSessionInput(SESSION_SAMPLES[0].content, DEFAULT_REDACTION_OPTIONS)
    expect(sample1.stats.redactionCounts.total).toBe(8)
    const sample1Md = exportSessionMarkdown(sample1)
    expect(sample1Md).toContain("3 (1 prompt, 2 replies)")
    expect(sample1Md).toContain("8 items scrubbed locally")

    const singleTurn = parseSessionInput(
      JSON.stringify([
        { role: "user", content: "Check key sk-ant-api03-1234567890abcdef" },
        { role: "assistant", content: "Done.", tool_calls: [{ id: "t1", name: "Bash", input: "echo ok" }] },
      ]),
      DEFAULT_REDACTION_OPTIONS,
    )
    expect(singleTurn.stats.redactionCounts.total).toBe(1)
    expect(exportSessionMarkdown(singleTurn)).toContain("2 (1 prompt, 1 reply)")
    expect(exportSessionMarkdown(singleTurn)).toContain("1 item scrubbed locally")
    expect(exportSessionHtml(singleTurn)).toContain("Scrubbed: 1 item")
    expect(exportSessionHandoffPrompt(singleTurn)).toContain("2 turns · 1 tool call · 1 sensitive item scrubbed.")
    expect(pluralize(1, "secret")).toBe("1 secret")
    expect(pluralize(0, "secret")).toBe("0 secrets")
    expect(pluralize(2, "reply", "replies")).toBe("2 replies")

    const incident = parseSessionInput(SESSION_SAMPLES[2].content, DEFAULT_REDACTION_OPTIONS)
    expect(incident.stats.redactionCounts.secrets).toBeGreaterThanOrEqual(2)
    expect(incident.stats.redactionCounts.pii).toBeGreaterThanOrEqual(2)
    expect(incident.stats.redactionCounts.paths).toBeGreaterThanOrEqual(1)

    const clean = parseSessionInput(SESSION_SAMPLES[3].content, DEFAULT_REDACTION_OPTIONS)
    expect(clean.stats.turnCount).toBe(2)
    expect(clean.stats.redactionCounts.total).toBe(0)
  })

  it("P1-5 & P2: attaches mixed-turn tool_result, dedupes streaming usage, prices cache writes at 1.25x, sums Codex deltas, and uses per-turn model pricing + dynamic fences", () => {
    const claudeStream = [
      JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_stream_1",
          role: "assistant",
          model: "claude-sonnet-4-5",
          usage: { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 1000 },
          content: [{ type: "tool_use", id: "tool_mix", name: "Bash<test>", input: { cmd: "echo ```fence```" } }],
        },
      }),
      // Second streaming chunk with same msg.id should replace (not double-count) usage
      JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_stream_1",
          role: "assistant",
          model: "claude-sonnet-4-5",
          usage: { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 1000 },
          content: [{ type: "text", text: "Ran command." }],
        },
      }),
      // Mixed user record with BOTH tool_result AND steering text
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tool_mix", content: "output ```code``` done" },
            { type: "text", text: "Please also switch to haiku." },
          ],
        },
      }),
      // Second turn on cheaper model to verify per-turn model pricing
      JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_haiku_2",
          role: "assistant",
          model: "claude-haiku-4-5",
          usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0 },
          content: [{ type: "text", text: "Switched to haiku." }],
        },
      }),
    ].join("\n")

    const parsed = parseSessionInput(claudeStream, DEFAULT_REDACTION_OPTIONS)
    expect(parsed.turns[0].toolCalls[0].output).toBe("output ```code``` done")
    expect(parsed.turns.some((t) => t.role === "user" && t.text === "Please also switch to haiku.")).toBe(true)
    expect(parsed.stats.inputTokens).toBe(1_001_000)
    expect(parsed.stats.outputTokens).toBe(200)
    // Sonnet: (1000*3 + 200*15 + 1000*3.75)/1e6 = 0.00975; Haiku: 1_000_000*0.8/1e6 = 0.8 => total ~0.80975 (NOT 3.00+!)
    expect(parsed.stats.estimatedCostUsd).toBeCloseTo(0.80975, 4)

    const md = exportSessionMarkdown(parsed)
    expect(md).toContain("<summary>Tool: Bash&lt;test&gt;</summary>")
    expect(md).toContain("````json")
    expect(md).toContain("````text")

    // Codex last_token_usage deltas summed + developer role mapped to system
    const codexDeltas = [
      JSON.stringify({ type: "session_meta", payload: { model: "gpt-5.3-codex" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "developer", content: [{ text: "Follow repo rules." }] } }),
      JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 500, output_tokens: 100, cached_input_tokens: 200 } } } }),
      JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 700, output_tokens: 150, cached_input_tokens: 300 } } } }),
    ].join("\n")
    const codexParsed = parseSessionInput(codexDeltas, DEFAULT_REDACTION_OPTIONS)
    expect(codexParsed.turns[0].role).toBe("system")
    expect(codexParsed.stats.inputTokens).toBe(1200)
    expect(codexParsed.stats.outputTokens).toBe(250)
    expect(codexParsed.stats.cacheTokens).toBe(500)
  })
})

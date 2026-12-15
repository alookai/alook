import { DEFAULT_REDACTION_OPTIONS, addRedactionCounts, createEmptyRedactionCounts, redactText, type RedactionCounts, type RedactionOptions } from "./session-redactor"
import { isRecord, pluralize } from "./tool-shared"
import { buildToolEmbedCode } from "./tools-catalog"

type SessionFormat = "claude-code" | "codex" | "generic" | "empty"
type SessionRole = "user" | "assistant" | "system"
export type SessionFilterId = "all" | "prompts" | "tools" | "redacted"
export type SessionExportId = "markdown" | "html" | "handoff"
type SessionToolCall = { id: string; name: string; input: string; output?: string; isError?: boolean }
export type SessionTurn = { id: string; role: SessionRole; text: string; thinking: string[]; toolCalls: SessionToolCall[]; model?: string; timestamp?: string; redactionCount: number }
type SessionStats = { turnCount: number; userTurns: number; assistantTurns: number; toolCallCount: number; inputTokens: number; outputTokens: number; cacheTokens: number; estimatedCostUsd: number; models: string[]; cwd?: string; totalLines: number; skippedLines: number; redactionCounts: RedactionCounts }
export type ParsedSession = { format: SessionFormat; turns: SessionTurn[]; stats: SessionStats }
type UsageBucket = { model: string; input: number; output: number; cacheRead: number; cacheWrite: number }

const toNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0)
export const roleLabel = (r: SessionRole) => (r === "user" ? "User" : r === "system" ? "System" : "Assistant")
const jsonl = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n")
const stringifyVal = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : (() => { try { return JSON.stringify(v, null, 2) } catch { return String(v) } })())
const extractText = (c: unknown): string =>
  typeof c === "string" ? c
    : Array.isArray(c) ? c.map((x) => (typeof x === "string" ? x : isRecord(x) ? (typeof x.text === "string" ? x.text : typeof x.content === "string" ? x.content : "") : "")).filter(Boolean).join("\n")
    : ""

function estimateUsageCostUsd(model: string, input: number, output: number, cacheRead: number, cacheWrite: number): number {
  const lower = model.toLowerCase()
  const [inR, outR, readR] = lower.includes("opus") ? [15, 75, 1.5]
    : lower.includes("haiku") ? [0.8, 4, 0.08]
    : /gpt|codex|o3|o4/.test(lower) ? [2.5, 10, 0.625]
    : [3, 15, 0.3]
  return (input * inR + output * outR + cacheRead * readR + cacheWrite * inR * 1.25) / 1_000_000
}

function parseRawRecords(raw: string): { records: Record<string, unknown>[]; totalLines: number; skippedLines: number } {
  const trimmed = raw.trim()
  if (!trimmed) return { records: [], totalLines: 0, skippedLines: 0 }
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) { const records = parsed.filter(isRecord); return { records, totalLines: records.length, skippedLines: parsed.length - records.length } }
      if (isRecord(parsed)) {
        if (Array.isArray(parsed.messages)) { const msgs = parsed.messages.filter(isRecord); return { records: msgs, totalLines: msgs.length, skippedLines: parsed.messages.length - msgs.length } }
        return { records: [parsed], totalLines: 1, skippedLines: 0 }
      }
    } catch { /* fallback to JSONL */ }
  }
  const records: Record<string, unknown>[] = []
  let totalLines = 0
  let skippedLines = 0
  for (const line of raw.split(/\r?\n/)) {
    const clean = line.trim()
    if (!clean) continue
    totalLines += 1
    try { const parsed = JSON.parse(clean) as unknown; if (isRecord(parsed)) records.push(parsed); else skippedLines += 1 }
    catch { skippedLines += 1 }
  }
  return { records, totalLines, skippedLines }
}

export function parseSessionInput(raw: string, options: RedactionOptions = DEFAULT_REDACTION_OPTIONS): ParsedSession {
  const { records, totalLines, skippedLines } = parseRawRecords(raw)
  const redactionCounts = createEmptyRedactionCounts()
  const turns: SessionTurn[] = []
  const toolIndex = new Map<string, { turn: SessionTurn; call: SessionToolCall }>()
  const models = new Set<string>()
  const claudeUsageByMsgId = new Map<string, UsageBucket>()
  const unkeyedUsages: UsageBucket[] = []

  let format: SessionFormat = records.length === 0 ? "empty" : "generic"
  let activeModel = ""
  let cwd: string | undefined
  let codexHasTotal = false
  const codexTotal = { input: 0, output: 0, cacheRead: 0 }
  const codexDelta = { input: 0, output: 0, cacheRead: 0 }

  const trackModel = (m: unknown) => (typeof m === "string" && m ? (activeModel = m, models.add(m), m) : undefined)
  const scrub = (value: string, turn: SessionTurn) => { const r = redactText(value, options); addRedactionCounts(redactionCounts, r.counts); turn.redactionCount += r.counts.total; return r.text }
  const makeTurn = (role: SessionRole, model?: string, timestamp?: string): SessionTurn => ({ id: `turn-${turns.length + 1}`, role, text: "", thinking: [], toolCalls: [], model, timestamp, redactionCount: 0 })
  const ensureAssistant = (ts?: string) => { const last = turns[turns.length - 1]; if (last?.role === "assistant") return last; const t = makeTurn("assistant", activeModel || undefined, ts); turns.push(t); return t }
  const pushToolCall = (turn: SessionTurn, id: string, name: string, rawInput: string, rawOutput?: string) => {
    const call: SessionToolCall = { id, name, input: scrub(rawInput, turn), output: rawOutput !== undefined ? scrub(rawOutput, turn) : undefined }
    turn.toolCalls.push(call)
    toolIndex.set(id, { turn, call })
  }

  for (const rec of records) {
    const type = typeof rec.type === "string" ? rec.type : ""
    const ts = typeof rec.timestamp === "string" ? rec.timestamp : undefined
    if (typeof rec.cwd === "string" && !cwd) cwd = redactText(rec.cwd, options).text

    if (type === "session_meta" && isRecord(rec.payload)) {
      format = "codex"; trackModel(rec.payload.model)
      if (typeof rec.payload.cwd === "string" && !cwd) cwd = redactText(rec.payload.cwd, options).text
      continue
    }
    if (type === "event_msg" && isRecord(rec.payload)) {
      format = "codex"
      if (rec.payload.type === "token_count" && isRecord(rec.payload.info)) {
        if (isRecord(rec.payload.info.total_token_usage)) {
          const u = rec.payload.info.total_token_usage; codexHasTotal = true
          codexTotal.input = Math.max(codexTotal.input, toNum(u.input_tokens))
          codexTotal.output = Math.max(codexTotal.output, toNum(u.output_tokens))
          codexTotal.cacheRead = Math.max(codexTotal.cacheRead, toNum(u.cached_input_tokens))
        } else if (isRecord(rec.payload.info.last_token_usage)) {
          const u = rec.payload.info.last_token_usage
          codexDelta.input += toNum(u.input_tokens); codexDelta.output += toNum(u.output_tokens); codexDelta.cacheRead += toNum(u.cached_input_tokens)
        }
      }
      continue
    }
    if (type === "response_item" && isRecord(rec.payload)) {
      format = "codex"
      const p = rec.payload
      const pType = typeof p.type === "string" ? p.type : ""
      if (pType === "message") {
        const role: SessionRole = p.role === "user" ? "user" : p.role === "system" || p.role === "developer" ? "system" : "assistant"
        const turn = makeTurn(role, role === "assistant" && activeModel ? activeModel : undefined, ts)
        turn.text = scrub(extractText(p.content), turn); if (turn.text) turns.push(turn)
      } else if (pType === "reasoning") {
        const turn = ensureAssistant(ts)
        const text = scrub(Array.isArray(p.summary) ? extractText(p.summary) : typeof p.text === "string" ? p.text : "", turn)
        if (text) turn.thinking.push(text)
      } else if (pType === "function_call") {
        const turn = ensureAssistant(ts)
        const id = typeof p.call_id === "string" ? p.call_id : `call-${turns.length}-${turn.toolCalls.length + 1}`
        pushToolCall(turn, id, typeof p.name === "string" ? p.name : "tool", stringifyVal(p.arguments))
      } else if (pType === "function_call_output" && typeof p.call_id === "string") {
        const hit = toolIndex.get(p.call_id); if (hit) hit.call.output = scrub(stringifyVal(p.output), hit.turn)
      }
      continue
    }
    if ((type === "user" || type === "assistant") && isRecord(rec.message)) {
      format = "claude-code"
      const msg = rec.message
      const role: SessionRole = msg.role === "user" || type === "user" ? "user" : "assistant"
      const model = trackModel(msg.model)
      if (isRecord(msg.usage)) {
        const bucket: UsageBucket = { model: model ?? activeModel, input: toNum(msg.usage.input_tokens), output: toNum(msg.usage.output_tokens), cacheRead: toNum(msg.usage.cache_read_input_tokens), cacheWrite: toNum(msg.usage.cache_creation_input_tokens) }
        if (typeof msg.id === "string" && msg.id) claudeUsageByMsgId.set(msg.id, bucket)
        else unkeyedUsages.push(bucket)
      }
      if (typeof msg.content === "string") { const turn = makeTurn(role, model, ts); turn.text = scrub(msg.content, turn); if (turn.text) turns.push(turn); continue }
      if (!Array.isArray(msg.content)) continue
      const texts: string[] = []
      const thoughts: string[] = []
      const calls: Array<{ id: string; name: string; input: string }> = []
      const results: Array<{ id: string; text: string; isError: boolean }> = []
      for (const b of msg.content) {
        if (!isRecord(b)) continue
        if (b.type === "text" && typeof b.text === "string") texts.push(b.text)
        else if (b.type === "thinking" && typeof b.thinking === "string") thoughts.push(b.thinking)
        else if (b.type === "tool_use") calls.push({ id: typeof b.id === "string" ? b.id : `tool-${turns.length}-${calls.length}`, name: typeof b.name === "string" ? b.name : "tool", input: stringifyVal(b.input) })
        else if (b.type === "tool_result") results.push({ id: typeof b.tool_use_id === "string" ? b.tool_use_id : "", text: extractText(b.content), isError: Boolean(b.is_error) })
      }
      for (const r of results) {
        const hit = r.id ? toolIndex.get(r.id) : undefined
        if (hit) { hit.call.output = scrub(r.text, hit.turn); if (r.isError) hit.call.isError = true }
      }
      if (role === "user" && texts.length === 0 && results.length > 0) continue
      const turn = makeTurn(role, model, ts)
      turn.text = scrub(texts.join("\n"), turn)
      turn.thinking = thoughts.map((t) => scrub(t, turn)).filter(Boolean)
      for (const tc of calls) pushToolCall(turn, tc.id, tc.name, tc.input)
      if (turn.text || turn.thinking.length > 0 || turn.toolCalls.length > 0) turns.push(turn)
      continue
    }
    if (typeof rec.role === "string" && (rec.content !== undefined || Array.isArray(rec.tool_calls))) {
      const role: SessionRole = rec.role === "user" ? "user" : rec.role === "system" || rec.role === "developer" ? "system" : "assistant"
      const model = trackModel(rec.model)
      if (isRecord(rec.usage)) unkeyedUsages.push({ model: model ?? activeModel, input: toNum(rec.usage.input_tokens ?? rec.usage.prompt_tokens), output: toNum(rec.usage.output_tokens ?? rec.usage.completion_tokens), cacheRead: 0, cacheWrite: 0 })
      const turn = makeTurn(role, model, ts)
      turn.text = scrub(extractText(rec.content), turn)
      if (Array.isArray(rec.tool_calls)) {
        for (const rawCall of rec.tool_calls) {
          if (!isRecord(rawCall)) continue
          const fn = isRecord(rawCall.function) ? rawCall.function : rawCall
          const id = typeof rawCall.id === "string" ? rawCall.id : `tool-${turns.length}-${turn.toolCalls.length + 1}`
          pushToolCall(turn, id, typeof fn.name === "string" ? fn.name : "tool", stringifyVal(fn.arguments ?? rawCall.input), rawCall.output !== undefined ? stringifyVal(rawCall.output) : undefined)
        }
      }
      if (turn.text || turn.toolCalls.length > 0) turns.push(turn)
    }
  }

  const allUsages: UsageBucket[] = [...claudeUsageByMsgId.values(), ...unkeyedUsages]
  if (codexHasTotal) allUsages.push({ model: activeModel, ...codexTotal, cacheWrite: 0 })
  else if (codexDelta.input || codexDelta.output || codexDelta.cacheRead) allUsages.push({ model: activeModel, ...codexDelta, cacheWrite: 0 })

  let inputTokens = 0, outputTokens = 0, cacheTokens = 0, estimatedCostUsd = 0
  for (const u of allUsages) {
    inputTokens += u.input; outputTokens += u.output; cacheTokens += u.cacheRead + u.cacheWrite
    estimatedCostUsd += estimateUsageCostUsd(u.model, u.input, u.output, u.cacheRead, u.cacheWrite)
  }
  return { format, turns, stats: { turnCount: turns.length, userTurns: turns.filter((t) => t.role === "user").length, assistantTurns: turns.filter((t) => t.role === "assistant").length, toolCallCount: turns.reduce((s, t) => s + t.toolCalls.length, 0), inputTokens, outputTokens, cacheTokens, estimatedCostUsd, models: [...models], cwd, totalLines, skippedLines, redactionCounts } }
}

export const filterSessionTurns = (turns: readonly SessionTurn[], filter: SessionFilterId) =>
  filter === "prompts" ? turns.filter((t) => t.role === "user") : filter === "tools" ? turns.filter((t) => t.toolCalls.length > 0) : filter === "redacted" ? turns.filter((t) => t.redactionCount > 0) : [...turns]

export const formatTokenCount = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n))
export const formatCostUsd = (c: number) => (c <= 0 ? "$0.00" : c < 0.01 ? "<$0.01" : `$${c.toFixed(2)}`)
const fenceFor = (s: string) => "`".repeat(Math.max(2, ...(s.match(/`{3,}/g) ?? []).map((r) => r.length)) + 1)
const escapeHtml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;")

export function exportSessionMarkdown(session: ParsedSession): string {
  const { stats, turns } = session
  const totalTokens = stats.inputTokens + stats.outputTokens + stats.cacheTokens
  const lines = [
    "# AI Coding Session Transcript (Redacted)", "",
    `- **Format**: ${session.format}`,
    `- **Turns**: ${stats.turnCount} (${pluralize(stats.userTurns, "prompt")}, ${pluralize(stats.assistantTurns, "reply", "replies")})`,
    `- **Tool calls**: ${stats.toolCallCount}`,
    ...(totalTokens > 0 ? [`- **Tokens**: ${formatTokenCount(totalTokens)} (~${formatCostUsd(stats.estimatedCostUsd)} est. API)`] : []),
    ...(stats.models.length > 0 ? [`- **Models**: ${stats.models.join(", ")}`] : []),
    `- **Redaction**: ${pluralize(stats.redactionCounts.total, "item")} scrubbed locally`, "", "---", "",
  ]
  for (const [idx, turn] of turns.entries()) {
    const meta = [turn.model, turn.timestamp].filter(Boolean).join(" · ")
    lines.push(`## ${idx + 1}. ${roleLabel(turn.role)}${meta ? ` (${meta})` : ""}`, "")
    if (turn.text) lines.push(turn.text, "")
    for (const thought of turn.thinking) lines.push("<details>", "<summary>Thinking</summary>", "", thought, "", "</details>", "")
    for (const tc of turn.toolCalls) {
      const inF = fenceFor(tc.input)
      lines.push("<details>", `<summary>Tool: ${escapeHtml(tc.name)}</summary>`, "", `${inF}json`, tc.input, inF)
      if (tc.output) { const outF = fenceFor(tc.output); lines.push("", "Output:", `${outF}text`, tc.output, outF) }
      lines.push("", "</details>", "")
    }
  }
  return lines.join("\n").trimEnd() + "\n"
}

export function exportSessionHtml(session: ParsedSession): string {
  const { stats, turns } = session
  const body = turns.map((turn, idx) => {
    const meta = [turn.model, turn.timestamp].filter(Boolean).join(" · ")
    const textHtml = turn.text ? `<p class="body">${escapeHtml(turn.text)}</p>` : ""
    const thinkingHtml = turn.thinking.map((t) => `<details><summary>Thinking</summary><pre>${escapeHtml(t)}</pre></details>`).join("")
    const toolsHtml = turn.toolCalls.map((tc) => `<details><summary>Tool: ${escapeHtml(tc.name)}</summary><pre>${escapeHtml(tc.input)}</pre>${tc.output ? `<pre class="out">${escapeHtml(tc.output)}</pre>` : ""}</details>`).join("")
    return `<article class="turn ${turn.role}"><header><strong>${idx + 1}. ${roleLabel(turn.role)}</strong>${meta ? `<span>${escapeHtml(meta)}</span>` : ""}</header>${textHtml}${thinkingHtml}${toolsHtml}</article>`
  }).join("\n")
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Redacted AI Coding Session</title><style>body{font-family:system-ui,-apple-system,sans-serif;max-width:820px;margin:32px auto;padding:0 16px;color:#1c1917;background:#faf8f5;line-height:1.6}.meta{font-size:13px;color:#57534e;margin-bottom:24px}.turn{background:#fff;border:1px solid #e7e5e4;border-radius:12px;padding:16px;margin-bottom:14px}.turn header{display:flex;justify-content:space-between;gap:12px;font-size:13px;color:#57534e;margin-bottom:8px}.turn header strong{color:#1c1917}.body{white-space:pre-wrap;margin:0 0 10px}details{border:1px solid #e7e5e4;border-radius:8px;padding:8px 10px;margin-top:8px;background:#fafaf9}summary{cursor:pointer;font-weight:600;font-size:13px}pre{overflow-x:auto;font-size:12px;background:#f5f5f4;padding:10px;border-radius:6px;white-space:pre-wrap}</style></head><body><h1>Redacted AI Coding Session</h1><p class="meta">Format: ${escapeHtml(session.format)} · Turns: ${stats.turnCount} · Tools: ${stats.toolCallCount} · Scrubbed: ${pluralize(stats.redactionCounts.total, "item")}</p>\n${body}\n</body></html>`
}

export function exportSessionHandoffPrompt(session: ParsedSession): string {
  const { stats, turns } = session
  const firstUser = turns.find((t) => t.role === "user")?.text.trim() ?? "Continue the previous coding session."
  const lastAssistant = [...turns].reverse().find((t) => t.role === "assistant")?.text.trim() ?? ""
  const toolNames = [...new Set(turns.flatMap((t) => t.toolCalls.map((tc) => tc.name)))]
  return [
    "# Session Handoff Context (Redacted)", "",
    `Source format: ${session.format} · ${pluralize(stats.turnCount, "turn")} · ${pluralize(stats.toolCallCount, "tool call")} · ${pluralize(stats.redactionCounts.total, "sensitive item")} scrubbed.`,
    ...(stats.cwd ? [`Working directory: \`${stats.cwd}\``] : []), "",
    "## Original Goal", firstUser, "",
    ...(toolNames.length ? ["## Tools Used", toolNames.map((n) => `- ${n}`).join("\n"), ""] : []),
    ...(lastAssistant ? ["## Latest Agent Status", lastAssistant, ""] : []),
    "## Recent Redacted Turns",
    ...turns.slice(-4).map((turn, i) => `${i + 1}. **${roleLabel(turn.role)}**: ${(turn.text.length > 420 ? `${turn.text.slice(0, 420)}…` : turn.text) || `[${pluralize(turn.toolCalls.length, "tool call")}]`}`), "",
    "## Next Action", "Pick up from the latest status above, verify tests before editing, and keep all redacted placeholders untouched.",
  ].join("\n").trimEnd() + "\n"
}

export function exportSession(session: ParsedSession, tab: SessionExportId) {
  if (tab === "html") return { filename: "session-redacted.html", mime: "text/html;charset=utf-8", content: exportSessionHtml(session) }
  if (tab === "handoff") return { filename: "session-handoff.md", mime: "text/markdown;charset=utf-8", content: exportSessionHandoffPrompt(session) }
  return { filename: "session-pr-review.md", mime: "text/markdown;charset=utf-8", content: exportSessionMarkdown(session) }
}

export const buildSessionViewerEmbedCode = () =>
  buildToolEmbedCode("claude-code-session-viewer", "Alook Claude Code Session Viewer &amp; Secret Redactor", undefined, 780)

export const SESSION_SAMPLES = [
  { id: "claude-bugfix-secrets", label: "Claude Code bugfix (with leaked secrets)", description: "Anthropic key, GitHub token, Postgres URL, email, local paths, thinking & tool calls", content: jsonl({ type: "user", timestamp: "2026-12-15T10:14:02Z", cwd: "/Users/maya/work/billing-api", message: { role: "user", content: "Webhook signature verification fails in staging for maya@acme-dev.example. Check /Users/maya/work/billing-api/.env.local — we set ANTHROPIC_API_KEY=sk-ant-api03-9xK2mPq8vL4nR7tW3yB6zC1dF5hJ0 and DATABASE_URL=postgres://billing_admin:Sup3rS3cretPass@db.internal.acme.test:5432/prod. Also verify our GitHub token ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456." } }, { type: "assistant", timestamp: "2026-12-15T10:14:11Z", message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 4280, output_tokens: 610, cache_read_input_tokens: 18400 }, content: [{ type: "thinking", thinking: "Need to inspect the webhook handler and verify raw body parsing before HMAC check. Avoid echoing raw credentials from /Users/maya/work/billing-api/.env.local." }, { type: "text", text: "I will read the webhook route and check whether JSON body parsing runs before HMAC verification." }, { type: "tool_use", id: "toolu_01", name: "Read", input: { file_path: "/Users/maya/work/billing-api/src/routes/webhook.ts" } }] } }, { type: "user", timestamp: "2026-12-15T10:14:12Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "Line 14: const payload = await req.json()\nLine 15: verifyHmac(JSON.stringify(payload), sig)" }] } }, { type: "assistant", timestamp: "2026-12-15T10:14:29Z", message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 5120, output_tokens: 840, cache_read_input_tokens: 19200 }, content: [{ type: "text", text: "Found the root cause: re-serializing parsed JSON changes key spacing and breaks the Stripe HMAC digest. Switching to `await req.text()` fixes signature verification." }, { type: "tool_use", id: "toolu_02", name: "Edit", input: { file_path: "/Users/maya/work/billing-api/src/routes/webhook.ts", old_string: "const payload = await req.json()\nverifyHmac(JSON.stringify(payload), sig)", new_string: "const rawBody = await req.text()\nverifyHmac(rawBody, sig)" } }, { type: "tool_use", id: "toolu_03", name: "Bash", input: { command: "pnpm test src/routes/webhook.test.ts" } }] } }, { type: "user", timestamp: "2026-12-15T10:14:35Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_03", content: "PASS src/routes/webhook.test.ts (6 tests, 0 failed)" }] } }) },
  { id: "codex-refactor", label: "Codex CLI refactor session", description: "Codex session_meta, reasoning, apply_patch tool output, token usage & local path", content: jsonl({ type: "session_meta", timestamp: "2026-12-15T11:02:00Z", payload: { model: "gpt-5.3-codex", cwd: "/Users/alex/repos/payments-sdk" } }, { type: "response_item", timestamp: "2026-12-15T11:02:04Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Extract retry backoff logic from client.ts into a pure helper and add unit tests." }] } }, { type: "response_item", timestamp: "2026-12-15T11:02:14Z", payload: { type: "reasoning", summary: [{ text: "Isolate exponential backoff math so jitter can be injected deterministically in Vitest." }] } }, { type: "response_item", timestamp: "2026-12-15T11:02:18Z", payload: { type: "function_call", call_id: "call_diff_1", name: "apply_patch", arguments: JSON.stringify({ file: "/Users/alex/repos/payments-sdk/src/retry.ts", linesAdded: 24 }) } }, { type: "response_item", timestamp: "2026-12-15T11:02:20Z", payload: { type: "function_call_output", call_id: "call_diff_1", output: "Patched /Users/alex/repos/payments-sdk/src/retry.ts\n12 tests passed in 180ms." } }, { type: "response_item", timestamp: "2026-12-15T11:02:25Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Extracted `computeBackoffMs` into `src/retry.ts`, updated `client.ts` to call it, and verified 12 unit tests pass." }] } }, { type: "event_msg", timestamp: "2026-12-15T11:02:26Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 6840, output_tokens: 1120, cached_input_tokens: 12400 } } } }) },
  { id: "incident-triage", label: "Production incident triage", description: "Bearer token, AWS AKIA key, internal IPv4, Linux path & error stack trace", content: jsonl({ type: "user", timestamp: "2026-12-15T14:21:00Z", message: { role: "user", content: "502 spike on edge node 10.42.8.19. Curl check with Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.prodPayload9912 returns upstream timeout. AWS key AKIAIOSFODNN7EXAMPLE was logged in the health script." } }, { type: "assistant", timestamp: "2026-12-15T14:21:14Z", message: { role: "assistant", model: "claude-opus-4-5", usage: { input_tokens: 3100, output_tokens: 520 }, content: [{ type: "text", text: "First rotate the exposed AWS key immediately and strip `Authorization` headers from the health-check logger. Next I will inspect the worker pool timeout." }, { type: "tool_use", id: "toolu_inc_1", name: "Bash", input: { command: "grep -rn 'upstream_timeout' /home/deploy/edge-proxy/config.toml" } }] } }, { type: "user", timestamp: "2026-12-15T14:21:16Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_inc_1", is_error: true, content: "Error: connect ETIMEDOUT 10.42.8.19:8443 — upstream_timeout=1500ms" }] } }, { type: "assistant", timestamp: "2026-12-15T14:21:30Z", message: { role: "assistant", model: "claude-opus-4-5", usage: { input_tokens: 3900, output_tokens: 460 }, content: [{ type: "text", text: "Raising `upstream_timeout` to 5000ms and moving the health probe off the main worker pool resolves the 502 cascade." }] } }) },
  { id: "clean-feature-pr", label: "Clean feature PR session", description: "Multi-turn feature PR transcript with zero secrets detected", content: jsonl({ type: "user", timestamp: "2026-12-15T16:05:00Z", message: { role: "user", content: "Add keyboard navigation (ArrowLeft / ArrowRight) to the gallery tabs and add a DOM test." } }, { type: "assistant", timestamp: "2026-12-15T16:05:18Z", message: { role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 2450, output_tokens: 590, cache_read_input_tokens: 8200 }, content: [{ type: "text", text: "Updated the tablist keydown handler to cycle focus with ArrowLeft, ArrowRight, Home, and End, and added coverage in `gallery-tabs.dom.test.tsx`." }, { type: "tool_use", id: "toolu_clean_1", name: "Bash", input: { command: "pnpm vitest run src/components/gallery-tabs.dom.test.tsx" } }] } }, { type: "user", timestamp: "2026-12-15T16:05:22Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_clean_1", content: "4 passed (4)" }] } }) },
] as const

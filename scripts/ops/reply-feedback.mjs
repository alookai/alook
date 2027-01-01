#!/usr/bin/env node
/**
 * Ops helper to list recent user feedback and send an Alook Team reply.
 * Env: ALOOK_OPS_FEEDBACK_TOKEN (required), ALOOK_API_URL (default https://alook.ai)
 */
import { parseArgs } from "node:util"

async function requestJson(url, token, init = {}) {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json", ...init.headers }
  const res = await fetch(url, { ...init, headers })
  const body = await res.text()
  if (!res.ok) {
    console.error(`HTTP ${res.status}: ${body}`)
    process.exit(1)
  }
  console.log(body)
}

async function main() {
  const { values } = parseArgs({
    strict: true,
    allowPositionals: false,
    options: {
      list: { type: "boolean", default: false },
      unreplied: { type: "boolean", default: false },
      limit: { type: "string", default: "20" },
      reply: { type: "string" },
      text: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  })
  if (values.help) {
    console.log(
      'Usage:\n  node scripts/ops/reply-feedback.mjs --list [--unreplied] [--limit 20]\n'
      + '  node scripts/ops/reply-feedback.mjs --reply <feedbackId> --text "..."',
    )
    return
  }

  const token = process.env.ALOOK_OPS_FEEDBACK_TOKEN?.trim()
  if (!token) throw new Error("Missing ALOOK_OPS_FEEDBACK_TOKEN environment variable.")
  const baseUrl = (process.env.ALOOK_API_URL?.trim() || "https://alook.ai").replace(/\/+$/, "")

  if (values.reply !== undefined) {
    const replyId = values.reply.trim()
    const text = values.text?.trim() ?? ""
    if (!replyId || !text) throw new Error("Both --reply <feedbackId> and non-empty --text are required.")
    await requestJson(`${baseUrl}/api/internal/user-feedback/${encodeURIComponent(replyId)}/reply`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    })
    return
  }

  const limit = Number(values.limit)
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Invalid --limit (expected integer 1..100).")
  }
  const params = new URLSearchParams({ limit: String(limit) })
  if (values.unreplied) params.set("unreplied", "1")
  await requestJson(`${baseUrl}/api/internal/user-feedback?${params.toString()}`, token)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})

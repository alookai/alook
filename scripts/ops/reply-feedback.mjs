#!/usr/bin/env node
/**
 * Ops helper to list recent user feedback and send an Alook Team reply.
 *
 * Env:
 *   ALOOK_API_URL             Base API origin (default: https://alook.ai)
 *   ALOOK_OPS_FEEDBACK_TOKEN  Required Bearer secret matching worker binding
 *
 * Usage:
 *   node scripts/ops/reply-feedback.mjs --list [--unreplied] [--limit 20]
 *   node scripts/ops/reply-feedback.mjs --reply <feedbackId> --text "Thanks! Shipped in v27.1."
 */

function parseArgs(argv) {
  const opts = { list: false, unreplied: false, limit: 20, replyId: "", text: "" }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--list") opts.list = true
    else if (arg === "--unreplied") {
      opts.list = true
      opts.unreplied = true
    } else if (arg === "--limit" && argv[i + 1]) { opts.limit = Number(argv[++i]) || 20 }
    else if (arg === "--reply" && argv[i + 1]) { opts.replyId = argv[++i] }
    else if (arg === "--text" && argv[i + 1]) { opts.text = argv[++i] }
    else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage:\n"
        + "  node scripts/ops/reply-feedback.mjs --list [--unreplied] [--limit 20]\n"
        + "  node scripts/ops/reply-feedback.mjs --reply <feedbackId> --text \"...\"",
      )
      process.exit(0)
    }
  }
  return opts
}

async function main() {
  const token = process.env.ALOOK_OPS_FEEDBACK_TOKEN?.trim()
  if (!token) {
    console.error("Missing ALOOK_OPS_FEEDBACK_TOKEN environment variable.")
    process.exit(1)
  }
  const baseUrl = (process.env.ALOOK_API_URL?.trim() || "https://alook.ai").replace(/\/+$/, "")
  const opts = parseArgs(process.argv.slice(2))
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  }

  if (opts.replyId) {
    if (!opts.text.trim()) {
      console.error("Missing --text for --reply.")
      process.exit(1)
    }
    const res = await fetch(`${baseUrl}/api/internal/user-feedback/${encodeURIComponent(opts.replyId)}/reply`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ text: opts.text }),
    })
    const body = await res.text()
    if (!res.ok) {
      console.error(`HTTP ${res.status}: ${body}`)
      process.exit(1)
    }
    console.log(body)
    return
  }

  const params = new URLSearchParams({ limit: String(opts.limit) })
  if (opts.unreplied) params.set("unreplied", "1")
  const res = await fetch(`${baseUrl}/api/internal/user-feedback?${params.toString()}`, { headers })
  const body = await res.text()
  if (!res.ok) {
    console.error(`HTTP ${res.status}: ${body}`)
    process.exit(1)
  }
  console.log(body)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})

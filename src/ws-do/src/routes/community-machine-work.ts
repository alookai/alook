import { WORK_COMMAND_MAX_BYTES, WorkHostCommandSchema } from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import { decodePathSegment, type RouterContext } from "../router-context"

export async function handleMachineWork({ request, env, url }: RouterContext): Promise<Response | null> {
  const cmdMatch = url.pathname.match(/^\/community-machine\/by-id\/([^/]+)\/work\/command$/)
  if (cmdMatch && request.method === "POST") {
    const machineId = decodePathSegment(cmdMatch[1])
    if (!machineId) return Response.json({ error: "invalid machineId" }, { status: 400 })
    const input = await readBoundedJsonRequest(request, WORK_COMMAND_MAX_BYTES)
    const parsed = WorkHostCommandSchema.safeParse(input.ok ? input.value : null)
    if (!parsed.success) return Response.json({ error: "invalid work command" }, { status: 400 })
    try {
      const doNames = await queries.communityMachine.getActiveDoNamesForMachine(createDb(env.DB), machineId)
      if (doNames.length === 0) {
        if (parsed.data.type === "work:check_cwd") {
          return Response.json({ ok: false, exists: false, isGitRepo: false, error: "Machine is offline" })
        }
        if (parsed.data.type === "work:list_dirs") {
          return Response.json({ ok: false, baseDir: "", entries: [], error: "Machine is offline" })
        }
        return Response.json({ sent: 0, unsupported: 0 })
      }
      const body = JSON.stringify(parsed.data)
      if (parsed.data.type === "work:check_cwd" || parsed.data.type === "work:list_dirs") {
        for (const doName of doNames) {
          const stub = env.WS_DO.get(env.WS_DO.idFromName("community-machine:" + doName))
          const res = await stub.fetch(new Request("http://internal/work/command", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          }))
          if (res.ok) {
            const payload = await res.json() as { ok?: boolean; error?: string }
            if (payload.ok || payload.error !== "Machine is offline") return Response.json(payload)
          }
        }
        return Response.json(
          parsed.data.type === "work:list_dirs"
            ? { ok: false, baseDir: "", entries: [], error: "Machine is offline" }
            : { ok: false, exists: false, isGitRepo: false, error: "Machine is offline" },
        )
      }
      let sent = 0
      for (const doName of doNames) {
        const stub = env.WS_DO.get(env.WS_DO.idFromName("community-machine:" + doName))
        const res = await stub.fetch(new Request("http://internal/work/command", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }))
        if (res.ok) {
          const receipt = await res.json() as { sent?: number }
          if (typeof receipt.sent === "number") sent += receipt.sent
        }
      }
      return Response.json({ sent, unsupported: 0 })
    } catch {
      return Response.json({ error: "Work command dispatch unavailable" }, { status: 503 })
    }
  }

  const liveMatch = url.pathname.match(/^\/community-machine\/by-id\/([^/]+)\/work\/live$/)
  if (liveMatch && request.method === "GET") {
    const machineId = decodePathSegment(liveMatch[1])
    const channelId = url.searchParams.get("channelId")
    if (!machineId || !channelId) return Response.json({ error: "invalid parameters" }, { status: 400 })
    try {
      const doNames = await queries.communityMachine.getActiveDoNamesForMachine(createDb(env.DB), machineId)
      for (const doName of doNames) {
        const stub = env.WS_DO.get(env.WS_DO.idFromName("community-machine:" + doName))
        const res = await stub.fetch(
          new Request(`http://internal/work/live?channelId=${encodeURIComponent(channelId)}`, { method: "GET" }),
        )
        if (res.ok) {
          const data = await res.json() as { live?: unknown }
          if (data.live) return Response.json(data)
        }
      }
      return Response.json({ live: null })
    } catch {
      return Response.json({ error: "Live turn lookup unavailable" }, { status: 503 })
    }
  }

  return null
}

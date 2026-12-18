import { createLogger, mapWithConcurrency } from "@alook/shared"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

const log = createLogger({ service: "api-community-machine-disconnect" })
const FORCE_CLOSE_MAX_CONCURRENCY = 4

interface ForceCloseMachineOptions {
  required?: boolean
  reason?: "machine_deleted"
  deletedBotIds?: readonly string[]
}

async function forceCloseCommunityMachineByDoName(
  env: ApiWsDoEnv,
  doName: string,
  opts: ForceCloseMachineOptions,
): Promise<void> {
  const path = `/community-machine/${encodeURIComponent(doName)}/force-close`
  const payload = opts.reason
    ? {
        reason: opts.reason,
        ...(opts.deletedBotIds && opts.deletedBotIds.length > 0
          ? { deletedBotIds: [...opts.deletedBotIds] }
          : {}),
      }
    : undefined
  const init: RequestInit = payload
    ? {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }
    : { method: "POST" }
  try {
    const res = await wsDoFetch(env, path, init, { label: doName })
    if (!res.ok) {
      void res.body?.cancel()
      log.warn("force-close non-ok", { status: res.status, doName })
      if (opts.required) throw new Error("Machine disconnect failed")
    } else {
      void res.body?.cancel()
    }
  } catch (err) {
    log.warn("force-close fetch failed", { err: String(err), doName })
    if (opts.required) throw err
  }
}

export async function forceCloseCommunityMachinesByDoNames(
  env: ApiWsDoEnv,
  doNames: readonly string[],
  options: boolean | ForceCloseMachineOptions = false,
): Promise<void> {
  const opts: ForceCloseMachineOptions = typeof options === "boolean"
    ? { required: options }
    : options
  await mapWithConcurrency(doNames, FORCE_CLOSE_MAX_CONCURRENCY, (doName) =>
    forceCloseCommunityMachineByDoName(env, doName, opts),
  )
}

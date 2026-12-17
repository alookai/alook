import { createLogger, mapWithConcurrency } from "@alook/shared"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

const log = createLogger({ service: "api-community-machine-disconnect" })
const FORCE_CLOSE_MAX_CONCURRENCY = 4

async function forceCloseCommunityMachineByDoName(
  env: ApiWsDoEnv,
  doName: string,
  required = false,
): Promise<void> {
  const path = `/community-machine/${encodeURIComponent(doName)}/force-close`
  try {
    const res = await wsDoFetch(env, path, { method: "POST" }, { label: doName })
    if (!res.ok) {
      void res.body?.cancel()
      log.warn("force-close non-ok", { status: res.status, doName })
      if (required) throw new Error("Machine disconnect failed")
    } else {
      void res.body?.cancel()
    }
  } catch (err) {
    log.warn("force-close fetch failed", { err: String(err), doName })
    if (required) throw err
  }
}

export async function forceCloseCommunityMachinesByDoNames(
  env: ApiWsDoEnv,
  doNames: readonly string[],
  required = false,
): Promise<void> {
  await mapWithConcurrency(doNames, FORCE_CLOSE_MAX_CONCURRENCY, (doName) =>
    forceCloseCommunityMachineByDoName(env, doName, required),
  )
}

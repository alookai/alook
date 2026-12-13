import { createLogger } from "@alook/shared"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

const log = createLogger({ service: "api-community-machine-disconnect" })

export async function forceCloseCommunityMachineByDoName(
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

const FORCE_CLOSE_MAX_CONCURRENCY = 4

export async function forceCloseCommunityMachinesByDoNames(
  env: ApiWsDoEnv,
  doNames: readonly string[],
  required = false,
): Promise<void> {
  if (doNames.length === 0) return
  let nextIndex = 0
  const workerCount = Math.min(FORCE_CLOSE_MAX_CONCURRENCY, doNames.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < doNames.length) {
        const index = nextIndex++
        await forceCloseCommunityMachineByDoName(env, doNames[index]!, required)
      }
    }),
  )
}

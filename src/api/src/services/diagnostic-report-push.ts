import { parseAttemptedCountReceipt, type DiagnosticCollectPayload } from "@alook/shared"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

export type ApiDiagnosticDeliveryOutcome =
  | { kind: "attempted"; attempted: number }
  | { kind: "offline" }
  | { kind: "ambiguous" }

export async function pushDiagnosticReportToMachine(
  env: ApiWsDoEnv,
  machineId: string,
  payload: DiagnosticCollectPayload,
): Promise<ApiDiagnosticDeliveryOutcome> {
  const path = `/community-machine/by-id/${encodeURIComponent(machineId)}/forward-diagnostics-collect`
  try {
    const response = await wsDoFetch(
      env,
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      { label: machineId, type: "diagnostics:collect" },
    )
    if (!response.ok) {
      void response.body?.cancel()
      return { kind: "ambiguous" }
    }
    const attempted = parseAttemptedCountReceipt(await response.json(), {
      allowLegacySentOnly: false,
    })
    return attempted === 0 ? { kind: "offline" } : { kind: "attempted", attempted }
  } catch {
    return { kind: "ambiguous" }
  }
}

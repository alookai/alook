import type { ApiHealthResponse } from "../types"

export function getApiHealthPayload(): ApiHealthResponse {
  return { status: "ok" }
}

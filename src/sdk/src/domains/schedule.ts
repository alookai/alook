import type { ScheduleListResponse } from "@alook/shared"
import type { AlookRequestOptions, AlookTransport } from "../transport"

export function createScheduleDomain(transport: AlookTransport) {
  return {
    listEvents: (params: { from: string; to: string }, options?: AlookRequestOptions) =>
      transport.get<ScheduleListResponse>("/api/community/schedule/events", {
        ...options,
        query: { from: params.from, to: params.to },
      }),
  }
}

export type AlookScheduleDomain = ReturnType<typeof createScheduleDomain>

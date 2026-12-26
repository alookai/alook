import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BILLING = "/api/community/billing"
const MEMES = "/api/community/memes"
const CODES = "/api/community/automation/access-codes"
const DEVICES = "/api/community/notifications/devices"
const ANALYTICS = "/api/community/analytics"

export function createWorkspaceDomain(t: AlookTransport) {
  return {
    getBilling: <T = unknown>(opts?: Opts) => t.get<T>(BILLING, opts),
    postBillingAction: <T = unknown>(
      kind: "checkout" | "portal",
      body?: Record<string, unknown>,
      opts?: Opts,
    ) => t.post<T>(`${BILLING}/${kind}`, body, opts),
    cancelBillingChange: <T = unknown>(opts?: Opts) => t.post<T>(`${BILLING}/cancel-change`, undefined, opts),

    listMemes: <T = unknown>(opts?: Opts) => t.get<T>(MEMES, opts),
    createMeme: <T = unknown>(body: FormData | { sourceAttachmentId: string }, opts?: Opts) =>
      t.post<T>(MEMES, body, opts),
    deleteMeme: <T = unknown>(id: string, opts?: Opts) => t.delete<T>(`${MEMES}/${enc(id)}`, opts),

    listAccessCodes: <T = unknown>(opts?: Opts) => t.get<T>(CODES, opts),
    createAccessCode: <T = unknown>(data: Record<string, unknown>, opts?: Opts) => t.post<T>(CODES, data, opts),
    updateAccessCode: <T = unknown>(id: string, data: Record<string, unknown>, opts?: Opts) =>
      t.patch<T>(`${CODES}/${enc(id)}`, data, opts),
    deleteAccessCode: (id: string, opts?: Opts) => t.delete<void>(`${CODES}/${enc(id)}`, opts),

    registerPushDeviceRaw: (payload: Record<string, unknown>, opts?: Opts) =>
      t.fetchRaw(DEVICES, { ...opts, method: "POST", body: JSON.stringify(payload) }),
    unregisterPushDeviceRaw: (installationId: string, proof?: Record<string, unknown>, opts?: Opts) =>
      t.fetchRaw(`${DEVICES}/${enc(installationId)}`, {
        ...opts,
        method: "DELETE",
        ...(proof ? { body: JSON.stringify(proof) } : {}),
      }),

    postFunnelEventsRaw: (event?: string, opts?: Opts) =>
      t.fetchRaw(`${ANALYTICS}/funnel-events`, {
        ...opts,
        ...(event ? { query: { event } } : {}),
        method: "POST",
      }),
    postAttributionRaw: (payload: Record<string, unknown>, opts?: Opts) =>
      t.fetchRaw(`${ANALYTICS}/attribution`, { ...opts, method: "POST", body: JSON.stringify(payload) }),
    postFirstHumanMessageRaw: (conversationType: "dm" | "channel" | "thread", opts?: Opts) =>
      t.fetchRaw(`${ANALYTICS}/first-human-message`, {
        ...opts,
        method: "POST",
        body: JSON.stringify({ conversationType }),
      }),
  }
}

export type AlookWorkspaceDomain = ReturnType<typeof createWorkspaceDomain>

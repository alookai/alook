import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const invite = (code: string) => `/api/community/invites/${enc(code)}`

export function createInvitesDomain(t: AlookTransport) {
  return {
    getInfo: <T = unknown>(code: string, opts?: Opts) => t.get<T>(`${invite(code)}/info`, opts),
    join: <T = unknown>(code: string, opts?: Opts) => t.post<T>(`${invite(code)}/join`, undefined, opts),
    joinRaw: (code: string, opts?: Opts) => t.fetchRaw(`${invite(code)}/join`, { ...opts, method: "POST" }),
    revoke: (code: string, opts?: Opts) => t.delete<void>(invite(code), opts),
  }
}

export type AlookInvitesDomain = ReturnType<typeof createInvitesDomain>

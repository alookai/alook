import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const invite = (code: string) => `/api/community/invites/${enc(code)}`

export type AlookInviteJoinResult = {
  serverId: string
  member: Record<string, unknown>
  server?: { id: string; name: string; discriminator: string }
}

export function createInvitesDomain(t: AlookTransport) {
  return {
    getInfo: <T = unknown>(code: string, opts?: Opts) => t.get<T>(`${invite(code)}/info`, opts),
    join: <T = AlookInviteJoinResult>(code: string, opts?: Opts) =>
      t.post<T>(`${invite(code)}/join`, undefined, opts),
    revoke: (code: string, opts?: Opts) => t.delete<void>(invite(code), opts),
  }
}

export type AlookInvitesDomain = ReturnType<typeof createInvitesDomain>

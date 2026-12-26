import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/memes"

export function createMemesDomain(t: AlookTransport) {
  return {
    list: <T = unknown>(opts?: Opts) => t.get<T>(BASE, opts),
    create: <T = unknown>(body: FormData | { sourceAttachmentId: string }, opts?: Opts) =>
      t.post<T>(BASE, body, opts),
    delete: <T = unknown>(id: string, opts?: Opts) => t.delete<T>(`${BASE}/${enc(id)}`, opts),
  }
}

export type AlookMemesDomain = ReturnType<typeof createMemesDomain>

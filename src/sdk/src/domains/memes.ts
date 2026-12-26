import type {
  CommunityMemeCreateResponse,
  CommunityMemeDeleteResponse,
  CommunityMemesListResponse,
} from "@alook/shared"
import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/memes"

export function createMemesDomain(t: AlookTransport) {
  return {
    list: <T = CommunityMemesListResponse>(opts?: Opts) => t.get<T>(BASE, opts),
    create: <T = CommunityMemeCreateResponse>(body: FormData | { sourceAttachmentId: string }, opts?: Opts) =>
      t.post<T>(BASE, body, opts),
    delete: <T = CommunityMemeDeleteResponse>(id: string, opts?: Opts) => t.delete<T>(`${BASE}/${enc(id)}`, opts),
  }
}

export type AlookMemesDomain = ReturnType<typeof createMemesDomain>

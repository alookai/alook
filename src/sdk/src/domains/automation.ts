import type {
  AutomationAccessCodeCreate,
  AutomationAccessCodeCreateResponse,
  AutomationAccessCodeListResponse,
  AutomationAccessCodeUpdate,
  AutomationAccessCodeUpdateResponse,
} from "@alook/shared"
import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/automation/access-codes"

export function createAutomationDomain(t: AlookTransport) {
  return {
    listAccessCodes: <T = AutomationAccessCodeListResponse>(opts?: Opts) => t.get<T>(BASE, opts),
    createAccessCode: <T = AutomationAccessCodeCreateResponse>(data: AutomationAccessCodeCreate, opts?: Opts) =>
      t.post<T>(BASE, data, opts),
    updateAccessCode: <T = AutomationAccessCodeUpdateResponse>(
      id: string,
      data: AutomationAccessCodeUpdate,
      opts?: Opts,
    ) => t.patch<T>(`${BASE}/${enc(id)}`, data, opts),
    deleteAccessCode: (id: string, opts?: Opts) => t.delete<void>(`${BASE}/${enc(id)}`, opts),
  }
}

export type AlookAutomationDomain = ReturnType<typeof createAutomationDomain>

import type { AutomationAccessCodeCreate, AutomationAccessCodeUpdate } from "@alook/shared"
import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/automation/access-codes"

export function createAutomationDomain(t: AlookTransport) {
  return {
    listAccessCodes: <T = unknown>(opts?: Opts) => t.get<T>(BASE, opts),
    createAccessCode: <T = unknown>(data: AutomationAccessCodeCreate, opts?: Opts) =>
      t.post<T>(BASE, data, opts),
    updateAccessCode: <T = unknown>(id: string, data: AutomationAccessCodeUpdate, opts?: Opts) =>
      t.patch<T>(`${BASE}/${enc(id)}`, data, opts),
    deleteAccessCode: (id: string, opts?: Opts) => t.delete<void>(`${BASE}/${enc(id)}`, opts),
  }
}

export type AlookAutomationDomain = ReturnType<typeof createAutomationDomain>

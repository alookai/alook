import { z } from "zod"

export const OWNER_APPROVAL_STATUSES = ["pending", "approved", "declined"] as const
export type OwnerApprovalStatus = (typeof OWNER_APPROVAL_STATUSES)[number]
export const OwnerApprovalStatusSchema = z.enum(OWNER_APPROVAL_STATUSES)

export class OwnerApprovalRequestError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    public details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = new.target.name
  }
}

export function pickDefined<T extends Record<string, unknown>, K extends keyof T>(
  source: T,
  keys: readonly K[],
): Partial<Pick<T, K>> {
  const out: Partial<Pick<T, K>> = {}
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key]
  return out
}

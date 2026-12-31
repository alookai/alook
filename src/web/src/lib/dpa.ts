import { legal_dpa_a3_cf_location } from "#paraglide/messages/legal_dpa_a3_cf_location"
import { legal_dpa_a3_cf_purpose } from "#paraglide/messages/legal_dpa_a3_cf_purpose"
import { legal_dpa_a3_cf_safeguard } from "#paraglide/messages/legal_dpa_a3_cf_safeguard"
import { legal_dpa_a3_resend_location } from "#paraglide/messages/legal_dpa_a3_resend_location"
import { legal_dpa_a3_resend_purpose } from "#paraglide/messages/legal_dpa_a3_resend_purpose"
import { legal_dpa_a3_resend_safeguard } from "#paraglide/messages/legal_dpa_a3_resend_safeguard"
import { legal_dpa_a3_stripe_affiliates } from "#paraglide/messages/legal_dpa_a3_stripe_affiliates"
import { legal_dpa_a3_stripe_location } from "#paraglide/messages/legal_dpa_a3_stripe_location"
import { legal_dpa_a3_stripe_purpose } from "#paraglide/messages/legal_dpa_a3_stripe_purpose"
import { legal_dpa_a3_stripe_safeguard } from "#paraglide/messages/legal_dpa_a3_stripe_safeguard"
import { legal_dpa_heading } from "#paraglide/messages/legal_dpa_heading"
import { legal_dpa_last_updated } from "#paraglide/messages/legal_dpa_last_updated"
import { legal_dpa_title } from "#paraglide/messages/legal_dpa_title"

export const LEGAL_LINK_CLASS =
  "underline decoration-foreground/30 underline-offset-3 transition-colors hover:decoration-foreground/60"

export interface AuthorizedSubProcessor {
  readonly name: string
  readonly affiliates: string | null
  readonly location: string
  readonly purpose: string
  readonly safeguard: string
}

export const DATA_PROCESSING_ADDENDUM = {
  get title() { return legal_dpa_title() },
  get heading() { return legal_dpa_heading() },
  version: "1.0",
  get lastUpdated() { return legal_dpa_last_updated() },
  entityName: "MEMODB PTE. LTD.",
  uen: "202539757K",
  registeredAddress: "101 Thomson Road, #28-03A, United Square, Singapore 307591",
  securityEmail: "security@alook.ai",
  signatoryName: "Jianbai Ye",
} as const

export const AUTHORIZED_SUB_PROCESSORS: readonly AuthorizedSubProcessor[] = [
  {
    name: "Cloudflare, Inc.",
    affiliates: null,
    get location() { return legal_dpa_a3_cf_location() },
    get purpose() { return legal_dpa_a3_cf_purpose() },
    get safeguard() { return legal_dpa_a3_cf_safeguard() },
  },
  {
    name: "Resend, Inc.",
    affiliates: null,
    get location() { return legal_dpa_a3_resend_location() },
    get purpose() { return legal_dpa_a3_resend_purpose() },
    get safeguard() { return legal_dpa_a3_resend_safeguard() },
  },
  {
    name: "Stripe, Inc.",
    get affiliates() { return legal_dpa_a3_stripe_affiliates() },
    get location() { return legal_dpa_a3_stripe_location() },
    get purpose() { return legal_dpa_a3_stripe_purpose() },
    get safeguard() { return legal_dpa_a3_stripe_safeguard() },
  },
] as const

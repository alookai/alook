import * as m from "#paraglide/messages"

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
  title: m.legal_dpa_title(),
  heading: m.legal_dpa_heading(),
  version: "1.0",
  lastUpdated: m.legal_dpa_last_updated(),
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
    location: m.legal_dpa_a3_cf_location(),
    purpose: m.legal_dpa_a3_cf_purpose(),
    safeguard: m.legal_dpa_a3_cf_safeguard(),
  },
  {
    name: "Resend, Inc.",
    affiliates: null,
    location: m.legal_dpa_a3_resend_location(),
    purpose: m.legal_dpa_a3_resend_purpose(),
    safeguard: m.legal_dpa_a3_resend_safeguard(),
  },
  {
    name: "Stripe, Inc.",
    affiliates: m.legal_dpa_a3_stripe_affiliates(),
    location: m.legal_dpa_a3_stripe_location(),
    purpose: m.legal_dpa_a3_stripe_purpose(),
    safeguard: m.legal_dpa_a3_stripe_safeguard(),
  },
] as const

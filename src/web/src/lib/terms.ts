import { legal_terms_last_updated } from "#paraglide/messages/legal_terms_last_updated"
import { legal_terms_title } from "#paraglide/messages/legal_terms_title"

export const TERMS_OF_SERVICE = {
  get title() { return legal_terms_title() },
  version: "2026-10-25",
  get lastUpdated() { return legal_terms_last_updated() },
} as const


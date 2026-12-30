import * as m from "#paraglide/messages"

export const DATA_PROCESSING_ADDENDUM = {
  title: m.legal_dpa_title(),
  heading: m.legal_dpa_heading(),
  version: "1.0",
  lastUpdated: "December 30, 2026",
  entityName: "MEMODB PTE. LTD.",
  uen: "202539757K",
  registeredAddress: "101 Thomson Road, #28-03A, United Square, Singapore 307591",
  securityEmail: "security@alook.ai",
  signatoryName: "Jianbai Ye",
} as const

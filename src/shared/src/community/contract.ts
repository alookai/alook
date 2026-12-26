import { BUSINESS_SCHEMA_VERSION } from "../business-schema-version"

export const COMMUNITY_BOT_ACTOR_HEADER = "X-Alook-Bot-Id"
export const COMMUNITY_INBOX_CONTEXT_HEADER = "x-alook-inbox-context"

export const COMMUNITY_CONTRACT_HEADER = "X-Alook-Community-Contract"
export const COMMUNITY_CONTRACT_VERSION = BUSINESS_SCHEMA_VERSION
export const COMMUNITY_RESOURCE_CONTRACT_VERSION = BUSINESS_SCHEMA_VERSION
export type CommunityContract = typeof BUSINESS_SCHEMA_VERSION

export const COMMUNITY_BROWSER_EVENT_BATCH_TYPE = "community:events.batch" as const

export function communityBrowserEventBatchType(contract: number = COMMUNITY_CONTRACT_VERSION) {
  if (contract !== COMMUNITY_CONTRACT_VERSION) throw new Error("unsupported community event contract")
  return `${COMMUNITY_BROWSER_EVENT_BATCH_TYPE}.v${COMMUNITY_CONTRACT_VERSION}` as const
}

export function requestedCommunityContract(headers: Pick<Headers, "get">): CommunityContract | null {
  return headers.get(COMMUNITY_CONTRACT_HEADER) === String(BUSINESS_SCHEMA_VERSION) ? BUSINESS_SCHEMA_VERSION : null
}

export function requestsCommunityContract(headers: Pick<Headers, "get">): boolean {
  return requestedCommunityContract(headers) === BUSINESS_SCHEMA_VERSION
}

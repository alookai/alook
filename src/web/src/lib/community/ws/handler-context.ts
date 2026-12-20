import type { QueryClient } from "@tanstack/react-query"
import type { CommunityRuntime } from "@/stores/community/runtime"
import type { CommunityWsProjectionTransaction } from "@/lib/community/ws/projection-transaction"
import type { CommunityWsEvent, CommunityContract } from "@alook/shared"
import type { CommunityWsSubscription } from "@/lib/community/ws/ws-connection-types"

export type { CommunityWsSubscription } from "@/lib/community/ws/ws-connection-types"

export type UseCommunityWsOptions = {
  communityContract?: CommunityContract
  viewerUserId?: string | null
  deferInitialReadStateToAttention?: boolean
}

export type CommunityWsDispatchContext = {
  contract?: CommunityContract
  deliveryMode: "single" | "batch"
  queryClient: QueryClient
  communityStore: CommunityRuntime["ui"]
  wsStore: CommunityRuntime["ws"]
  sub: CommunityWsSubscription
  viewerUserIdRef: { current: string | null }
  matchesFocus: (event: { channelId?: string }) => boolean
  onMachineOnline?: () => void
}

export type CommunityWsHandlerContext = CommunityWsDispatchContext & {
  projection: CommunityWsProjectionTransaction
  unreadBumpEvidence?: ReadonlyMap<CommunityWsEvent, {
    messageId: string
    seq: number
    createdAt: string
    messageEvent: Extract<CommunityWsEvent, { type: "community:message.create" }>
  }>
  messageEvidenceByChannel?: ReadonlyMap<string, {
    messageId: string
    seq: number
    createdAt: string
  }>
}

export type TypingEventContext = Pick<
  CommunityWsHandlerContext,
  "queryClient" | "sub" | "viewerUserIdRef" | "matchesFocus"
>
export type StructureTreeEventContext = Pick<
  CommunityWsHandlerContext,
  "queryClient" | "projection"
>
export type MembershipEventContext = Pick<
  CommunityWsHandlerContext,
  "queryClient" | "viewerUserIdRef" | "projection" | "wsStore"
>
export type SocialEventContext = Pick<
  CommunityWsHandlerContext,
  "deliveryMode" | "queryClient" | "sub" | "viewerUserIdRef" | "projection"
  | "unreadBumpEvidence" | "messageEvidenceByChannel"
> & Partial<Pick<CommunityWsHandlerContext, "matchesFocus">>
export type PresenceMachineEventContext = Pick<
  CommunityWsHandlerContext,
  "queryClient" | "onMachineOnline"
>

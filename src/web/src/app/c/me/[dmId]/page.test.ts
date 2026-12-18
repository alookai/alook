import rawContractInput0 from "../../../../components/community/channels/dm/dm-view.tsx?raw"
import rawContractInput1 from "../../../../components/community/channels/conversation-surface.tsx?raw"
import rawChannelRefHook from "../../../../hooks/community/use-channel-ref-directory.ts?raw"
import { describe, expect, it } from "vitest"

describe("DM page loading ownership", () => {
  it("keeps full-frame and message-body ownership separate", () => {
    const source = rawContractInput0
    const surfaceSource = rawContractInput1
    expect(source).toContain("fullFramePending: !hasDm && dmsLoading")
    expect(source).toContain("missingPeer: !hasDm && !dmsLoading")
    expect(source).toContain("messageBodyLoading: hasDm && messagesLoading")
    expect(source).not.toContain("currentChannelMatches")
    expect(source).not.toContain("readSnapshotFetching ||\n      messagesLoading")
    expect(source).toContain("useDmMessages(dmId")
    expect(source).toContain("const dmIdentityPending = !dm && !hasDisplayableCache && !metadata.revoked && !metadata.denied && !dmBlocked && navigationBlocked && !initialLoadError")
    expect(source).toContain('metadata.status === "retryable-error"')
    expect(source).toContain("const dmFullFramePending = !readDenied && !isGroupDm && !historyAllowed && loadingOwnership.fullFramePending")
    expect(source).toContain("<DmHeader\n")
    expect(source).toContain("<Composer\n")
    expect(source).toContain("<ConversationSurface\n")
    expect(source).toContain("channelId={dmId}")
    expect(surfaceSource).toContain("<ConversationFooterShell")
    expect(surfaceSource).toContain("<ConversationFooterSlotProvider")
    expect(surfaceSource).toContain('data-slot={suppressSkeleton ? undefined : "community-conversation-surface"}')
    expect(surfaceSource).toContain("data-channel-id={channelId}")
    expect(source).not.toContain("composerOverlap")
    expect(source).not.toContain("onOverlapChange")
    expect(source).toContain("const typingScope = embedded ? `ch:${dmId}` : `dm:${dmId}`")
    const dmHeaderProps = source.split("<DmHeader\n")[1]?.split("/>")[0]
    expect(dmHeaderProps).not.toContain("typingUsers")
    expect(dmHeaderProps).not.toContain("typingScope")
    const messageListProps = source.split("messageListProps={")[1]?.split("footerProps={")[0]
    expect(messageListProps).toContain("typingScope")
    expect(source).not.toContain('data-onboarding-name={dm.name} className="shrink-0"')
    expect(source).toContain("const dmLoadingPending = !missingPeerError && !hasBodyOverride && (dmPending || !historyAllowed || loadingOwnership.messageBodyLoading)")
    expect(source).toContain("loading: dmLoadingPending")
    expect(source).toContain("!sendAllowed ? <ComposerSkeleton")
    expect(source).toContain("<DmHeaderSkeleton")
  })

  it("uses the cache-first DM projection as the header and composer identity", () => {
    const source = rawContractInput0
    expect(source).toContain("const directoryDm = dms.find(candidate => candidate.id === dmId)")
    expect(source).not.toContain("profilesByUserId.get(raw.userId)")
  })

  it("owns lazy channel-directory state and retry inside the keyed DM view", () => {
    const source = rawContractInput0
    expect(source).toContain("export function DmView({ dmId, routeCommitted")
    expect(source).toContain("useCrossServerChannelRefCandidates()")
    expect(source).toContain("channelRefCandidateSource={channelRefCandidateSource}")
    expect(source).toContain("onChannelRefIntent={handleChannelRefIntent}")
    expect(rawChannelRefHook).toContain("useChannelRefDirectory(enabled)")
    expect(rawChannelRefHook).toContain("loading: !isResolved && (!enabled || isLoading || isFetching)")
    expect(rawChannelRefHook).toContain("failed: isError && !isFetching")
    expect(rawChannelRefHook).toContain("if (!enabled)")
    expect(rawChannelRefHook).toContain("if (isError) void refetch()")
  })

  it("keeps chip toggle and picker add on separate reaction intents", () => {
    const source = rawContractInput0
    expect(source).toContain("const toggleReaction = useToggleReactionApi()")
    expect(source).toContain("const addReaction = useAddReactionApi()")
    expect(source).toContain("onToggleReaction: (id: string, emoji: string) =>\n      toggleReaction(")
    expect(source).toContain("onReact: (id: string, emoji: string) =>\n      addReaction(")
  })
})

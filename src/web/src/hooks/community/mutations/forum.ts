"use client"
import { refreshForumPostCounts } from "../use-forum-post-counts"
import { beginOptimisticForumTagCommand, type OptimisticForumTagHandle } from "../forum-optimistic-state"
import { completeCommunityPublication } from "@/lib/community-db/sync"

import type { CommunityMessagePosted } from "@alook/shared"
import type { CommunityChannelResource } from "@alook/shared"

import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"

import { useCallback } from "react"

import { useCommunityMutationOrigin } from "../community-origin"
import { useCommunityViewSource } from "../use-community-view-source"
import {
  hashKey,
  useMutation,
  useQueryClient,
  type Query,
  type QueryKey,
} from "@tanstack/react-query"
import { webSdk } from "@/lib/alook-sdk"
import { resolveCanonicalMessageSignSpec } from "@/lib/community/messages/owner-message-sign-context"
import { withOwnerSign } from "@/lib/owner-auth/egress-stub"
import { resolveColdProtectionRequired } from "../resolve-bot-sign-meta"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { communityKeys } from "@/lib/query-keys"
import type { UploadFileResult } from "@/lib/community/media/attachment-upload"
import type { MentionType } from "@alook/shared"
import { FORUM_ARCHIVE_TAG } from "@alook/shared"
import {
  applyForumPostUnitClientEffects,
  type ForumPostUnitIdentity,
} from "@/lib/community/ws/channel-scope-projection"
import { collectChannelScopeIds, beginCommunityCommandRevision, publishCommunityCreatedChannel, publishCommunityForumTags, publishCommunityMessages } from "@/lib/community-db/sync"
import { seedCreatedThreadEntry } from "@/lib/community/navigation/conversation-entry"
import { projectPostedMessage } from "@/lib/community/messages/message-wire"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { captureFirstHumanMessage } from "@/lib/product-analytics"
import { reconcileForumSidebarArchiveTag } from "../use-forum-sidebar-threads"
import { scheduleAccountAttentionReconcile } from "../use-account-attention"

export type CreateForumThreadArgs = {
  assertActive?: (() => void) & { signal: AbortSignal }
  nonce: string
  channelId: string
  name: string
  content: string
  // Pre-uploaded pending attachments — the client uploads via `useUploadFile`
  // (creating pending rows) before firing this mutation and passes the
  // descriptors here; only their `id`s reach the server (reserve-by-id,
  // route/disc step 2b), which links them onto the post's first message.
  attachments?: UploadFileResult[]
  // Propagated to the first message so `@everyone` audience broadcast
  // fires end-to-end.
  mentionType?: MentionType
}
export type CreateForumThreadResult = { threadId: string }

export function useCreateForumThread() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Intent = CreateForumThreadArgs & { original: ReturnType<typeof origin.begin>["token"]; resources: Query[] }
  const native = useMutation<CreateForumThreadResult, Error, Intent>({
    mutationFn: async ({ nonce, channelId, name, content, attachments, mentionType, original: token, resources, assertActive }) => {
      const assert = () => { origin.assert(token); assertActive?.() }
      assert()
      await origin.registry?.ready
      assert()
      await Promise.all([origin.registry!.collections.channels.preload(), origin.registry!.collections.messages.preload(), origin.registry!.collections.channelMemberships.preload()])
      assert()
      const attachmentIds = attachments?.map((a) => a.id)
      const guard = { signal: assertActive?.signal, assertActive }
      type Opener = CreateForumThreadResult & Pick<
        CommunityMessagePosted,
        "message" | "profiles" | "relatedMessages" | "deduped" | "thread" | "initialReply"
      >
      type Reply = Pick<CommunityMessagePosted, "message" | "profiles" | "relatedMessages" | "deduped">
      const useTwoStepSignedForum = await resolveColdProtectionRequired(queryClient, token.viewerId)
      assert()
      const openerBody = {
        content: name,
        mentionType,
        nonce: `${nonce}:opener`,
        ...(!useTwoStepSignedForum
          ? {
              ...(attachmentIds ? { attachments: attachmentIds } : {}),
              initialReply: {
                content,
                ...(attachmentIds ? { attachments: attachmentIds } : {}),
                nonce: `${nonce}:reply`,
              },
            }
          : {}),
      }
      const openerSignSpec = resolveCanonicalMessageSignSpec(origin.registry, channelId, token.viewerId)
      const structure = await measureAnalyticsOperation(
        "message.send",
        () => origin.runWith(
          token,
          (o) => webSdk.messages.send<Opener>(channelId, openerBody, withOwnerSign(o, openerSignSpec)),
          guard,
        ),
        { surface: "forum" },
      )
      assert()
      captureFirstHumanMessage(token.viewerId, "thread", () => origin.assert(token))
      const parent = origin.registry!.collections.channels.get(channelId)
      if (parent?.serverId) refreshForumPostCounts(queryClient, parent.serverId)
      const proof = { token, signal: assertActive?.signal }
      let publishedChild: CommunityChannelResource | undefined
      if (parent && structure.message) {
        await publishCommunityMessages(queryClient, { channelId, profiles: structure.profiles, relatedMessages: structure.relatedMessages, messages: [projectPostedMessage(structure.message, `${nonce}:opener`, channelId)], proof })
        const child = structure.thread ?? await origin.runWith(
          token, (o) => webSdk.channels.get<CommunityChannelResource>(structure.threadId, o), guard,
        )
        assert()
        if (child.parentChannelId !== channelId || child.parentMessageId !== structure.message.id || child.serverId !== parent.serverId) throw new Error("Created forum child scope mismatch")
        await completeCommunityPublication(queryClient, () => publishCommunityCreatedChannel(queryClient, child, proof))
        publishedChild = child
      }
      assert()
      const replyBody = { content, attachments: attachmentIds, nonce: `${nonce}:reply` }
      const replySignSpec = resolveCanonicalMessageSignSpec(origin.registry, structure.threadId, token.viewerId)
      const reply = structure.initialReply
        ?? await origin.runWith(
          token,
          (o) => webSdk.messages.send<Reply>(structure.threadId, replyBody, withOwnerSign(o, replySignSpec)),
          guard,
        )
      assert()
      if (reply.message) {
        const projectedReply = projectPostedMessage(reply.message, `${nonce}:reply`, structure.threadId)
        await publishCommunityMessages(queryClient, { channelId: structure.threadId, profiles: reply.profiles, relatedMessages: reply.relatedMessages, messages: [projectedReply], proof })
        if (publishedChild && structure.message && !structure.deduped && !reply.deduped) {
          const seededChild: CommunityChannelResource = {
            ...publishedChild,
            messageCount: Math.max(publishedChild.messageCount, 1),
            lastMessageAt: reply.message.createdAt,
          }
          await seedCreatedThreadEntry(queryClient, seededChild, structure.message.id, proof, reply.message)
        }
      }
      for (const query of resources) if (queryClient.getQueryCache().find({ queryKey: query.queryKey, exact: true }) === query) void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false }).catch(() => undefined)
      return structure
    },
  })
  const capture = useCallback((input: CreateForumThreadArgs): Intent => { input.assertActive?.(); return { ...input, original: origin.begin().token, resources: [communityKeys.channelMessages(input.channelId), communityKeys.threads(input.channelId)].flatMap((queryKey) => queryClient.getQueryCache().findAll({ queryKey })) } }, [origin, queryClient])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.assertActive?.() }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}

export type UpdatePostTagsArgs = {
  assertActive?: (() => void) & { signal: AbortSignal }
  serverId: string

  forumChannelId: string

  threadId: string
  // Tags are a resource of the forum opener message, never of the child thread.
  openerMessageId: string
  previousTags: string[]
  tags?: string[]
  removeTag?: string
}

function resolveNextPostTags(args: UpdatePostTagsArgs, currentTags: string[]): string[] {
  if (args.removeTag) {
    const removed = args.removeTag.trim().toLowerCase()
    return currentTags.filter((tag) => tag !== removed)
  }
  return [...new Set((args.tags ?? []).map((tag) => tag.trim().toLowerCase()).filter(Boolean))]
}

export function useUpdatePostTags() {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient(), source = useCommunityViewSource("forum-tag-command")
  type Intent = UpdatePostTagsArgs & {
    original: ReturnType<typeof origin.begin>["token"]
    view: ReturnType<typeof source.capture>
    resources: Query[]
    optimistic?: OptimisticForumTagHandle | null
    cleanupOptimistic?: () => void
  }
  const currentCommand = useCallback((args: Intent) => {
    const mutations = queryClient.getMutationCache().findAll({ mutationKey: ["community", "forum-tag-command"], exact: true })
    const original = mutations.find((mutation) => mutation.state.variables === args)
    return !!original && !mutations.some((mutation) => {
      const next = mutation.state.variables as Intent | undefined
      return mutation.mutationId > original.mutationId && next?.original.registry === args.original.registry
        && next.serverId === args.serverId && next.forumChannelId === args.forumChannelId
        && next.threadId === args.threadId && next.openerMessageId === args.openerMessageId
    })
  }, [queryClient])
  const native = useMutation<{ tags: string[] }, Error, Intent>({
    mutationKey: ["community", "forum-tag-command"], gcTime: 0,
    onMutate: (args) => {
      const registry = origin.registry
      if (!registry) return
      const signal = args.assertActive?.signal ? AbortSignal.any([args.view.signal, args.assertActive.signal]) : args.view.signal
      const existingThread = registry.collections.channels.get(args.threadId)
      const currentTags = existingThread?.tags ?? args.previousTags
      const tags = resolveNextPostTags(args, currentTags)
      const optimistic = existingThread && existingThread.parentMessageId !== args.openerMessageId
        ? null
        : beginOptimisticForumTagCommand(queryClient, {
            serverId: args.serverId,
            forumChannelId: args.forumChannelId,
            threadId: args.threadId,
            openerMessageId: args.openerMessageId,
            currentTags,
            nextTags: tags,
          })
      const onAbort = () => { optimistic?.rollback() }
      signal.addEventListener("abort", onAbort, { once: true })
      args.optimistic = optimistic
      args.cleanupOptimistic = () => { signal.removeEventListener("abort", onAbort) }
    },
    mutationFn: async (args) => {
      const registry = origin.registry!, assert = () => { origin.assert(args.original); args.view(); args.assertActive?.() }
      const signal = args.assertActive?.signal ? AbortSignal.any([args.view.signal, args.assertActive.signal]) : args.view.signal
      const optimistic = args.optimistic ?? null
      try {
        assert()
        await registry.ready
        assert()
        await registry.collections.channels.preload()
        assert()
        const loadedThread = registry.collections.channels.get(args.threadId)
        const tags = resolveNextPostTags(args, loadedThread?.tags ?? args.previousTags)
        if (loadedThread && loadedThread.parentMessageId !== args.openerMessageId) optimistic?.rollback()
        const resources = new Set(args.resources)
        await queryClient.cancelQueries({ queryKey: communityKeys.forumFeeds(args.forumChannelId), predicate: (query) => resources.has(query) })
        assert()
        const token = beginCommunityCommandRevision(queryClient, args.original)
        const previousArchived = (loadedThread?.tags ?? args.previousTags).includes(FORUM_ARCHIVE_TAG)
        let result = { tags }
        const persist = async () => {
          result = await origin.runWith(
            token,
            (options) =>
              args.removeTag
                ? webSdk.messages.removeTag(args.openerMessageId, args.removeTag, options)
                : webSdk.messages.setTags(args.openerMessageId, tags, options),
            { signal, assertActive: assert },
          )
          assert()
          result = { tags: [...new Set(result.tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))] }
          const child = registry.collections.channels.get(args.threadId)
          const matchesTarget = currentCommand(args) && child?.serverId === args.serverId && child.parentChannelId === args.forumChannelId && child.parentMessageId === args.openerMessageId
          const tagsQuery = queryClient.getQueryCache().find({ queryKey: communityKeys.forumTags(args.forumChannelId), exact: true })
          if (matchesTarget) {
            optimistic?.settle(result.tags, {
              reconcileForumTags: !!tagsQuery && resources.has(tagsQuery),
              reconcilePostCounts: true,
            })
          } else {
            optimistic?.rollback()
          }
          refreshForumPostCounts(queryClient, args.serverId)
          if (matchesTarget
            && await completeCommunityPublication(queryClient, () => publishCommunityForumTags(queryClient, args.threadId, result.tags, { token, signal })) && previousArchived !== result.tags.includes(FORUM_ARCHIVE_TAG)) {
            await reconcileForumSidebarArchiveTag(queryClient, args.serverId, args.threadId, result.tags.includes(FORUM_ARCHIVE_TAG))
            scheduleAccountAttentionReconcile(queryClient)
            assert()
          }
        }
        const transaction = registry.dbClient.createTransaction({ autoCommit: false, mutationFn: persist })
        transaction.mutate(() => { const thread = registry.collections.channels.get(args.threadId); if (thread?.parentMessageId === args.openerMessageId) registry.collections.channels.update(args.threadId, (row) => { row.tags = tags }) })
        try { if (transaction.mutations.length) await transaction.commit(); else await persist() } catch (error) { assert(); throw error }
        assert()
        await queryClient.cancelQueries({ queryKey: communityKeys.forumTags(args.forumChannelId), exact: true, predicate: (query) => resources.has(query) })
        assert()
        for (const query of args.resources) if (queryClient.getQueryCache().find({ queryKey: query.queryKey, exact: true }) === query) void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false }).catch(() => undefined)
        return result
      } catch (error) {
        optimistic?.rollback()
        throw error
      } finally {
        args.cleanupOptimistic?.()
      }
    },
  })
  const capture = useCallback((input: UpdatePostTagsArgs): Intent => { input.assertActive?.(); const view = source.capture(); view(); return { ...input, view, original: origin.begin().token, resources: [communityKeys.channelMessages(input.forumChannelId), communityKeys.forumFeeds(input.forumChannelId), communityKeys.threads(input.forumChannelId), communityKeys.forumTags(input.forumChannelId)].flatMap((queryKey) => queryClient.getQueryCache().findAll({ queryKey })) } }, [origin, queryClient, source])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.view(); args.assertActive?.(); if (!currentCommand(args)) throw new DOMException("Superseded forum tag command", "AbortError") }, [origin, currentCommand])
  return useNativeMutationFacade(native, capture, assertCurrent)
}

export type DeleteForumThreadArgs = {
  assertActive?: (() => void) & { signal: AbortSignal }
  serverId: string

  forumChannelId: string

  threadId: string

  openerMessageId: string
}

function toPostUnit(args: DeleteForumThreadArgs): ForumPostUnitIdentity {
  return {
    serverId: args.serverId,
    forumChannelId: args.forumChannelId,
    childChannelId: args.threadId,
    openerMessageId: args.openerMessageId,
  }
}

function startsWithQueryKey(queryKey: QueryKey, prefix: QueryKey) {
  return prefix.length <= queryKey.length
    && hashKey(queryKey.slice(0, prefix.length)) === hashKey(prefix)
}

function isForumPostUnitQuery(query: Query, unit: ForumPostUnitIdentity) {
  const key = query.queryKey
  const exactKeys: QueryKey[] = [
    communityKeys.server(unit.serverId),
    communityKeys.forumSidebarThreads(unit.serverId),
    communityKeys.message(unit.openerMessageId),
  ]
  return exactKeys.some((candidate) => hashKey(candidate) === hashKey(key)) || [
    communityKeys.channelMessages(unit.forumChannelId),
    communityKeys.forumFeeds(unit.forumChannelId),
    communityKeys.channelMessages(unit.childChannelId),
    communityKeys.conversationEntries(unit.childChannelId),
    communityKeys.pins(unit.childChannelId),
    communityKeys.threads(unit.childChannelId),
  ].some((prefix) => startsWithQueryKey(key, prefix))
}

export function useDeleteForumThread() {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  const source = useCommunityViewSource("forum-post-delete")
  type Intent = DeleteForumThreadArgs & { original: ReturnType<typeof origin.begin>["token"]; view: ReturnType<typeof source.capture>; resources: Query[] }
  const native = useMutation<void, Error, Intent>({
    mutationKey: ["community", "forum-post-delete"], gcTime: 0,
    scope: { id: "community-forum-post-commands" },
    mutationFn: async (args) => {
      const registry = origin.registry, unit = toPostUnit(args)
      const assert = () => { origin.assert(args.original); args.view(); args.assertActive?.() }
      assert()
      await registry?.ready
      assert()
      await registry!.preload()
      assert()
      await queryClient.cancelQueries({ predicate: (query) => args.resources.includes(query) && isForumPostUnitQuery(query, unit) })
      assert()
      const token = beginCommunityCommandRevision(queryClient, args.original)
      const removed = collectChannelScopeIds(queryClient, unit.serverId, unit.childChannelId)
      const persist = async () => {
        assert()
        const controller = new AbortController()
        const assertOwner = () => origin.assertOwner(args.original)
        const subscription = registry!.runtime.lifecycle.subscribe(() => {
          try { assertOwner() } catch { controller.abort() }
        })
        try {
          await webSdk.messages.delete(
            unit.openerMessageId,
            communityRequestOptions(queryClient, token, controller.signal, assertOwner),
          )
          assertOwner()
          try { origin.assert(token) } catch { return }
          let navigationAllowed = true
          try { assert() } catch { navigationAllowed = false }
          await completeCommunityPublication(queryClient, () => applyForumPostUnitClientEffects(queryClient, unit, { proof: { token, signal: controller.signal }, queries: new Set(args.resources), assertView: () => {
            if (!navigationAllowed) throw new DOMException("Retired post navigation", "AbortError")
            args.view.assertOwner()
          } }))
          for (const query of args.resources) if (queryClient.getQueryCache().find({ queryKey: query.queryKey, exact: true }) === query && [communityKeys.channelMessages(args.forumChannelId), communityKeys.threads(args.forumChannelId), communityKeys.forumTags(args.forumChannelId), communityKeys.server(args.serverId)].some((key) => startsWithQueryKey(query.queryKey, key))) void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false }).catch(() => undefined)
        } catch (error) { assertOwner(); throw error }
        finally { subscription.unsubscribe() }
      }
      const transaction = registry!.dbClient.createTransaction({ autoCommit: false, mutationFn: persist })
      transaction.mutate(() => {
        const c = registry!.collections
        for (const row of c.channels.values()) if (removed.has(row.id)) c.channels.delete(row.id)
        for (const row of c.channelMemberships.values()) if (removed.has(row.channelId)) c.channelMemberships.delete(row.id)
        for (const row of c.messages.values()) if (removed.has(row.channelId) || row.id === unit.openerMessageId) c.messages.delete(row.id)
        for (const row of c.readStates.values()) if (removed.has(row.channelId)) c.readStates.delete(row.channelId)
        for (const row of c.attentionScopes.values()) if (removed.has(row.channelId)) c.attentionScopes.delete(row.scopeId)
        for (const row of c.attentionItems.values()) if (row.messageId === unit.openerMessageId || row.childChannelId === unit.childChannelId || row.scopeId && removed.has(row.scopeId)) c.attentionItems.delete(row.id)
        for (const row of c.notificationSettings.values()) if (row.channelId && removed.has(row.channelId)) c.notificationSettings.delete(row.id)
      })
      try { if (transaction.mutations.length) await transaction.commit(); else await persist() } catch (error) { origin.assertOwner(args.original); throw error }
    },
  })
  const capture = useCallback((input: DeleteForumThreadArgs): Intent => { input.assertActive?.(); const view = source.capture(); view(); return { ...input, view, original: origin.begin().token, resources: queryClient.getQueryCache().findAll() } }, [origin, queryClient, source])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.view(); args.assertActive?.() }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}

"use client"

import * as i18n from "#paraglide/messages"
import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"

import { useCallback } from "react"
import { useMutation, useQueryClient, type Query } from "@tanstack/react-query"
import { toast } from "sonner"
import { webSdk } from "@/lib/alook-sdk"
import { useCommunityMutationOrigin } from "../community-origin"
import { communityKeys } from "@/lib/query-keys"
import { isAbortError } from "@/lib/errors"
import { toastApiError } from "@/lib/api/client"
import type { MarkMessageArgs, PinMessageArgs, UnmarkMessageArgs } from "./message-command-inputs"
import type { Marked } from "@/lib/community/models/inbox"

function current(assert?: ActiveViewGuard) { try { assert?.(); return true } catch { return false } }

function usePinCommand(action: "pin" | "unpin") {
  const origin = useCommunityMutationOrigin(), client = useQueryClient()
  type Intent = PinMessageArgs & { original: ReturnType<typeof origin.begin>["token"]; resource: Query | undefined }
  const native = useMutation<void, Error, Intent>({
    mutationKey: ["community", "pin-command", action], scope: { id: "community-pin-commands" }, gcTime: 0,
    mutationFn: async ({ channelId, messageId, original, resource, assertActive }) => {
      const assert = () => { origin.assert(original); assertActive?.() }
      assert()
      const key = communityKeys.pins(channelId)
      if (resource && client.getQueryCache().find({ queryKey: key, exact: true }) === resource) await client.cancelQueries({ queryKey: key, exact: true })
      assert()
      const baseline = resource?.state.dataUpdateCount
      await origin.runWith(
        original, (o) => webSdk.channels.setPin(channelId, messageId, action === "pin", o),
        { signal: assertActive?.signal, assertActive },
      )
      assert()
      if (resource && client.getQueryCache().find({ queryKey: key, exact: true }) === resource) {
        if (resource.state.dataUpdateCount === baseline) {
          client.setQueryData<{ pins: Array<{ id: string }> }>(key, (data) => {
            if (!data) return data
            const rest = data.pins.filter((row) => row.id !== messageId)
            return { pins: action === "pin" ? [{ id: messageId }, ...rest] : rest }
          })
        }
        void client.invalidateQueries({ queryKey: key, exact: true }, { cancelRefetch: false }).catch(() => undefined)
      }
    },
  })
  const capture = useCallback((input: PinMessageArgs): Intent => { input.assertActive?.(); return { ...input, original: origin.begin().token, resource: client.getQueryCache().find({ queryKey: communityKeys.pins(input.channelId), exact: true }) } }, [origin, client])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.assertActive?.() }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}
export function usePinMessage() { return usePinCommand("pin") }
export function useUnpinMessage() { return usePinCommand("unpin") }

function useMarkCommand<T extends { messageId: string; channelId?: string; assertActive?: ActiveViewGuard }>(marked: boolean) {
  const origin = useCommunityMutationOrigin(), client = useQueryClient()
  type Intent = T & { original: ReturnType<typeof origin.begin>["token"]; resources: Array<Query> }
  const native = useMutation<void, Error, Intent>({
    mutationKey: ["community", "mark-command", marked], scope: { id: "community-mark-commands" }, gcTime: 0,
    mutationFn: async ({ messageId, channelId, original, resources, assertActive }) => {
      const assert = () => { origin.assert(original); assertActive?.() }
      assert()
      const key = communityKeys.messageMarked(messageId)
      const resource = resources.find((query) => query.queryKey.length === key.length && key.every((part, index) => Object.is(part, query.queryKey[index])))
      if (resource && client.getQueryCache().find({ queryKey: key, exact: true }) === resource) await client.cancelQueries({ queryKey: key, exact: true })
      assert()
      const baseline = resource?.state.dataUpdateCount
      await origin.runWith(
        original, (o) => webSdk.messages.setMark(messageId, marked, channelId, o),
        { signal: assertActive?.signal, assertActive },
      )
      assert()
      if (resource && client.getQueryCache().find({ queryKey: key, exact: true }) === resource) await client.cancelQueries({ queryKey: key, exact: true })
      assert()
      await origin.registry!.retireAuxiliaryDisk([{ kind: "message-marked", id: messageId }]).catch(cause => console.error("Personal Marked cache retirement failed", cause))
      assert()
      const auxiliaryReadEpoch = await origin.registry!.captureAuxiliaryReadEpoch()
      assert()
      const listKey = communityKeys.inboxMarked()
      const list = resources.find(query => query.queryKey.length === listKey.length && listKey.every((part, index) => Object.is(part, query.queryKey[index])))
      if (list && client.getQueryCache().find({ queryKey: listKey, exact: true }) === list) {
        await client.cancelQueries({ queryKey: listKey, exact: true })
        assert()
        if (client.getQueryCache().find({ queryKey: listKey, exact: true }) === list) {
          const data = list.state.data as { marked: Array<Omit<Marked, "m"> & { m: Pick<Marked["m"], "id"> }> } | undefined
          if (data) {
            const remaining = marked ? data.marked : data.marked.filter(row => row.m.id !== messageId)
            if (marked && data.marked.length === 0 || !marked && data.marked.length > 0 && remaining.length === 0) void client.resetQueries({ queryKey: listKey, exact: true }).catch(() => undefined)
            else if (!marked) client.setQueryData(listKey, { ...data, marked: remaining })
          }
        }
      }
      if (resource && client.getQueryCache().find({ queryKey: key, exact: true }) === resource && resource.state.dataUpdateCount === baseline) {
        const previous = resource.state.data as { scopeRef?: { channelId: string; serverId?: string | null; parentChannelId?: string | null } } | undefined
        const scopeRef = previous?.scopeRef ?? (channelId ? { channelId } : undefined)
        client.setQueryData(key, { marked, ...(scopeRef ? { scopeRef } : {}), observed: false, ...(auxiliaryReadEpoch ? { auxiliaryReadEpoch } : {}) })
      }
      for (const query of resources) if (client.getQueryCache().find({ queryKey: query.queryKey, exact: true }) === query) void client.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false }).catch(() => undefined)
    },
    onError: (error, args) => {
      if (isAbortError(error)) return
      try { origin.assert(args.original); args.assertActive?.() } catch { return }
      toastApiError(
        error,
        marked ? i18n.community_messages_toast_mark_failed() : i18n.community_messages_toast_unmark_failed(),
        () => {
          origin.assert(args.original)
          args.assertActive?.()
        },
      )
    },
  })
  const capture = useCallback((input: T): Intent => { input.assertActive?.(); return { ...input, original: origin.begin().token, resources: [communityKeys.messageMarked(input.messageId), communityKeys.inboxMarked()].flatMap((key) => { const query = client.getQueryCache().find({ queryKey: key, exact: true }); return query ? [query] : [] }) } }, [origin, client])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.assertActive?.() }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}
export function useMarkMessage() { return useMarkCommand<MarkMessageArgs>(true) }
export function useUnmarkMessage() { return useMarkCommand<UnmarkMessageArgs>(false) }
export function useToggleMark() {
  const client = useQueryClient()
  const { mutate: markMutate } = useMarkMessage()
  const { mutate: unmarkMutate } = useUnmarkMessage()
  return useCallback((channelId: string, messageId: string, assertActive?: ActiveViewGuard) => {
    assertActive?.()
    const pending = client.getMutationCache().findAll({ mutationKey: ["community", "mark-command"], status: "pending", predicate: (mutation) => (mutation.state.variables as { messageId: string }).messageId === messageId }).at(-1)
    const marked = pending ? pending.options.mutationKey?.[2] === true : client.getQueryData<{ marked: boolean }>(communityKeys.messageMarked(messageId))?.marked ?? false
    if (marked) {
      unmarkMutate(
        { messageId, assertActive },
        { onSuccess: () => { if (current(assertActive)) toast(i18n.community_messages_toast_unmarked()) } },
      )
    } else {
      markMutate(
        { channelId, messageId, assertActive },
        { onSuccess: () => { if (current(assertActive)) toast(i18n.community_messages_toast_marked()) } },
      )
    }
  }, [client, markMutate, unmarkMutate])
}

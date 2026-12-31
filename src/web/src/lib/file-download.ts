"use client"

import { community_messages_transfer_downloading } from "#paraglide/messages/community_messages_transfer_downloading"
import {
  community_messages_transfer_save_file_error,
} from "#paraglide/messages/community_messages_transfer_save_file_error"
import { isMobile, isTauri } from "@alook/shared"
import { canonicalMediaAttachmentUrl } from "@alook/shared/constants/community"
import { useCallback } from "react"
import { useApplicationViewSource } from "@/hooks/use-application-view-source"
import { QueryObserver, queryOptions, useQuery, CancelledError, type QueryKey } from "@tanstack/react-query"
import { applicationKey, captureApplicationOwner, assertApplicationOwner, invalidateApplicationAuthentication, type ApplicationOwner } from "./application-owner"
import { downloadUrl, fileSaveMessage, type FileSaveResult } from "./file-save"
import { isAbortError, UnauthorizedError } from "./errors"
import { probeMobileTransferCapabilities } from "./transfer/capabilities"

type FileDownloadTarget = { name: string; url: string }
export type FileDownloadState = { status: "idle" } | { status: "downloading" } | FileSaveResult
const idle: FileDownloadState = { status: "idle" }

export function fileDownloadKey(owner: ApplicationOwner, target: FileDownloadTarget) {
  return applicationKey(owner, "file-download", canonicalMediaAttachmentUrl(target.url), target.name)
}
export function readFileDownloadState(owner: ApplicationOwner, key: QueryKey): FileDownloadState {
  const query = owner.queryClient.getQueryState<FileSaveResult>(key)
  return query?.fetchStatus === "fetching" ? { status: "downloading" } : query?.data ?? idle
}
export function fileDownloadStatusText(state: FileDownloadState): string | null {
  if (state.status === "downloading") return community_messages_transfer_downloading()
  return state.status === "idle" ? null : fileSaveMessage(state)
}
function downloadOptions(owner: ApplicationOwner, target: FileDownloadTarget) {
  const url = canonicalMediaAttachmentUrl(target.url)
  return queryOptions({
    queryKey: fileDownloadKey(owner, target),
    staleTime: 0,
    gcTime: 60_000,
    retry: false,
    queryFn: async ({ signal }) => {
      const token = captureApplicationOwner(owner)
      const assertActive = () => assertApplicationOwner(token, signal)
      assertActive()
      try {
        const mobileAction = isTauri() && isMobile() && (await probeMobileTransferCapabilities()).nativeMobileTransfer
          ? ("save_to_files" as const)
          : undefined
        assertActive()
        const receipt = await downloadUrl(url, target.name, {
          signal,
          assertActive,
          authenticationAccount: owner.userId,
          onUnauthorized: () => invalidateApplicationAuthentication(token, signal),
          ...(mobileAction ? { mobileAction } : {}),
        })
        assertActive()
        return receipt
      } catch (error) {
        if (error instanceof UnauthorizedError) throw error
        assertActive()
        throw error
      }
    },
  })
}

export async function cancelFileDownload(owner: ApplicationOwner, key: QueryKey): Promise<void> {
  const token = captureApplicationOwner(owner), qc = owner.queryClient
  assertApplicationOwner(token)
  const original = qc.getQueryCache().find({ queryKey: key, exact: true })
  await qc.cancelQueries({ queryKey: key, exact: true })
  assertApplicationOwner(token)
  if (original && qc.getQueryCache().find({ queryKey: key, exact: true }) === original) qc.setQueryData(key, { status: "cancelled" })
}

export async function startFileDownload(owner: ApplicationOwner, target: FileDownloadTarget, signal?: AbortSignal): Promise<FileSaveResult> {
  const token = captureApplicationOwner(owner)
  assertApplicationOwner(token, signal)
  const options = downloadOptions(owner, target)
  const observer = new QueryObserver(owner.queryClient, { ...options, enabled: false })
  const unsubscribe = observer.subscribe(() => undefined)
  let released = false
  const release = () => { if (released) return; released = true; unsubscribe() }
  signal?.addEventListener("abort", release, { once: true })
  try {
    assertApplicationOwner(token, signal)
    const receipt = await owner.queryClient.query({ ...options, select: undefined })
    assertApplicationOwner(token, signal)
    return receipt
  } catch (error) {
    if (error instanceof UnauthorizedError) throw error
    if (error instanceof CancelledError || isAbortError(error) || signal?.aborted) return { status: "cancelled" }
    throw error
  } finally {
    signal?.removeEventListener("abort", release)
    release()
  }
}

export function useFileDownload(target: FileDownloadTarget) {
  const canonicalUrl = canonicalMediaAttachmentUrl(target.url)
  const view = useApplicationViewSource(JSON.stringify(["file-download", canonicalUrl, target.name]))
  const { owner } = view
  const query = useQuery({ ...downloadOptions(owner, target), enabled: false }, owner.queryClient)
  const state: FileDownloadState = query.isFetching ? { status: "downloading" } : query.data ?? idle
  const start = useCallback(async (onComplete?: (receipt: FileSaveResult) => void) => {
    try {
      const original = view.capture()
      original.assert()
      const receipt = await startFileDownload(owner, target, original.signal)
      original.assert()
      onComplete?.(receipt)
      return receipt
    } catch (error) {
      return isAbortError(error) || error instanceof CancelledError || error instanceof UnauthorizedError
        ? { status: "cancelled" } as FileSaveResult
        : { status: "error", message: community_messages_transfer_save_file_error() } as FileSaveResult
    }
  }, [view, owner, target])
  const cancel = useCallback(() => { void cancelFileDownload(owner, fileDownloadKey(owner, target)).catch(() => undefined) }, [owner, target])
  return { state, start, cancel }
}
export function resetFileDownloadsForTest(owner: ApplicationOwner): void {
  void owner.queryClient.cancelQueries({ queryKey: applicationKey(owner, "file-download") })
  owner.queryClient.removeQueries({ queryKey: applicationKey(owner, "file-download") })
}

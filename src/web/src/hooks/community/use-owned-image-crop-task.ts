"use client"

import * as m from "#paraglide/messages"
import { useCallback, useLayoutEffect, useMemo } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { toast } from "sonner"
import type { useCommunityViewSource } from "./use-community-view-source"
import { acquireIconCropSource, type IconCropSource } from "@/lib/community/media/image-crop"

type ViewSource = ReturnType<typeof useCommunityViewSource>
type OwnedImageCropGuard = ReturnType<ViewSource["capture"]>["ownerGuard"]

type CropTask = IconCropSource & {
  guard: OwnedImageCropGuard
}

export function useOwnedImageCropTask({
  source,
  onCommit,
}: {
  source: ViewSource
  onCommit: (file: File, assertActive: OwnedImageCropGuard) => void
}) {
  const cropTaskAtom = useCreateAtom<CropTask | null>(null)
  const [pendingTask, setPendingTask] = useAtom(cropTaskAtom)

  const finishTask = useCallback((task: CropTask) => {
    task.release()
    setPendingTask((current) => (current === task ? null : current))
  }, [setPendingTask])

  useLayoutEffect(() => {
    if (!pendingTask) return
    const task = pendingTask
    const retire = () => finishTask(task)
    if (task.guard.signal.aborted) retire()
    else task.guard.signal.addEventListener("abort", retire, { once: true })
    return () => {
      task.guard.signal.removeEventListener("abort", retire)
    }
  }, [finishTask, pendingTask])

  useLayoutEffect(() => () => {
    cropTaskAtom.get()?.release()
  }, [cropTaskAtom])

  const selectFile = useCallback((file: File) => {
    const captured = source.tryCapture()
    if (!captured) {
      toast(m.community_settings_image_upload_unavailable())
      return
    }
    const check = acquireIconCropSource(file)
    if (!check.ok) {
      toast(check.error)
      return
    }
    cropTaskAtom.get()?.release()
    setPendingTask({ ...check.source, guard: captured.ownerGuard })
  }, [cropTaskAtom, setPendingTask, source])

  const dialogProps = useMemo(() => {
    if (!pendingTask) return null
    return {
      imageSrc: pendingTask.src,
      originalFileName: pendingTask.fileName,
      onCropped: (file: File) => {
        const task = pendingTask
        if (cropTaskAtom.get() !== task) {
          task.release()
          return
        }
        if (!task.guard.isOwnerCurrent()) {
          finishTask(task)
          return
        }
        onCommit(file, task.guard)
        finishTask(task)
      },
      onCancel: () => {
        finishTask(pendingTask)
      },
    }
  }, [cropTaskAtom, finishTask, onCommit, pendingTask])

  return useMemo(() => ({ selectFile, dialogProps }), [dialogProps, selectFile])
}

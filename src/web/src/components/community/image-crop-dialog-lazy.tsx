"use client"

import { errors_lazy_target_image_cropper } from "#paraglide/messages/errors_lazy_target_image_cropper"
import * as m from "#paraglide/messages"
import type { ComponentProps } from "react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { reportClientError } from "@/lib/client-errors"
import { LoadingOverlay, overlayLoad } from "@/lib/overlay-load"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import type { ImageCropDialog } from "./image-crop-dialog"

export const imageCropDialogLazy = createPreloadableLazy(
  () => import("./image-crop-dialog").then((mod) => mod.ImageCropDialog),
  undefined,
  { stage: "image cropper", displayLabel: errors_lazy_target_image_cropper },
)

function ImageCropDialogLoading({ onCancel }: { onCancel: () => void }) {
  const label = m.community_settings_image_crop_loading_label()
  return (
    <LoadingOverlay dismiss={onCancel} title={label}>
      <div className="flex flex-col gap-4 p-3">
        <div role="status" aria-label={label} aria-busy="true">
          <Skeleton className="h-80 w-full rounded-md" />
        </div>
        <div className="flex justify-end">
          <Button variant="ghost" onClick={onCancel}>{m.common_action_cancel()}</Button>
        </div>
      </div>
    </LoadingOverlay>
  )
}

export function LazyImageCropDialog(props: ComponentProps<typeof ImageCropDialog>) {
  const Component = imageCropDialogLazy.Component
  return (
    <Component
      loadControl={{
        ...overlayLoad(props.onCancel),
        fallback: <ImageCropDialogLoading onCancel={props.onCancel} />,
      }}
      {...props}
    />
  )
}

export function preloadImageCropDialog(): void {
  void imageCropDialogLazy.preload().catch((error) => {
    reportClientError(error, {
      kind: "chunk_load",
      boundary: "image_crop_dialog_preload",
    })
  })
}

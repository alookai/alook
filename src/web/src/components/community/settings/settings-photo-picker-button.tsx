"use client"

import { useRef, type ChangeEvent } from "react"
import { Camera } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { preloadImageCropDialog } from "../image-crop-dialog-lazy"

const IMAGE_PICKER_ACCEPT = "image/png,image/jpeg,image/webp"

const PICKER_BUTTON_CLASS = cn(
  "flex min-h-8 items-center gap-2 rounded-full border border-border/50 px-3",
  "text-xs font-medium text-muted-foreground transition-colors",
  "hover:bg-accent hover:text-foreground",
  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
)

export function SettingsPhotoPickerButton({
  label,
  onSelectFile,
}: {
  label: string
  onSelectFile?: (file: File) => void
}) {
  const fileInputRef = useRef<HTMLInputElement>(null)

  const handleClick = () => {
    if (!onSelectFile) return
    preloadImageCropDialog()
    fileInputRef.current?.click()
  }

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (file) onSelectFile?.(file)
  }

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept={IMAGE_PICKER_ACCEPT}
        className="hidden"
        onChange={handleChange}
      />
      <Button
        variant="ghost"
        size="sm"
        type="button"
        onClick={handleClick}
        className={PICKER_BUTTON_CLASS}
      >
        <Camera className="size-3.5" /> {label}
      </Button>
    </>
  )
}

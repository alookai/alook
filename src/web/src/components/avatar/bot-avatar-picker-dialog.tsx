"use client";

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useEffect, useRef } from "react";
import { common_action_done } from "#paraglide/messages/common_action_done";
import { common_bot_avatar_choose_aria } from "#paraglide/messages/common_bot_avatar_choose_aria";
import { community_bots_avatar_change_photo } from "#paraglide/messages/community_bots_avatar_change_photo";
import { community_bots_avatar_dialog_title } from "#paraglide/messages/community_bots_avatar_dialog_title";
import { community_bots_avatar_shuffle } from "#paraglide/messages/community_bots_avatar_shuffle";
import { community_bots_avatar_tab_photo } from "#paraglide/messages/community_bots_avatar_tab_photo";
import { community_bots_avatar_upload_photo } from "#paraglide/messages/community_bots_avatar_upload_photo";
import { tools_agents_md_mode_generate } from "#paraglide/messages/tools_agents_md_mode_generate";
import { Camera, Shuffle } from "@/components/icons/lucide";
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { acquireIconCropSource, type IconCropSource } from "@/lib/community/media/image-crop";
import {
  LazyImageCropDialog,
  preloadImageCropDialog,
} from "@/components/community/image-crop-dialog-lazy";
import { toast } from "sonner";
import { type AvatarDraft } from "@/lib/avatar/model";
import { GeneratedAvatar } from "./generated-avatar";
import { useIsMobile } from "@/hooks/use-mobile";
import { useAvatarDraftPicker, type AvatarPickerTab } from "./use-avatar-draft-picker";
import { tid } from "@/lib/community/testids";

interface BotAvatarPickerDialogProps {
  image: string | null;
  onChange: (draft: AvatarDraft) => void;
}

/**
 * Dual-mode generated or photo bot avatar picker. Generated choices persist as `avatar:beam:{seed}`.
 */
export function BotAvatarPickerDialog({ image, onChange }: BotAvatarPickerDialogProps) {
  const isMobile = useIsMobile();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cropSource = useCreateAtom<IconCropSource | null>(null)
  const [pendingCropSrc, setPendingCropSrc] = useAtom(cropSource)
  useEffect(() => () => {
    const task = cropSource.get()
    task?.release()
    setPendingCropSrc((current) => current === task ? null : current)
  }, [cropSource, setPendingCropSrc]);
  const picker = useAvatarDraftPicker(image, onChange);

  const pickPhoto = () => {
    preloadImageCropDialog();
    fileInputRef.current?.click();
  };
  const onFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const check = acquireIconCropSource(file);
    if (!check.ok) {
      toast.error(check.error);
      return;
    }
    cropSource.get()?.release();
    setPendingCropSrc(check.source);
  };

  const triggerPreview = picker.activeKind === "photo" ? picker.photoDraft?.previewUrl : null;

  const cancelCrop = () => {
    pendingCropSrc?.release()
    setPendingCropSrc((current) => current === pendingCropSrc ? null : current)
  }
  return (
    <>
      <Dialog open={picker.open} onOpenChange={picker.onOpenChange}>
        <div className="flex justify-center">
          <DialogTrigger
            render={
              <button
                type="button"
                aria-label={common_bot_avatar_choose_aria()}
                data-testid={tid.botAvatarPickerTrigger}
                className="rounded-full bg-background p-2 shadow-sm border border-border hover:border-primary/40 transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            }
          >
            {triggerPreview ? (
              <img src={triggerPreview} alt="" className="size-20 rounded-full object-cover" />
            ) : (
              <span className="block size-20 overflow-hidden rounded-full">
                <GeneratedAvatar seed={picker.seed} size={80} className="size-full" />
              </span>
            )}
          </DialogTrigger>
        </div>

        <DialogContent
          data-own-padding={isMobile ? undefined : ""}
          className={
            isMobile
              ? "top-auto left-0 translate-x-0 translate-y-0 bottom-0 flex max-h-[85%] w-full max-w-full flex-col overflow-hidden rounded-t-xl rounded-b-none p-0 sm:max-w-full"
              : "flex flex-col overflow-hidden p-0 sm:max-w-120"
          }
        >
          <ScrollArea
            className="flex min-h-0 flex-1 flex-col"
            viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
            contentClassName="flex flex-col gap-4 p-4"
          >
          <DialogHeader>
            <DialogTitle>{community_bots_avatar_dialog_title()}</DialogTitle>
          </DialogHeader>
          <Tabs
            value={picker.tab}
            onValueChange={(v) => {
              picker.selectTab(v as AvatarPickerTab);
            }}
          >
            <TabsList className="mx-auto">
              <TabsTrigger value="generate">{tools_agents_md_mode_generate()}</TabsTrigger>
              <TabsTrigger value="photo">{community_bots_avatar_tab_photo()}</TabsTrigger>
            </TabsList>
            <TabsContent value="generate">
              <div className="flex flex-col items-center gap-3 py-6">
                <span className="block size-32 overflow-hidden rounded-full">
                  <GeneratedAvatar seed={picker.seed} size={128} className="size-full" />
                </span>
                <Button type="button" variant="secondary" size="sm" onClick={picker.shuffle}>
                  <Shuffle className="size-3.5" />
                  {community_bots_avatar_shuffle()}
                </Button>
              </div>
            </TabsContent>
            <TabsContent value="photo">
              <div className="flex flex-col items-center gap-3 py-6">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="hidden"
                  onChange={onFileChange}
                />
                <button
                  type="button"
                  onClick={pickPhoto}
                  className="grid size-32 place-items-center overflow-hidden rounded-full border-2 border-dashed border-input text-muted-foreground hover:border-primary hover:text-foreground"
                >
                  {picker.photoDraft ? (
                    <img src={picker.photoDraft.previewUrl} alt="" className="size-full object-cover" />
                  ) : (
                    <Camera className="size-8" />
                  )}
                </button>
                <Button type="button" variant="secondary" size="sm" onClick={pickPhoto}>
                  {picker.photoDraft
                    ? community_bots_avatar_change_photo()
                    : community_bots_avatar_upload_photo()}
                </Button>
              </div>
            </TabsContent>
          </Tabs>
          {isMobile && (
            <Button
              type="button"
              size="lg"
              onClick={picker.close}
              className="w-full rounded-xl"
            >
              {common_action_done()}
            </Button>
          )}
          </ScrollArea>
        </DialogContent>
      </Dialog>
      {pendingCropSrc && (
        <LazyImageCropDialog
          imageSrc={pendingCropSrc.src}
          originalFileName={pendingCropSrc.fileName}
          maskShape="circle"
          onCropped={(file) => {
            if (cropSource.get() !== pendingCropSrc) { pendingCropSrc.release(); return; }
            const previewUrl = URL.createObjectURL(file);
            picker.selectPhoto({ file, previewUrl });
            pendingCropSrc.release();
            setPendingCropSrc((current) => current === pendingCropSrc ? null : current);
          }}
          onCancel={cancelCrop}
        />
      )}
    </>
  );
}

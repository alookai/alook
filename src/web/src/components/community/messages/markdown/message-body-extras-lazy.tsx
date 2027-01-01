"use client"

import { errors_lazy_target_interactive_preview } from "#paraglide/messages/errors_lazy_target_interactive_preview"
import { errors_lazy_target_invite_card } from "#paraglide/messages/errors_lazy_target_invite_card"
import { errors_lazy_target_web_preview } from "#paraglide/messages/errors_lazy_target_web_preview"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const loadMessageBodyExtrasBundle = () => import("./message-body-extras-bundle")

const htmlAttachmentPreviewLazy = createPreloadableLazy(
  () => loadMessageBodyExtrasBundle().then((m) => m.HtmlAttachmentPreview),
  undefined,
  { stage: "web preview", displayLabel: errors_lazy_target_web_preview },
)

const genUiAttachmentPreviewLazy = createPreloadableLazy(
  () => loadMessageBodyExtrasBundle().then((m) => m.GenUiAttachmentPreview),
  undefined,
  { stage: "interactive preview", displayLabel: errors_lazy_target_interactive_preview },
)

const communityInviteCardLazy = createPreloadableLazy(
  () => loadMessageBodyExtrasBundle().then((m) => m.CommunityInviteCard),
  undefined,
  { stage: "invite card", displayLabel: errors_lazy_target_invite_card },
)

export const LazyHtmlAttachmentPreview = htmlAttachmentPreviewLazy.Component
export const LazyGenUiAttachmentPreview = genUiAttachmentPreviewLazy.Component
export const LazyCommunityInviteCard = communityInviteCardLazy.Component

export function preloadMessageBodyExtras(): Promise<void> {
  return Promise.all([
    htmlAttachmentPreviewLazy.preload(),
    genUiAttachmentPreviewLazy.preload(),
    communityInviteCardLazy.preload(),
  ]).then(() => undefined, () => undefined)
}

"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const loadMessageBodyExtrasBundle = () => import("./message-body-extras-bundle")

const htmlAttachmentPreviewLazy = createPreloadableLazy(
  () => loadMessageBodyExtrasBundle().then((m) => m.HtmlAttachmentPreview),
  undefined,
  { label: "web preview" },
)

const genUiAttachmentPreviewLazy = createPreloadableLazy(
  () => loadMessageBodyExtrasBundle().then((m) => m.GenUiAttachmentPreview),
  undefined,
  { label: "interactive preview" },
)

const communityInviteCardLazy = createPreloadableLazy(
  () => loadMessageBodyExtrasBundle().then((m) => m.CommunityInviteCard),
  undefined,
  { label: "invite card", silent: true },
)

const messageBlockFullscreenModalLazy = createPreloadableLazy(
  () => loadMessageBodyExtrasBundle().then((m) => m.MessageBlockFullscreenModal),
  undefined,
  { label: "diagram viewer", silent: true },
)

export const LazyHtmlAttachmentPreview = htmlAttachmentPreviewLazy.Component
export const LazyGenUiAttachmentPreview = genUiAttachmentPreviewLazy.Component
export const LazyCommunityInviteCard = communityInviteCardLazy.Component
export const LazyMessageBlockFullscreenModal = messageBlockFullscreenModalLazy.Component

export function preloadMessageBodyExtras(): Promise<void> {
  return Promise.all([
    htmlAttachmentPreviewLazy.preload(),
    genUiAttachmentPreviewLazy.preload(),
    communityInviteCardLazy.preload(),
    messageBlockFullscreenModalLazy.preload(),
  ]).then(() => undefined, () => undefined)
}

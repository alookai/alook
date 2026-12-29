import { useState } from "react"
import { beforeAll, describe, expect, it, vi } from "vitest"
import type { ForwardedMessageEmbed } from "@alook/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { fireEvent, render, waitFor } from "@/test/react-dom-harness"
import {
  ApplicationOwnerProvider,
  createApplicationOwner,
  retireApplicationOwner,
} from "@/lib/application-owner"
import type { AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import { tid } from "@/lib/community/testids"
import type { ForwardedMessagesPreviewTarget } from "@/stores/community"
import { preloadOpenArtifactSheet } from "../messages/media/open-artifact-lazy"
import { preloadMessageRichBlocks } from "../messages/message-rich-blocks-lazy"
import "../messages/forwarded-messages-sheet"
import { ShellFrameOverlays } from "./shell-frame-overlays"

beforeAll(async () => {
  await Promise.all([preloadMessageRichBlocks(), preloadOpenArtifactSheet()])
})

vi.mock("@/lib/community-db/projections", () => ({
  useOptionalCommunityDbRegistry: () => null,
  useCanonicalCommunityIdentity: () => undefined,
  useCanonicalProfileLookup: () => () => false,
}))

vi.mock("./quick-switcher-dialog", () => ({
  QuickSwitcherDialog: () => null,
}))

vi.mock("../settings/user-settings", () => ({
  UserSettings: () => null,
}))

vi.mock("../image-crop-dialog", () => ({
  ImageCropDialog: () => null,
}))

vi.mock("./media-overlays-bundle", async () => {
  const { ForwardedMessagesSheet } = await vi.importActual<typeof import("../messages/forwarded-messages-sheet")>(
    "../messages/forwarded-messages-sheet",
  )
  return {
    ForwardedMessagesSheet,
    ImageLightbox: () => null,
    AttachmentPreviewSheet: () => null,
  }
})

vi.mock("../social/profile-card", () => ({
  ProfileCard: () => null,
}))

vi.mock("@/components/community/pages/alook-doc-sheet-lazy", () => ({
  LazyAlookDocSheetSurface: () => <div data-testid="mock-doc-surface">Doc content</div>,
  preloadAlookDocSheetSurface: vi.fn(async () => undefined),
  isAlookDocSheetSurfaceLoaded: () => true,
}))

const DOC_PAGE: AlookPageOpenTarget = {
  kind: "alook_page",
  id: "pg_esc_1",
  type: "docs",
  title: "Escape Stacking Spec",
  sourceMessageId: "msg_fwd_esc_1",
}

const FORWARDED_CARD: ForwardedMessageEmbed = {
  kind: "forwarded_message",
  sourceKind: "channel",
  sourceLabel: "#specs",
  items: [
    {
      authorId: "u-alice",
      authorName: "Alice",
      content: "Please review this spec.",
      createdAt: "2026-12-16T00:00:00.000Z",
      pages: [{ kind: "alook_page", id: DOC_PAGE.id, type: DOC_PAGE.type, title: DOC_PAGE.title }],
    },
  ],
}

function DualSheetEscapeHarness() {
  const [forwardedPreview, setForwardedPreview] = useState<ForwardedMessagesPreviewTarget | null>({
    messageId: "msg_fwd_esc_1",
    card: FORWARDED_CARD,
  })
  const [activePage, setActivePage] = useState<AlookPageOpenTarget | null>(null)

  const controller = {
    currentUser: { id: "self" },
    profile: null,
    closeProfile: vi.fn(),
    profileMessage: vi.fn(),
    canMessage: true,
    updateOwnStatus: vi.fn(),
    openOwnerProfile: vi.fn(),
    preview: null,
    closePreview: vi.fn(),
    attachmentPreview: null,
    onAttachmentPreviewOpenChange: vi.fn(),
    forwardedPreview,
    onForwardedPreviewOpenChange: (open: boolean) => {
      if (!open) setForwardedPreview(null)
    },
    activePage,
    onActivePageOpenChange: (open: boolean) => {
      if (!open) setActivePage(null)
    },
    openProfile: vi.fn(),
    previewImage: vi.fn(),
    previewAttachment: vi.fn(),
    openPage: setActivePage,
    editingProfile: false,
    onUserSettingsOpenChange: vi.fn(),
    userSettingsProps: { onClose: vi.fn(), userId: "self", userName: "Self" },
    pendingAvatarCrop: null,
  } as never

  return <ShellFrameOverlays controller={controller} breakpoint="desktop" />
}

describe("ShellFrameOverlays stacked Escape dismissal", () => {
  it("closes only OpenArtifactSheet on first Escape while keeping ForwardedMessagesSheet open, then closes ForwardedMessagesSheet on second Escape", async () => {
    const owner = createApplicationOwner("test-shell-overlays-escape")
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const view = render(
      <QueryClientProvider client={queryClient}>
        <ApplicationOwnerProvider owner={owner}>
          <DualSheetEscapeHarness />
        </ApplicationOwnerProvider>
      </QueryClientProvider>,
    )
    try {
      await waitFor(() => {
        expect(document.querySelector(`[data-testid="${tid.forwardMessagesSheet}"]`)).not.toBeNull()
      })

      const pageCard = document.querySelector<HTMLButtonElement>(
        `[data-testid="community-open-artifact-card-${DOC_PAGE.id}"]`,
      )
      expect(pageCard).not.toBeNull()
      fireEvent.click(pageCard!)

      await waitFor(() => {
        expect(document.querySelector('[data-testid="mock-doc-surface"]')).not.toBeNull()
      })
      expect(document.querySelector(`[data-testid="${tid.forwardMessagesSheet}"]`)).not.toBeNull()

      fireEvent.keyDown(document, { key: "Escape" })

      await waitFor(() => {
        expect(document.querySelector('[data-testid="mock-doc-surface"]')).toBeNull()
      })
      expect(document.querySelector(`[data-testid="${tid.forwardMessagesSheet}"]`)).not.toBeNull()

      fireEvent.keyDown(document, { key: "Escape" })

      await waitFor(() => {
        expect(document.querySelector(`[data-testid="${tid.forwardMessagesSheet}"]`)).toBeNull()
      })
    } finally {
      view.unmount()
      queryClient.clear()
      retireApplicationOwner(owner)
    }
  })
})

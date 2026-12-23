import { describe, expect, it } from "vitest"
import { tid } from "./testids"

describe("community QA selectors", () => {
  it("exposes the current Web version in settings", () => {
    expect(tid.settingsWebVersion).toBe("community-settings-web-version")
  })

  it("exposes the account-deletion journey from the canonical registry", () => {
    expect(tid.accountDeletionOpen).toBe("community-account-deletion-open")
    expect(tid.accountDeletionFlow).toBe("community-account-deletion-flow")
    expect(tid.accountDeletionSendCode).toBe("community-account-deletion-send-code")
    expect(tid.accountDeletionOtp).toBe("community-account-deletion-otp")
    expect(tid.accountDeletionSubmit).toBe("community-account-deletion-submit")
    expect(tid.accountDeletionComplete).toBe("community-account-deletion-complete")
  })

  it("exposes the global reconnect overlay independently from its Retry action", () => {
    expect(tid.wsReconnectOverlay).toBe("community-ws-reconnect-overlay")
    expect(tid.wsRetry).toBe("community-ws-retry")
  })

  it("exposes unified 3-surface onboarding selectors from the canonical registry", () => {
    expect(tid.webDesktopDownloadDialog).toBe("community-web-desktop-download-dialog")
    expect(tid.webDesktopDownloadPrimary).toBe("community-web-desktop-download-primary")
    expect(tid.webDesktopDownloadContinue).toBe("community-web-desktop-download-continue")
    expect(tid.webDesktopDownloadUseTerminal).toBe("community-web-desktop-download-use-terminal")
    expect(tid.webDesktopDownloadAllPlatforms).toBe("community-web-desktop-download-all-platforms")
    expect(tid.webMobileWelcomeDialog).toBe("community-web-mobile-welcome-dialog")
    expect(tid.webMobileWelcomeBots).toBe("community-web-mobile-welcome-bots")
    expect(tid.webMobileWelcomeChat).toBe("community-web-mobile-welcome-chat")
    expect(tid.desktopOnboardingDialog).toBe("community-desktop-onboarding-dialog")
    expect(tid.desktopOnboardingAgentOption("codex")).toBe("community-desktop-onboarding-agent-codex")
    expect(tid.desktopOnboardingRefresh).toBe("community-desktop-onboarding-refresh")
    expect(tid.desktopOnboardingRetry).toBe("community-desktop-onboarding-retry")
    expect(tid.desktopOnboardingSkip).toBe("community-desktop-onboarding-skip")
    expect(tid.machinesWebEmptyState).toBe("community-machines-web-empty-state")
    expect(tid.machineEmptyDownloadDesktop).toBe("community-machine-empty-download-desktop")
  })

  it("exposes landing geometry surfaces from the canonical registry", () => {
    expect(tid.landingHeaderContainer).toBe("landing-header-container")
    expect(tid.landingMainContainer).toBe("landing-main-container")
    expect(tid.landingFooterContainer).toBe("landing-footer-container")
    expect(tid.landingFooterBrand).toBe("landing-footer-brand")
    expect(tid.landingFooterSlogan).toBe("landing-footer-slogan")
    expect(tid.landingFooterNavigation).toBe("landing-footer-navigation")
    expect(tid.landingFooterSocial).toBe("landing-footer-social")
    expect(tid.landingMobileMotionStage).toBe("landing-mobile-motion-stage")
  })

  it("exposes the adaptive Inbox surface from the canonical registry", () => {
    expect(tid.userBar).toBe("community-user-bar")
    expect(tid.inboxTrigger).toBe("community-inbox-trigger")
    expect(tid.inboxMobileBackdrop).toBe("community-inbox-mobile-backdrop")
    expect(tid.inboxMobileSurface).toBe("community-inbox-mobile-surface")
    expect(tid.inboxMobileCard).toBe("community-inbox-mobile-card")
    expect(tid.inboxTabList).toBe("community-inbox-tab-list")
    expect(tid.inboxTabScroll("unreads")).toBe("community-inbox-unreads-scroll")
    expect(tid.inboxTabScroll("marked")).toBe("community-inbox-marked-scroll")
    expect(tid.inboxTodoCard("m_1")).toBe("community-inbox-todo-card-m_1")
    expect(tid.inboxTodoOpen("m_1")).toBe("community-inbox-todo-open-m_1")
    expect(tid.inboxTodoDismiss("m_1")).toBe("community-inbox-todo-dismiss-m_1")
  })

  it("keys forum-title read models by their stable child identity", () => {
    expect(tid.inboxUnreadChild("post_1")).toBe("community-inbox-unread-child-post_1")
    expect(tid.inboxUnreadChannel("channel_1")).toBe("community-inbox-unread-channel-channel_1")
    expect(tid.channelRefPill("post_1")).toBe("community-channel-ref-pill-post_1")
    expect(tid.channelRefOption("channel_1")).toBe("community-channel-ref-option-channel_1")
    expect(tid.channelRefPopup).toBe("community-channel-ref-popup")
    expect(tid.channelRefStatus).toBe("community-channel-ref-status")
  })

  it("keys invite-card surfaces by their token", () => {
    expect(tid.inviteCard("invite_1")).toBe("community-invite-card-invite_1")
    expect(tid.inviteCardAction("invite_1")).toBe(
      "community-invite-card-action-invite_1",
    )
  })

  it("exposes the profile context badge independently from the card", () => {
    expect(tid.profileCard).toBe("community-profile-card")
    expect(tid.profileContextBadge).toBe("community-profile-context-badge")
    expect(tid.profileBotBadge).toBe("community-profile-bot-badge")
    expect(tid.profileOwnerLink).toBe("community-profile-owner-link")
    expect(tid.botAuditPreview).toBe("community-bot-audit-preview")
    expect(tid.botAuditPreviewDock).toBe("community-bot-audit-preview-dock")
    expect(tid.botAuditPreviewActive).toBe("community-bot-audit-preview-active")
    expect(tid.botActivityModal).toBe("bot-activity-modal")
    expect(tid.botAuditPreviewRow("event_1")).toBe(
      "community-bot-audit-preview-row-event_1",
    )
    expect(tid.botMarkSticker).toBe("community-bot-mark-sticker")
    expect(tid.botMarkStickerRow("mark_1")).toBe("community-bot-mark-sticker-row-mark_1")
    expect(tid.botMarkStickerOverflow).toBe("community-bot-mark-sticker-overflow")
    expect(tid.botMarkStickerStop).toBe("community-bot-mark-sticker-stop")
  })

  it("exposes stable composer and message-list surfaces", () => {
    expect(tid.channelComposerShell).toBe("community-composer-shell")
    expect(tid.memberRow("member_1")).toBe("community-member-row-member_1")
    expect(tid.composerFileInput).toBe("community-composer-file-input")
    expect(tid.messageScroller).toBe("community-message-scroller")
    expect(tid.reactionGroup("message_1")).toBe("community-reaction-group-message_1")
    expect(tid.reactionChip("message_1", "🔥"))
      .toBe("community-reaction-chip-message_1-%F0%9F%94%A5")
    expect(tid.reactionDialog("message_1")).toBe("community-reaction-dialog-message_1")
    expect(tid.reactionTab("👍")).toBe("community-reaction-tab-%F0%9F%91%8D")
    expect(tid.reactionMember("user_1")).toBe("community-reaction-member-user_1")
    expect(tid.reactionScroller("message_1")).toBe("community-reaction-scroller-message_1")
    expect(tid.reactionEmpty("message_1")).toBe("community-reaction-empty-message_1")
  })

  it("exposes the desktop thread split surfaces and actions", () => {
    expect(tid.threadSplit).toBe("community-thread-split")
    expect(tid.threadSplitParent).toBe("community-thread-split-parent")
    expect(tid.threadSplitPanel).toBe("community-thread-split-panel")
    expect(tid.threadSplitFullscreen).toBe("community-thread-split-fullscreen")
    expect(tid.threadSplitClose).toBe("community-thread-split-close")
  })

  it("keys a pending channel sidebar by its target server", () => {
    expect(tid.channelSidebarPending("server_1"))
      .toBe("community-channel-sidebar-pending-server_1")
    expect(tid.dmSidebarPending).toBe("community-dm-sidebar-pending")
  })

  it("keeps the forum Archived row action separate from ordinary tag chips", () => {
    expect(tid.forumThreadArchiveBtn("post_1")).toBe("community-forum-post-archive-btn-post_1")
    expect(tid.forumTagDialogChip("bug")).toBe("community-forum-tag-dialog-chip-bug")
  })

  it("exposes attachment preview selectors from one canonical map", () => {
    expect(tid.attachmentCard("notes.md")).toBe("community-attachment-card-notes.md")
    expect(tid.attachmentPreviewSheet).toBe("community-attachment-preview-sheet")
    expect(tid.attachmentPreviewDownload).toBe("community-attachment-preview-download")
    expect(tid.attachmentPreviewContent).toBe("community-attachment-preview-content")
    expect(tid.pdfPreview).toBe("community-pdf-preview")
    expect(tid.pdfPreviewStatus).toBe("community-pdf-preview-status")
    expect(tid.pdfPreviewPage(2)).toBe("community-pdf-preview-page-2")
    expect(tid.mediaBlock("clip.mp4")).toBe("community-media-block-clip.mp4")
    expect(tid.mediaPlay("clip.mp4")).toBe("community-media-play-clip.mp4")
    expect(tid.mediaPlayer("clip.mp4")).toBe("community-media-player-clip.mp4")
    expect(tid.mediaCollapse("clip.mp4")).toBe("community-media-collapse-clip.mp4")
    expect(tid.mediaDownload("clip.mp4")).toBe("community-media-download-clip.mp4")
    expect(tid.mediaRetry("clip.mp4")).toBe("community-media-retry-clip.mp4")
    expect(tid.mediaStatus("clip.mp4")).toBe("community-media-status-clip.mp4")
  })

  it("exposes only the four stable My Bots bug-report flow selectors", () => {
    expect(tid.botReportProblemItem).toBe("bot-report-problem-item")
    expect(tid.botReportProblemDialog).toBe("bot-report-problem-dialog")
    expect(tid.botReportProblemSubmit).toBe("bot-report-problem-submit")
    expect(tid.botReportProblemStatus).toBe("bot-report-problem-status")
  })

  it("exposes the sign-in horizontal step track selector from the canonical registry", () => {
    expect(tid.signInStepTrack).toBe("sign-in-step-track")
  })
})

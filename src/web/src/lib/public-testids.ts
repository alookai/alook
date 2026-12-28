// Public and root-shell `data-testid` registry kept separate from the full
// community registry so public routes never bundle community-only testids.
// Spread into `tid` in `@/lib/community/testids` as the single source of truth.
export const publicTid = {
  botTriggerApprove: "community-bot-trigger-approve",
  businessSchemaUpdate: "business-schema-update",
  ahrefsAnalyticsFrame: "ahrefs-analytics-frame",
  analyticsPreferenceControl: "analytics-preference-control",
  analyticsConsentNecessary: "analytics-consent-necessary",
  analyticsConsentAllow: "analytics-consent-allow",
  analyticsConsentAvatarCluster: "analytics-consent-avatar-cluster",
  accountDeletionComplete: "community-account-deletion-complete",
  botWebhookCard: (id: string) => `bot-webhook-card-${id}`,
  landingHeaderContainer: "landing-header-container",
  landingMainContainer: "landing-main-container",
  landingFooterContainer: "landing-footer-container",
  landingFooterBrand: "landing-footer-brand",
  landingFooterSlogan: "landing-footer-slogan",
  landingFooterNavigation: "landing-footer-navigation",
  landingFooterSocial: "landing-footer-social",
  landingFeatureTransition: "landing-feature-transition",
  landingSectionCta: (id: string) => `landing-section-cta-${id}`,
  alookLogo: "community-alook-logo",
  scheduleEvent: (id: string) => `community-schedule-event-${id}`,
  signInStepTrack: "sign-in-step-track",
} as const

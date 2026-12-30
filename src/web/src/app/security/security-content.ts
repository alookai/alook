import * as m from "#paraglide/messages"

export interface BoundaryPoint {
  readonly label: string
  readonly detail: string
}

export interface PrivacyFilterStep {
  readonly step: string
  readonly title: string
  readonly body: string
}

export interface ProtectionItem {
  readonly id: "rooms" | "hidden-bots" | "local-logins" | "open-source"
  readonly title: string
  readonly body: string
}

export const SECURITY_DESCRIPTION = m.security_meta_description()

export const SECURITY_HERO_SUBLINE = m.security_hero_subline()

export const LOCAL_BOUNDARY_POINTS: readonly BoundaryPoint[] = [
  {
    label: m.security_local_files_label(),
    detail: m.security_local_files_detail(),
  },
  {
    label: m.security_local_logins_label(),
    detail: m.security_local_logins_detail(),
  },
  {
    label: m.security_local_rules_label(),
    detail: m.security_local_rules_detail(),
  },
  {
    label: m.security_local_sharing_label(),
    detail: m.security_local_sharing_detail(),
  },
] as const

export const SHARED_BOUNDARY_POINTS: readonly BoundaryPoint[] = [
  {
    label: m.security_shared_rooms_label(),
    detail: m.security_shared_rooms_detail(),
  },
  {
    label: m.security_shared_members_label(),
    detail: m.security_shared_members_detail(),
  },
  {
    label: m.security_shared_queue_label(),
    detail: m.security_shared_queue_detail(),
  },
  {
    label: m.security_shared_hard_drive_label(),
    detail: m.security_shared_hard_drive_detail(),
  },
] as const

export const LOCAL_ITEMS = LOCAL_BOUNDARY_POINTS.map(
  (point) => `${point.label}: ${point.detail}`,
)

export const SHARED_ITEMS = SHARED_BOUNDARY_POINTS.map(
  (point) => `${point.label}: ${point.detail}`,
)

export const PRIVACY_FILTER_STEPS: readonly PrivacyFilterStep[] = [
  {
    step: "01",
    title: m.security_filter_step_1_title(),
    body: m.security_filter_step_1_body(),
  },
  {
    step: "02",
    title: m.security_filter_step_2_title(),
    body: m.security_filter_step_2_body(),
  },
  {
    step: "03",
    title: m.security_filter_step_3_title(),
    body: m.security_filter_step_3_body(),
  },
] as const

export const EVERYDAY_PROTECTIONS: readonly ProtectionItem[] = [
  {
    id: "rooms",
    title: m.security_protection_rooms_title(),
    body: m.security_protection_rooms_body(),
  },
  {
    id: "hidden-bots",
    title: m.security_protection_hidden_bots_title(),
    body: m.security_protection_hidden_bots_body(),
  },
  {
    id: "local-logins",
    title: m.security_protection_local_logins_title(),
    body: m.security_protection_local_logins_body(),
  },
  {
    id: "open-source",
    title: m.security_protection_open_source_title(),
    body: m.security_protection_open_source_body(),
  },
] as const

export const SECURITY_FAQS = [
  {
    question: m.security_faq_install_q(),
    answer: m.security_faq_install_a(),
  },
  {
    question: m.security_faq_keys_q(),
    answer: m.security_faq_keys_a(),
  },
  {
    question: m.security_faq_browse_q(),
    answer: m.security_faq_browse_a(),
  },
  {
    question: m.security_faq_sleep_q(),
    answer: m.security_faq_sleep_a(),
  },
  {
    question: m.security_faq_self_host_q(),
    answer: m.security_faq_self_host_a(),
  },
] as const

export interface HostingFact {
  readonly id: "encryption" | "infra" | "residency"
  readonly title: string
  readonly body: string
}

export interface SubProcessorSummary {
  readonly name: string
  readonly affiliates: string | null
  readonly location: string
  readonly purpose: string
  readonly safeguard: string
}

export const HOSTING_FACTS: readonly HostingFact[] = [
  {
    id: "encryption",
    title: m.security_hosting_encryption_title(),
    body: m.security_hosting_encryption_body(),
  },
  {
    id: "infra",
    title: m.security_hosting_infra_title(),
    body: m.security_hosting_infra_body(),
  },
  {
    id: "residency",
    title: m.security_hosting_residency_title(),
    body: m.security_hosting_residency_body(),
  },
] as const

export const AUTHORIZED_SUB_PROCESSORS: readonly SubProcessorSummary[] = [
  {
    name: "Cloudflare, Inc.",
    affiliates: null,
    location: m.legal_dpa_a3_cf_location(),
    purpose: m.legal_dpa_a3_cf_purpose(),
    safeguard: m.legal_dpa_a3_cf_safeguard(),
  },
  {
    name: "Resend, Inc.",
    affiliates: null,
    location: m.legal_dpa_a3_resend_location(),
    purpose: m.legal_dpa_a3_resend_purpose(),
    safeguard: m.legal_dpa_a3_resend_safeguard(),
  },
  {
    name: "Stripe, Inc.",
    affiliates: m.legal_dpa_a3_stripe_affiliates(),
    location: m.legal_dpa_a3_stripe_location(),
    purpose: m.legal_dpa_a3_stripe_purpose(),
    safeguard: m.legal_dpa_a3_stripe_safeguard(),
  },
] as const

export const SELF_HOST_COMMANDS = [
  {
    command: "npx @alook/app onboard",
    detail: m.security_cmd_onboard(),
  },
  {
    command: "npx @alook/app start | stop",
    detail: m.security_cmd_start_stop(),
  },
  {
    command: "npx @alook/app update",
    detail: m.security_cmd_update(),
  },
  {
    command: "npx @alook/app daemon status",
    detail: m.security_cmd_daemon_status(),
  },
] as const

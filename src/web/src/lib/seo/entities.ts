export const ALOOK_ORGANIZATION_ID = "https://teams.ameyacloud.workers.dev/#organization";

export const ALOOK_ORGANIZATION = {
  "@type": "Organization",
  "@id": ALOOK_ORGANIZATION_ID,
  name: "AmeyaTeams",
  url: "https://teams.ameyacloud.workers.dev",
  logo: "https://teams.ameyacloud.workers.dev/logo-icon.svg",
  contactPoint: {
    "@type": "ContactPoint",
    email: "support@alook.ai",
    contactType: "customer support",
  },
} as const;

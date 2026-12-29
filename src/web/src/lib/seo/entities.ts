import * as m from "#paraglide/messages";
import { DISCORD_INVITE_URL } from "@/lib/discord-invite";

export const ALOOK_ORGANIZATION_ID = "https://alook.ai/#organization";

const ALOOK_WEBSITE_ID = "https://alook.ai/#website";

const ALOOK_SAME_AS = [
  "https://github.com/alookai/alook",
  "https://x.com/alook_ai",
  DISCORD_INVITE_URL,
  "https://apps.apple.com/app/alook-ai/id6808140039",
  "https://play.google.com/store/apps/details?id=ai.alook.android",
] as const;

export const ALOOK_ORGANIZATION = {
  "@type": "Organization",
  "@id": ALOOK_ORGANIZATION_ID,
  name: m.brand_name(),
  alternateName: ["Alook AI", "alook.ai"],
  url: "https://alook.ai",
  logo: "https://alook.ai/alook.svg",
  sameAs: ALOOK_SAME_AS,
  contactPoint: {
    "@type": "ContactPoint",
    email: "support@alook.ai",
    contactType: "customer support",
  },
} as const;

export const ALOOK_WEBSITE = {
  "@context": "https://schema.org",
  "@type": "WebSite",
  "@id": ALOOK_WEBSITE_ID,
  name: m.brand_name(),
  alternateName: ["Alook AI", "alook.ai"],
  url: "https://alook.ai",
  publisher: {
    "@id": ALOOK_ORGANIZATION_ID,
  },
} as const;

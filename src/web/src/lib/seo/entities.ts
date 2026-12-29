import * as m from "#paraglide/messages";
import { DISCORD_INVITE_URL } from "@/lib/discord-invite";

export const ALOOK_ORGANIZATION_ID = "https://alook.ai/#organization";

export const ALOOK_WEBSITE_ID = "https://alook.ai/#website";

export const ALOOK_SOFTWARE_ID = "https://alook.ai/#software";

export const ALOOK_DISAMBIGUATING_DESCRIPTION = m.seo_disambiguating_description();

const ALOOK_SAME_AS = [
  "https://github.com/alookai/alook",
  "https://github.com/alookai",
  "https://x.com/alook_ai",
  DISCORD_INVITE_URL,
  "https://apps.apple.com/app/alook-ai/id6808140039",
  "https://play.google.com/store/apps/details?id=ai.alook.android",
  "https://opensourcealternative.to/project/alook",
  "https://www.uneed.best/tool/alook",
  "https://devhunt.org/tool/alook",
  "https://startupbase.io/@alookai",
  "https://superpublic.org/tools/alook",
  "https://alookteam.substack.com/",
] as const;

export const ALOOK_ORGANIZATION = {
  "@type": "Organization",
  "@id": ALOOK_ORGANIZATION_ID,
  name: m.brand_name(),
  alternateName: ["Alook AI", "alook.ai"],
  disambiguatingDescription: ALOOK_DISAMBIGUATING_DESCRIPTION,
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

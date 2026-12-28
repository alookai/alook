import {
  LANDING_META_DESCRIPTION,
  LANDING_META_TITLE,
} from "@/components/home/landing-content";
import { SessionLandingPage } from "@/components/home/session-landing-page";
import { LANDING_RELEASE_ENTRIES } from "@/lib/changelog-summary";
import { ALOOK_WEBSITE } from "@/lib/seo/entities";
import { serializeJsonLd } from "@/lib/seo/json-ld";
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata";

export const metadata = buildPublicPageMetadata({
  title: LANDING_META_TITLE,
  description: LANDING_META_DESCRIPTION,
  path: "/",
  alternateTypes: { "text/markdown": "/index.md" },
});

const WEBSITE_SCHEMA_JSON = serializeJsonLd(ALOOK_WEBSITE);

export default function Page() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: WEBSITE_SCHEMA_JSON }}
      />
      <SessionLandingPage releaseEntries={LANDING_RELEASE_ENTRIES} />
    </>
  );
}

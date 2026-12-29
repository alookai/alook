import { Fragment } from "react";
import Link from "next/link";
import * as m from "#paraglide/messages";
import { ArrowUpRight } from "lucide-react";
import { HandAccent } from "@/components/brand/hand-accent";
import { LandingFooter } from "@/components/home/landing-footer";
import { PublicSiteHeader } from "@/components/home/public-site-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { parseSlideInline } from "@alook/shared/slide-markdown";
import {
  CHANGELOG_ENTRIES,
  formatChangelogDate,
} from "@/lib/changelog";
import { buildBreadcrumbSchema, serializeJsonLd } from "@/lib/seo/json-ld";
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata";
import landing from "@/components/home/landing-page.module.css";
import styles from "./changelog.module.css";

const CHANGELOG_TITLE = "Alook Changelog — Product Updates & Release History";
const CHANGELOG_DESCRIPTION =
  "Track recent Alook releases across web, desktop, mobile, and the local agent connector, including workspace features, privacy filters, and CLI updates.";

export const metadata = buildPublicPageMetadata({
  title: CHANGELOG_TITLE,
  description: CHANGELOG_DESCRIPTION,
  path: "/changelog",
});

const CHANGELOG_SCHEMA_JSON = serializeJsonLd({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebPage",
      name: CHANGELOG_TITLE,
      url: "https://alook.ai/changelog",
      description: CHANGELOG_DESCRIPTION,
    },
    buildBreadcrumbSchema([
      { name: "Home", item: "https://alook.ai/" },
      { name: "Changelog", item: "https://alook.ai/changelog" },
    ]),
  ],
});

function ChangelogInlineText({ text }: { text: string }) {
  const tokens = parseSlideInline(text);
  return (
    <>
      {tokens.map((token, index) =>
        token.type === "code" ? (
          <code key={index} className={styles.inlineCode}>
            {token.text}
          </code>
        ) : token.type === "bold" ? (
          <strong key={index} className="font-semibold text-foreground">
            {token.text}
          </strong>
        ) : (
          <Fragment key={index}>{token.text}</Fragment>
        ),
      )}
    </>
  );
}

export default function ChangelogPage() {
  return (
    <div className={`landing ${landing.page} ${styles.page}`}>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: CHANGELOG_SCHEMA_JSON }}
      />
      <PublicSiteHeader currentPath="/changelog" />

      <main className={styles.main}>
        <header className={styles.hero}>
          <p className={styles.eyebrow}>{m.nav_changelog()}</p>
          <h1>
            {m.nav_footer_col_product()} <HandAccent>changelog</HandAccent>
          </h1>
          <p className={styles.subline}>
            {m.changelog_subline()}
          </p>
          <div className={styles.heroLinks}>
            <a
              href="https://github.com/alookai/alook/releases"
              target="_blank"
              rel="noopener noreferrer"
              className={styles.heroLink}
            >
              {m.changelog_all_releases()}
              <ArrowUpRight className="size-4" aria-hidden="true" />
            </a>
            <Link href="/download" className={styles.heroLink}>
              {m.changelog_download_latest()}
              <ArrowUpRight className="size-4" aria-hidden="true" />
            </Link>
          </div>
        </header>

        <section className={styles.timeline} aria-label={m.changelog_timeline_aria()}>
          {CHANGELOG_ENTRIES.map((entry, index) => (
            <article key={entry.version} id={entry.version} className={styles.entry}>
              <div className={styles.meta}>
                <div className={styles.versionRow}>
                  <Badge variant="secondary" className={styles.versionBadge}>
                    {entry.version}
                  </Badge>
                  {index === 0 ? <Badge variant="outline">{m.home_release_latest_badge()}</Badge> : null}
                </div>
                <time dateTime={entry.date} className={styles.date}>
                  {formatChangelogDate(entry.date)}
                </time>
                <a
                  href={entry.releaseUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.releaseLink}
                >
                  {m.changelog_release_notes()}
                  <ArrowUpRight className="size-3.5" aria-hidden="true" />
                </a>
              </div>

              <Card className={styles.entryCard}>
                <CardHeader className={styles.entryHeader}>
                  <h2 className={styles.entryTitle}>
                    <ChangelogInlineText text={entry.summary} />
                  </h2>
                </CardHeader>
                <CardContent className={styles.entryBody}>
                  <ul className={styles.highlights}>
                    {entry.highlights.map((item) => (
                      <li key={item}>
                        <span className={styles.bulletDot} aria-hidden="true" />
                        <span className={styles.highlightText}>
                          <ChangelogInlineText text={item} />
                        </span>
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            </article>
          ))}
        </section>

        <div className={styles.footerStrip}>
          <span>{m.changelog_explore_more()}</span>
          <Link href="/download" className={styles.inlineLink}>
            {m.nav_download()}
          </Link>
          <Link href="/security" className={styles.inlineLink}>
            {m.security_breadcrumb_title()}
          </Link>
          <Link href="/pricing" className={styles.inlineLink}>
            {m.nav_pricing()}
          </Link>
        </div>
      </main>

      <LandingFooter />
    </div>
  );
}

import { ArrowRight, Globe } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { HandAccent } from "@/components/brand/hand-accent";
import { CdPlayer, Mac } from "@/components/brand/retro-objects";
import { HeroDownloadCta } from "@/components/home/hero-download-cta";
import technostalgia from "@/components/brand/technostalgia";
import { BlogCtaLink } from "./blog-cta-link";
import { buildBlogSignInHref, type BlogConversionCopy } from "@blog/lib/blog/conversion-copy";

export function BlogEndCta({
  copy,
}: {
  copy: BlogConversionCopy["end"];
}) {
  return (
    <section
      aria-label="Continue in Alook"
      data-testid="blog-end-cta"
      className={`${technostalgia.theme} mt-14`}
    >
      <Card surface="sticker" className="gap-0 px-6 py-7 sm:px-8 sm:py-8">
        <div className="flex flex-col gap-6 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <Badge variant="secondary" className="h-auto px-2.5 py-0.5 text-xs" style={{ rotate: "-2deg" }}>
              Alook · human + agent room
            </Badge>
            <h2 className="mt-3 font-sans text-xl sm:text-2xl font-bold tracking-tight leading-snug text-foreground text-balance">
              {copy.headlineLead}
              <HandAccent>{copy.headlineAccent}</HandAccent>
            </h2>
            <p className="mt-2 max-w-xl text-sm sm:text-base leading-relaxed text-muted-foreground">
              {copy.description}
            </p>
            <div className="mt-6 flex flex-wrap items-center gap-3">
              <HeroDownloadCta
                zone="blog"
                surface="blog_end"
                size="lg"
                testId="blog-end-download-cta"
                className="h-11 gap-2.5 px-6 whitespace-nowrap"
              />
              <BlogCtaLink
                href={buildBlogSignInHref("blog-end")}
                ctaName="blog_end_get_started"
                className="inline-flex h-11 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-muted-foreground underline-offset-4 transition-colors duration-150 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current whitespace-nowrap"
              >
                <Globe className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="leading-none">Use Web</span>
                <span aria-hidden="true" className="text-xs leading-none opacity-70">↗</span>
              </BlogCtaLink>
              <BlogCtaLink
                href="/usecases"
                prefetch={false}
                ctaName="blog_end_use_cases"
                className="inline-flex items-center gap-1.5 px-1 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground whitespace-nowrap"
              >
                See use cases
                <ArrowRight size={14} aria-hidden="true" />
              </BlogCtaLink>
            </div>
          </div>

          <div className="relative hidden sm:flex items-end shrink-0 pr-1" aria-hidden="true">
            <Mac
              label="Alook"
              labelFont="var(--font-brand)"
              className="w-28 -rotate-3"
            />
            <CdPlayer className="-ml-8 mb-1 w-16 rotate-8" />
          </div>
        </div>
      </Card>
    </section>
  );
}

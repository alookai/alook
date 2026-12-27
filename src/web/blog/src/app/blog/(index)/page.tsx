import { HandAccent } from "@/components/brand/hand-accent";
import technostalgia from "@/components/brand/technostalgia";
import { buttonVariants } from "@/components/ui/button";
import { ZoneLink } from "@/components/layout/public-layout";
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata";
import { serializeJsonLd } from "@/lib/seo/json-ld";
import { cn } from "@/lib/utils";
import Link from "next/link";
import { getAllPosts } from "@blog/lib/blog/posts";
import { blogTopics } from "@blog/lib/blog/topics";
import { buildBlogPostCards, formatBlogPostDate } from "@blog/lib/blog/post-cards";
import { RecentPosts } from "./recent-posts";

const pageTitle = "Blog";

const description =
  "Read Alook articles on AI agent collaboration, multi-agent workflows, and shared context for teams working with Claude Code, Codex, and other agents.";

export const metadata = buildPublicPageMetadata({
  title: "Blog — AI Agent Collaboration & Workflows — Alook",
  description,
  path: "/blog",
  alternateTypes: {
    "application/rss+xml": "/blog/feed.xml",
    "text/markdown": "/llms.txt",
  },
});

const collectionJsonLd = {
  "@context": "https://schema.org",
  "@type": "CollectionPage",
  name: pageTitle,
  description,
  url: "https://alook.ai/blog",
};

export default async function BlogPage() {
  const posts = await getAllPosts();
  const [featured, ...recent] = buildBlogPostCards(posts);

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(collectionJsonLd) }}
      />
      <div className="mx-auto max-w-270 px-4 pb-24 pt-10 sm:px-6 sm:pt-14">
        <header
          className={cn(
            "grid gap-8",
            featured && "lg:grid-cols-[minmax(0,0.82fr)_minmax(0,1.18fr)] lg:items-center lg:gap-12",
          )}
        >
          <div>
            <h1 className="font-sans text-3xl font-semibold leading-tight tracking-tight sm:text-[2.5rem] sm:leading-12">
              Alook <HandAccent>Blog</HandAccent>
            </h1>
            <p className="mt-3 max-w-md text-sm leading-relaxed text-muted-foreground sm:text-base">
              Essays and guides on multi-agent workflows, shared context, and running local AI with teams.
            </p>
            <div className={`${technostalgia.theme} mt-6 flex flex-wrap items-center gap-3`}>
              <ZoneLink
                href="/sign-in"
                zone="blog"
                data-variant="default"
                className={cn(buttonVariants({ size: "default" }), "h-10 px-5")}
              >
                Start free
              </ZoneLink>
              <Link
                href="/usecases"
                prefetch={false}
                data-variant="secondary"
                className={cn(buttonVariants({ variant: "secondary", size: "default" }), "h-10 px-4")}
              >
                See team use cases
              </Link>
            </div>
          </div>
          {featured ? (
            <section aria-label="Featured article">
              <Link
                href={`/blog/${featured.slug}`}
                className="tn-blog-card group flex flex-col overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background"
              >
                <span className="relative block aspect-video overflow-hidden border-b border-border/70 bg-muted">
                  <img
                    src={featured.imageUrl}
                    srcSet={featured.imageSrcSet}
                    sizes="(max-width: 1023px) calc(100vw - 2rem), 37rem"
                    alt=""
                    loading="eager"
                    fetchPriority="high"
                    decoding="async"
                    className="absolute inset-0 size-full object-cover transition-transform duration-200 group-hover:scale-[1.015] motion-reduce:transform-none"
                  />
                </span>
                <span className="flex flex-col gap-2.5 p-5 sm:p-6">
                  <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 font-sans text-xs text-muted-foreground">
                    <span className="tn-blog-chip rounded-md bg-muted px-2 py-0.5 font-medium text-foreground">
                      Latest
                    </span>
                    <span className="font-medium text-foreground/80">{featured.topicLabel}</span>
                    <time dateTime={featured.date} className="font-mono">
                      {formatBlogPostDate(featured.date)}
                    </time>
                  </span>
                  <h2 className="font-sans text-xl font-semibold leading-snug tracking-tight sm:text-2xl">
                    {featured.title}
                  </h2>
                  <span className="line-clamp-2 font-sans text-sm leading-relaxed text-pretty text-foreground/70">
                    {featured.excerpt}
                  </span>
                </span>
              </Link>
            </section>
          ) : null}
        </header>

        {!featured ? (
          <p className="mt-16 font-sans text-muted-foreground">
            New stories are on the way.
          </p>
        ) : null}

        <RecentPosts
          posts={recent}
          topics={blogTopics.map(({ id, label }) => ({ id, label }))}
        />
      </div>
    </>
  );
}

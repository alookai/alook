import { HandAccent } from "@/components/brand/hand-accent";
import technostalgia from "@/components/brand/technostalgia.module.css";
import { buttonVariants } from "@/components/ui/button";
import { ZoneLink } from "@/components/layout/public-layout";
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata";
import { cn } from "@/lib/utils";
import Image from "next/image";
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
        dangerouslySetInnerHTML={{ __html: JSON.stringify(collectionJsonLd) }}
      />
      <div className="mx-auto max-w-270 px-4 pb-24 pt-12 sm:px-6 sm:pt-20">
        <header className="grid gap-8 lg:grid-cols-[1fr_1.15fr] lg:items-center">
          <div>
            <h1 className="font-sans text-3xl font-semibold leading-none tracking-tight sm:text-[2.5rem] sm:leading-12">
              <HandAccent>Blog</HandAccent>
            </h1>
            <p className="mt-3 max-w-xl text-sm leading-relaxed text-muted-foreground sm:text-base">
              Connect your team&apos;s AI once, then invite teammates and clients by link in any browser. Free to use, no credit card needed.
            </p>
            <div className={`${technostalgia.theme} mt-5 flex flex-wrap items-center gap-3`}>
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
                data-variant="secondary"
                className={cn(buttonVariants({ variant: "secondary", size: "default" }), "h-10 px-4")}
              >
                See team use cases
              </Link>
            </div>
          </div>
          <figure className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
            <Image
              src="/blog/multiplayer-ai/alook-demo.png"
              alt="Alook shared team workspace where Shelly and Tracy collaborate with local AI agents Maya and Devin in #research-notes"
              width={1492}
              height={738}
              className="block h-auto w-full"
            />
            <figcaption className="border-t border-border/70 px-3.5 py-2 text-xs text-muted-foreground">
              Inside Alook: teammates and local AI agents working together in one shared room.
            </figcaption>
          </figure>
        </header>

        {featured ? (
          <section aria-label="Featured article" className="mt-8">
            <Link
              href={`/blog/${featured.slug}`}
              className="tn-blog-card tn-blog-feature group grid rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background sm:grid-cols-2 sm:gap-12"
            >
              <span className="relative block aspect-video overflow-hidden rounded-lg bg-muted">
                <Image
                  src={featured.imageUrl}
                  alt=""
                  fill
                  preload
                  sizes="(max-width: 639px) calc(100vw - 2rem), 31rem"
                  className="object-cover transition-transform duration-200 group-hover:scale-[1.015] motion-reduce:transform-none"
                />
              </span>
              <span className="flex flex-col justify-center pt-6 sm:py-4">
                <h2 className="font-sans text-3xl font-semibold leading-tight tracking-tight">
                  {featured.title}
                </h2>
                <span className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 font-sans text-sm text-muted-foreground">
                  <span className="tn-blog-chip rounded-md bg-muted px-2 py-1 text-foreground">{featured.topicLabel}</span>
                  <time dateTime={featured.date}>
                    {formatBlogPostDate(featured.date)}
                  </time>
                </span>
                <span className="mt-3 line-clamp-3 font-sans leading-relaxed text-foreground/70">
                  {featured.excerpt}
                </span>
              </span>
            </Link>
          </section>
        ) : (
          <p className="mt-16 font-sans text-muted-foreground">
            New stories are on the way.
          </p>
        )}

        <RecentPosts
          posts={recent}
          topics={blogTopics.map(({ id, label }) => ({ id, label }))}
        />
      </div>
    </>
  );
}

import { HandAccent } from "@/components/brand/hand-accent";
import { buttonVariants } from "@/components/ui/button";
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata";
import { useCaseCards, useCaseCategories } from "@/lib/usecases";
import { RecentPosts } from "../blog/(index)/recent-posts";

const description = "Real setups teams and solo builders run in Alook — from client Slack loops and shared marketing bots to automated code reviews. Teammates join free in any browser.";
export const metadata = buildPublicPageMetadata({ title: "Use cases — Alook", description, path: "/usecases" });

const populatedCategories = useCaseCategories
  .filter(({ id }) => useCaseCards.some((card) => card.topicId === id))
  .map(({ id, label }) => ({ id, label }));

export default function UseCasesPage() {
  return <div className="mx-auto max-w-270 px-4 pb-24 pt-12 sm:px-6 sm:pt-20">
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="font-sans text-3xl font-semibold leading-none tracking-tight sm:text-[2.5rem] sm:leading-12"><HandAccent>Use cases</HandAccent></h1>
        <p className="mt-4 max-w-2xl text-muted-foreground">{description}</p>
      </div>
      <a href="/sign-in" data-variant="default" className={buttonVariants({ size: "lg" })}>Start free</a>
    </div>
    <figure className="mt-8 overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
      <img
        src="/blog/multiplayer-ai/alook-demo.png"
        alt="Alook shared workspace showing teammates and local AI agents collaborating in one channel"
        width={1492}
        height={738}
        className="block h-auto w-full"
      />
      <figcaption className="border-t border-border/60 px-4 py-2.5 text-center text-xs text-muted-foreground">
        Alook puts your team, clients, and local AI agents in one shared room — only one person connects an AI, everyone else joins free in any browser.
      </figcaption>
    </figure>
    <RecentPosts posts={useCaseCards} topics={populatedCategories} hrefBase="/usecases" heading="All use cases" filterLabel="Filter use cases" />
  </div>;
}

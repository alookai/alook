import { HandAccent } from "@/components/brand/hand-accent";
import technostalgia from "@/components/brand/technostalgia";
import { ZoneLink } from "@/components/layout/public-layout";
import { buttonVariants } from "@/components/ui/button";
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata";
import { useCaseCards, useCaseCategories } from "@/lib/usecases";
import { cn } from "@/lib/utils";
import { RecentPosts } from "../blog/(index)/recent-posts";

const intro = "Real multi-agent setups teams run in Alook — from Slack triggers to client rooms.";
const seoDescription =
  "Explore real multi-agent team use cases in Alook: cross-CLI code reviews, Slack triggers, scheduled ops, and shared client rooms with zero seat fees.";
export const metadata = buildPublicPageMetadata({
  title: "AI Agent Team Use Cases: Code, Ops & Client Rooms — Alook",
  description: seoDescription,
  path: "/usecases",
});

const populatedCategories = useCaseCategories
  .filter(({ id }) => useCaseCards.some((card) => card.topicId === id))
  .map(({ id, label }) => ({ id, label }));

export default function UseCasesPage() {
  return <div className="mx-auto max-w-270 px-4 pb-24 pt-12 sm:px-6 sm:pt-20">
    <header className="flex flex-wrap items-end justify-between gap-6">
      <div>
        <h1 className="font-sans text-3xl font-semibold leading-tight tracking-tight sm:text-[2.5rem] sm:leading-12">
          Team <HandAccent>use cases</HandAccent>
        </h1>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-muted-foreground sm:text-base">{intro}</p>
      </div>
      <div className={`${technostalgia.theme} flex shrink-0 flex-wrap items-center gap-3`}>
        <ZoneLink
          href="/sign-in"
          zone="blog"
          data-variant="default"
          className={cn(buttonVariants({ size: "default" }), "h-10 px-5")}
        >
          Start free
        </ZoneLink>
      </div>
    </header>
    <RecentPosts posts={useCaseCards} topics={populatedCategories} hrefBase="/usecases" heading="All use cases" filterLabel="Filter use cases" />
  </div>;
}

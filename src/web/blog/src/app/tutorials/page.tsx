import { ArrowRight } from "@/components/icons/lucide";
import { HandAccent } from "@/components/brand/hand-accent";
import technostalgia from "@/components/brand/technostalgia";
import { ZoneLink } from "@/components/layout/public-layout";
import { buttonVariants } from "@/components/ui/button";
import { stepGuides } from "@/lib/step-guides";
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata";
import { cn } from "@/lib/utils";

const description = "Step-by-step walkthroughs to pair two local AI agents in one shared Alook room.";
export const metadata = buildPublicPageMetadata({ title: "Tutorials — Alook", description, path: "/tutorials" });

export default function TutorialsPage() {
  return <div className="mx-auto max-w-270 px-4 pb-24 pt-12 sm:px-6 sm:pt-20">
    <header className="flex flex-wrap items-end justify-between gap-6">
      <div>
        <h1 className="font-sans text-3xl font-semibold leading-tight tracking-tight sm:text-[2.5rem] sm:leading-12">
          Hands-on <HandAccent>tutorials</HandAccent>
        </h1>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-muted-foreground sm:text-base">{description}</p>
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

    <div className="mt-10 grid gap-4">
      {stepGuides.map((guide) => <ZoneLink key={guide.slug} href={`/tutorials/${guide.slug}`} zone="blog" className="tn-blog-card stagger-enter group flex items-start justify-between gap-8 p-6">
        <div><h2 className="text-xl font-semibold tracking-tight">{guide.title}</h2><p className="mt-2 max-w-2xl text-muted-foreground">{guide.description}</p></div>
        <span className="tn-blog-key mt-1 shrink-0" aria-hidden="true"><ArrowRight size={16} /></span>
      </ZoneLink>)}
    </div>
  </div>;
}

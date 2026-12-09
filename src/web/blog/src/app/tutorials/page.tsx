import { ArrowRight } from "@/components/icons/lucide";
import { HandAccent } from "@/components/brand/hand-accent";
import { ZoneLink } from "@/components/layout/public-layout";
import { stepGuides } from "@/lib/step-guides";
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata";

const description = "Connect the AI agents on your computer into a shared Alook team room. Only one person connects a computer — teammates and external clients join free in any browser with zero terminal setup.";
export const metadata = buildPublicPageMetadata({ title: "Tutorials — Alook", description, path: "/tutorials" });

export default function TutorialsPage() {
  return <div className="mx-auto max-w-270 px-4 pb-24 pt-12 sm:px-6 sm:pt-20">
    <div className="flex flex-wrap items-end justify-between gap-6">
      <div>
        <h1 className="font-sans text-3xl font-semibold tracking-tight sm:text-[2.5rem]"><HandAccent>Tutorials</HandAccent></h1>
        <p className="mt-4 max-w-2xl text-muted-foreground">{description}</p>
      </div>
      <ZoneLink
        href="/sign-in"
        zone="blog"
        className="inline-flex h-11 shrink-0 items-center justify-center rounded-lg bg-foreground px-5 text-sm font-medium text-background transition-opacity hover:opacity-90"
      >
        Start free
      </ZoneLink>
    </div>

    <figure className="mt-8 overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
      <img
        src="/blog/multiplayer-ai/alook-demo.png"
        alt="Alook shared team room where teammates and local AI agents collaborate in one channel"
        width={1492}
        height={738}
        className="block h-auto w-full"
      />
      <figcaption className="border-t border-border/60 px-4 py-2.5 text-center text-xs text-muted-foreground">
        One shared workspace for your team, clients, and local AI agents — non-technical teammates join free in any browser.
      </figcaption>
    </figure>

    <div className="mt-10 grid gap-4">
      {stepGuides.map((guide) => <ZoneLink key={guide.slug} href={`/tutorials/${guide.slug}`} zone="blog" className="tn-blog-card group flex items-start justify-between gap-8 p-6">
        <div><h2 className="text-xl font-semibold tracking-tight">{guide.title}</h2><p className="mt-2 max-w-2xl text-muted-foreground">{guide.description}</p></div>
        <span className="tn-blog-key mt-1 shrink-0" aria-hidden="true"><ArrowRight size={16} /></span>
      </ZoneLink>)}
    </div>
  </div>;
}

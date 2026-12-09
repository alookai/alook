"use client";

import { Button } from "@/components/ui/button"
import { TemplateAccountLink } from "./_components/template-account-link"

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useEffect, useRef } from "react";
import Link from "next/link";
import { PublicLayout } from "@/components/layout/public-layout";
import { LandingFooter } from "@/components/home/landing-footer";
import { TemplateCard } from "./_components/template-card";
import type { TemplatePreset, TemplateCategory } from "@/lib/templates";
import { trackTemplatesBrowsed } from "@/lib/analytics";

export function TemplatesClient({
  templates,
  categories,
}: {
  templates: TemplatePreset[];
  categories: TemplateCategory[];
}) {
  const [activeCategory, setActiveCategory] = useAtom(useCreateAtom<"All" | TemplateCategory>("All"));
  const tracked = useRef(false);

  useEffect(() => {
    if (!tracked.current) {
      tracked.current = true;
      trackTemplatesBrowsed({ category_filter: "All" });
    }
  }, []);

  const handleCategoryChange = (cat: "All" | TemplateCategory) => {
    setActiveCategory(cat);
    trackTemplatesBrowsed({ category_filter: cat });
  };

  const filtered =
    activeCategory === "All"
      ? templates
      : templates.filter((t) => t.category === activeCategory);

  return (
    <PublicLayout
      maxWidth="4xl"
      rightSlot={
        <>
          <Link
            href="/templates"
            className="hidden sm:block px-3 py-2 text-xs font-mono transition-opacity hover:opacity-70"
          >
            Templates
          </Link>
          <a
            href="/blog"
            className="hidden sm:block px-3 py-2 text-xs font-mono transition-opacity hover:opacity-70"
          >
            Blog
          </a>
          <TemplateAccountLink />
        </>
      }
    >
      {/* Header */}
      <div className="mx-auto max-w-4xl px-6 pt-16 pb-2">
        <h1
          className="text-3xl font-semibold tracking-tight"
          style={{ fontFamily: "var(--font-news)" }}
        >
          Start your company
        </h1>
        <p className="mt-3 max-w-lg text-sm leading-relaxed text-muted-foreground">
          Pre-built Alook servers with ready-to-work AI agents. Run solo or invite teammates and external clients into the same room — teammates join free in any browser.
        </p>
        <p className="mt-3 max-w-lg text-sm leading-relaxed text-muted-foreground">
          Explore how to <a href="/blog/personal-ai-company" className="underline underline-offset-4">run a one-person company with an AI agent team</a>.
        </p>
      </div>

      {/* Category Filter */}
      <div className="mx-auto max-w-4xl px-6 pt-8 pb-6">
        <div className="flex flex-wrap gap-2">
          {["All", ...categories].map((cat) => (
            <Button
              key={cat}
              size="sm"
              variant={activeCategory === cat ? "secondary" : "ghost"}
              aria-pressed={activeCategory === cat}
              onClick={() => handleCategoryChange(cat as "All" | TemplateCategory)}
              className="h-8 px-4 text-xs"
            >
              {cat}
            </Button>
          ))}
        </div>
      </div>

      {/* Grid */}
      <div className="mx-auto max-w-4xl px-6 pb-20">
        <h2 className="mb-3 text-xs font-medium font-mono text-muted-foreground">
          {activeCategory === "All" ? "All templates" : activeCategory}
        </h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {filtered.map((template) => (
            <TemplateCard
              key={template.id}
              template={template}
            />
          ))}
        </div>
        {filtered.length === 0 && (
          <div className="flex flex-col items-center justify-center py-20">
            <p className="text-sm text-muted-foreground">
              No templates in this category yet.
            </p>
          </div>
        )}
      </div>
      <LandingFooter />
    </PublicLayout>
  );
}

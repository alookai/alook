export function serializeJsonLd(schema: unknown): string {
  return JSON.stringify(schema).replace(/</g, "\\u003c")
}

export function buildBreadcrumbSchema(items: ReadonlyArray<{ name: string; item: string }>) {
  return {
    "@type": "BreadcrumbList",
    itemListElement: items.map((entry, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: entry.name,
      item: entry.item,
    })),
  }
}

export function buildFaqSchema(faqs: ReadonlyArray<{ question: string; answer: string }>) {
  return {
    "@type": "FAQPage",
    mainEntity: faqs.map(({ question, answer }) => ({
      "@type": "Question",
      name: question,
      acceptedAnswer: {
        "@type": "Answer",
        text: answer,
      },
    })),
  }
}

export function buildRootPillarSchema({
  title,
  description,
  path,
  breadcrumbLabel,
  dateModified,
}: {
  title: string
  description: string
  path: `/${string}`
  breadcrumbLabel: string
  dateModified: string
}) {
  const url = `https://alook.ai${path}`
  return serializeJsonLd({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebPage",
        name: title,
        url,
        description,
        dateModified,
      },
      buildBreadcrumbSchema([
        { name: "Home", item: "https://alook.ai/" },
        { name: breadcrumbLabel, item: url },
      ]),
    ],
  })
}

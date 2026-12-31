import type { Metadata } from "next";
import type { BlogPost } from "@blog/lib/blog/posts";
import { getBlogSearchTitle } from "@blog/lib/blog/metadata";
import { getBlogOgImage } from "@blog/lib/blog/metadata";
import imageAssets from "@blog/lib/blog/image-assets.json";

export function buildBlogPostMetadata(post: BlogPost): Metadata {
  const ogImage = getBlogOgImage(post);
  const searchTitle = getBlogSearchTitle(post);
  const imageSize = (imageAssets as Record<string, { width: number; height: number }>)[ogImage];
  if (post.image && !imageSize) throw new Error(`Unprepared Blog OG image: ${ogImage}`);

  return {
    title: searchTitle,
    description: post.excerpt,
    alternates: {
      canonical: `https://alook.ai/blog/${post.slug}`,
      types: { "text/markdown": `/blog/${post.slug}.md` },
    },
    openGraph: {
      siteName: "Alook",
      title: searchTitle,
      description: post.excerpt,
      url: `https://alook.ai/blog/${post.slug}`,
      type: "article",
      publishedTime: post.date,
      ...(post.dateModified ? { modifiedTime: post.dateModified } : {}),
      authors: [post.author],
      images: [
        {
          url: ogImage,
          width: imageSize?.width ?? 1200,
          height: imageSize?.height ?? 630,
          alt: searchTitle,
        },
      ],
    },
    twitter: {
      card: "summary_large_image",
      title: searchTitle,
      description: post.excerpt,
      images: [ogImage],
    },
  };
}

const ALOOK_TEAM_AVATAR = {
  src: "/blog/authors/alook-team.webp",
  className: "ring-1 ring-border/40",
} as const;

const BLOG_AUTHOR_AVATARS = new Map<string, { src: string; className: string }>([
  ["gus", { src: "/blog/authors/gus.webp", className: "bg-white ring-1 ring-border/70" }],
  ["alook", ALOOK_TEAM_AVATAR],
  ["alook team", ALOOK_TEAM_AVATAR],
]);

export function BlogPostByline({
  post,
}: {
  post: Pick<BlogPost, "author" | "date" | "dateModified" | "readingTime">;
}) {
  const avatar = BLOG_AUTHOR_AVATARS.get(post.author.trim().toLowerCase());

  return (
    <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1.5 font-mono text-[13px] text-muted-foreground">
      <span className="inline-flex items-center gap-2 font-medium text-foreground/70">
        {avatar ? (
          <img
            src={avatar.src}
            alt=""
            width={24}
            height={24}
            decoding="async"
            className={`size-6 shrink-0 rounded-full object-cover ${avatar.className}`}
          />
        ) : null}
        <span>{post.author}</span>
      </span>
      <span className="text-muted-foreground/40" aria-hidden="true">/</span>
      <time dateTime={post.date}>{formatArticleDate(post.date)}</time>
      {post.dateModified && post.dateModified !== post.date ? (
        <span className="inline-flex items-center gap-3">
          <span className="hidden text-muted-foreground/40 sm:inline" aria-hidden="true">/</span>
          <time dateTime={post.dateModified}>
            Updated {formatArticleDate(post.dateModified)}
          </time>
        </span>
      ) : null}
      <span className="inline-flex items-center gap-3">
        <span className="hidden text-muted-foreground/40 sm:inline" aria-hidden="true">/</span>
        <span>{post.readingTime}</span>
      </span>
    </div>
  );
}

function formatArticleDate(date: string): string {
  return new Date(date).toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

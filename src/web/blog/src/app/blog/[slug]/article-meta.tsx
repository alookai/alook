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

export function BlogPostByline({
  post,
}: {
  post: Pick<BlogPost, "author" | "date" | "dateModified" | "readingTime">;
}) {
  return (
    <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[13px] text-muted-foreground">
      <span className="font-medium text-foreground/70">{post.author}</span>
      <span className="text-muted-foreground/40">/</span>
      <time dateTime={post.date}>{formatArticleDate(post.date)}</time>
      {post.dateModified && post.dateModified !== post.date ? (
        <>
          <span className="text-muted-foreground/40">/</span>
          <time dateTime={post.dateModified}>
            Updated {formatArticleDate(post.dateModified)}
          </time>
        </>
      ) : null}
      <span className="text-muted-foreground/40">/</span>
      <span>{post.readingTime}</span>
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

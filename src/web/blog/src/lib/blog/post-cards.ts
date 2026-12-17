import type { BlogPost } from "@blog/lib/blog/posts";
import { getBlogTopicBySlug } from "@blog/lib/blog/topics";
import { getBlogOgImage } from "@blog/lib/blog/metadata";
import imageAssets from "./image-assets.json";

const blogImageAssets = imageAssets as Record<string, { width: number; height: number; srcSet?: string }>;

export function getBlogImageSrcSet(src: string): string | undefined {
  return blogImageAssets[src]?.srcSet;
}

export type BlogPostCard = BlogPost & {
  imageUrl: string;
  imageSrcSet?: string;
  topicId: string;
  topicLabel: string;
};

export function buildBlogPostCards(
  posts: readonly BlogPost[],
): BlogPostCard[] {
  const orderedPosts = [...posts].sort(
    (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime(),
  );
  return orderedPosts.map((post) => {
    const topic = getBlogTopicBySlug(post.slug);
    const imageUrl = getBlogOgImage(post);

    return {
      ...post,
      imageUrl,
      imageSrcSet: getBlogImageSrcSet(imageUrl),
      topicId: topic?.id ?? "other",
      topicLabel: topic?.label ?? "More from Alook",
    };
  });
}

export function formatBlogPostDate(date: string): string {
  return new Date(date).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

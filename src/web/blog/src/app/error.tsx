"use client";

import { DeferredBlogError } from "@blog/components/blog/deferred-blog-failure";

export default function BlogError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
	return <DeferredBlogError reset={reset} />;
}

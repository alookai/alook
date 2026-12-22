"use client";

import { DeferredBlogError } from "@blog/components/blog/deferred-blog-failure";
import { useReportClientError } from "@/hooks/use-client-error-telemetry";

export default function BlogError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
	useReportClientError(error, "blog_error", { kind: "react_boundary" });
	return <DeferredBlogError error={error} reset={reset} />;
}

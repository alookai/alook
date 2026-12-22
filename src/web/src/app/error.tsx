"use client";

import { ErrorContent } from "@/components/layout/error-content";

export default function Error({
	error,
	reset,
}: {
	error: Error & { digest?: string };
	reset: () => void;
}) {
	return <ErrorContent error={error} reset={reset} boundary="root_error" />;
}

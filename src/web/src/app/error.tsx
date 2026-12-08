"use client";

import { ErrorContent } from "@/components/layout/error-content";

export default function Error({
	reset,
}: {
	error: Error & { digest?: string };
	reset: () => void;
}) {
	return <ErrorContent reset={reset} />;
}

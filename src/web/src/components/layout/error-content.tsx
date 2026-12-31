"use client";

import { common_action_try_again } from "#paraglide/messages/common_action_try_again";
import { Button, buttonVariants } from "@/components/ui/button";
import { useChunkErrorDiscovery } from "@/hooks/use-auto-reload-blocker";
import { useReportClientError } from "@/hooks/use-client-error-telemetry";
import { isChunkLoadError } from "@/lib/business-schema-lifecycle";
import { reportClientError } from "@/lib/client-errors";
import { TypewriterStatusPage } from "./typewriter-status-page";

export function ErrorContent({
	error,
	reset,
	hardHomeNavigation = false,
	homeHref,
	boundary = "error_content",
}: {
	error?: Error & { digest?: string };
	reset: () => void;
	hardHomeNavigation?: boolean;
	homeHref?: string;
	boundary?: string;
}) {
	const isChunk = isChunkLoadError(error);
	useChunkErrorDiscovery(isChunk);
	useReportClientError(error, boundary, { kind: isChunk ? "chunk_load" : "react_boundary" });

	return (
		<TypewriterStatusPage
			from="system@alook.ai"
			subject="Something went wrong"
			body="An unexpected error occurred. Our team has been notified. You can try again or head back home."
			homeHref={homeHref}
			hardHomeNavigation={hardHomeNavigation}
			homeVariant="secondary"
			homeClassName={buttonVariants({ variant: "secondary", size: "lg", className: "h-11 px-5" })}
			homeContent="Go home"
			primaryAction={
				<Button
					onClick={() => {
						reportClientError(error ?? "Error fallback retry", {
							kind: "ui_retry",
							boundary,
							code: "try_again",
							noStack: !error,
							force: true,
						});
						reset();
					}}
					size="lg"
					className="h-11 px-5"
				>
					{common_action_try_again()}
				</Button>
			}
		/>
	);
}

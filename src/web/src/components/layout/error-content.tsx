"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { isTauri } from "@alook/shared/mode";
import technostalgia from "@/components/brand/technostalgia";
import { Button, buttonVariants } from "@/components/ui/button";
import { TypewriterVisual } from "@/components/brand/typewriter-visual";
import { useChunkErrorDiscovery, useHasDocumentUpdate } from "@/hooks/use-auto-reload-blocker";
import { useReportClientError } from "@/hooks/use-client-error-telemetry";
import { useHydratedClient } from "@/hooks/use-hydrated-client";
import { isChunkLoadError, reloadForLatestDocument } from "@/lib/business-schema-lifecycle";
import { reportClientError } from "@/lib/client-errors";
import { resolveErrorHomeHref } from "@/lib/native-app-routes";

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
	const pathname = usePathname();
	const hydrated = useHydratedClient();
	const isChunk = isChunkLoadError(error);
	const hasDocumentUpdate = useHasDocumentUpdate();
	const shouldReload = isChunk || hasDocumentUpdate;
	useChunkErrorDiscovery(isChunk);
	useReportClientError(error, boundary, { kind: isChunk ? "chunk_load" : "react_boundary" });
	const resolvedHomeHref = resolveErrorHomeHref(homeHref, pathname, hydrated && isTauri());
	const homeClassName = buttonVariants({ variant: "secondary", size: "lg", className: "h-11 px-5" });

	return (
		<div
			className={`${technostalgia.theme} landing flex min-w-0 w-full flex-1 flex-col items-center justify-center overflow-x-clip px-6`}
			style={{ backgroundColor: "var(--background)" }}
		>
			<div className="w-full max-w-md">
				<TypewriterVisual
					entranceDelay={0.3}
					paper={
						<>
							<div
								className="tw-email-headers"
								style={{
									fontFamily: "var(--font-sans)",
									fontSize: "15px",
									color: "var(--tn-ink, #1f1a15)",
									lineHeight: 1.7,
									borderBottom: "1px solid oklch(0.15 0.01 55 / 10%)",
									paddingBottom: "10px",
									marginBottom: "12px",
								}}
							>
								<div className="tw-email-line"><span style={{ color: "var(--tn-ink, #1f1a15)" }}>From:</span>{" "}system@alook.ai</div>
								<div className="tw-email-line"><span style={{ color: "var(--tn-ink, #1f1a15)" }}>To:</span>{" "}you</div>
								<div className="tw-email-line"><span style={{ color: "var(--tn-ink, #1f1a15)" }}>Subject:</span>{" "}Something went wrong</div>
							</div>
							<div
								className="tw-email-body"
								style={{
									fontFamily: "var(--font-sans)",
									color: "var(--tn-ink, #1f1a15)",
									fontSize: "17px",
									lineHeight: 1.6,
								}}
							>
								An unexpected error occurred. Our team has been notified. You can try again or head back home.
							</div>
						</>
					}
				/>
			</div>
			<div className="mt-8 flex items-center gap-4">
				{shouldReload ? (
					<Button
						onClick={() => {
							reportClientError(error ?? new Error("Error fallback reload"), {
								kind: isChunk ? "chunk_load" : "react_boundary",
								boundary,
								code: "reload",
								force: true,
							});
							void reloadForLatestDocument();
						}}
						size="lg"
						className="h-11 px-5"
					>
						Reload
					</Button>
				) : (
					<Button
						onClick={() => {
							reportClientError(error ?? new Error("Error fallback retry"), {
								kind: isChunk ? "chunk_load" : "react_boundary",
								boundary,
								code: "try_again",
								force: true,
							});
							reset();
						}}
						size="lg"
						className="h-11 px-5"
					>
						Try again
					</Button>
				)}
				{hardHomeNavigation ? (
					<a href={resolvedHomeHref} data-variant="secondary" data-size="lg" className={homeClassName}>Go home</a>
				) : (
					<Link href={resolvedHomeHref} data-variant="secondary" data-size="lg" className={homeClassName}>Go home</Link>
				)}
			</div>
		</div>
	);
}

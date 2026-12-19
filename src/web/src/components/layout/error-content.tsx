"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useSelector } from "@tanstack/react-store";
import { isTauri } from "@alook/shared/mode";
import technostalgia from "@/components/brand/technostalgia";
import { Button, buttonVariants } from "@/components/ui/button";
import { TypewriterVisual } from "@/components/brand/typewriter-visual";
import { useChunkErrorDiscovery } from "@/hooks/use-auto-reload-blocker";
import { useHydratedClient } from "@/hooks/use-hydrated-client";
import { businessSchemaLifecycle, isChunkLoadError, reloadForLatestDocument } from "@/lib/business-schema-lifecycle";
import { resolveErrorHomeHref } from "@/lib/native-app-routes";
import { WEB_BUILD_ID } from "@/lib/web-build";

export function ErrorContent({
	error,
	reset,
	hardHomeNavigation = false,
	homeHref,
}: {
	error?: Error & { digest?: string };
	reset: () => void;
	hardHomeNavigation?: boolean;
	homeHref?: string;
}) {
	const pathname = usePathname();
	const hydrated = useHydratedClient();
	const isChunk = isChunkLoadError(error);
	const availableBuildId = useSelector(businessSchemaLifecycle, state => state.availableBuildId);
	const shouldReload = isChunk || Boolean(availableBuildId && availableBuildId !== WEB_BUILD_ID);
	useChunkErrorDiscovery(isChunk);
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
					<Button onClick={() => { void reloadForLatestDocument(); }} size="lg" className="h-11 px-5">
						Reload
					</Button>
				) : (
					<Button onClick={reset} size="lg" className="h-11 px-5">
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

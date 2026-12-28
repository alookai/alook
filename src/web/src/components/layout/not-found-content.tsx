"use client";

import { buttonVariants } from "@/components/ui/button";
import { TypewriterStatusPage } from "./typewriter-status-page";

export function NotFoundContent({
	hardHomeNavigation = false,
	homeHref,
}: {
	hardHomeNavigation?: boolean;
	homeHref?: string;
}) {
	return (
		<TypewriterStatusPage
			from="postmaster@alook.ai"
			subject="Undeliverable — page not found"
			body="The page you're looking for doesn't exist or has been moved. Check the address and try again."
			homeHref={homeHref}
			hardHomeNavigation={hardHomeNavigation}
			homeVariant="default"
			homeClassName={buttonVariants({ size: "lg", className: "mt-8 h-11 px-5" })}
			homeContent={
				<>
					<svg
						width="14"
						height="14"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						strokeWidth="2.5"
						strokeLinecap="round"
						strokeLinejoin="round"
					>
						<path d="M19 12H5M12 19l-7-7 7-7" />
					</svg>
					Go home
				</>
			}
		/>
	);
}

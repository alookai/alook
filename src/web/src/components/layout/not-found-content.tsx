"use client";

import { common_go_home } from "#paraglide/messages/common_go_home";
import { errors_not_found_body } from "#paraglide/messages/errors_not_found_body";
import { errors_not_found_subject } from "#paraglide/messages/errors_not_found_subject";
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
			subject={errors_not_found_subject()}
			body={errors_not_found_body()}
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
					{common_go_home()}
				</>
			}
		/>
	);
}

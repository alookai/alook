"use client";

import type { ReactNode } from "react";
import { common_email_from_label } from "#paraglide/messages/common_email_from_label";
import { common_email_subject_label } from "#paraglide/messages/common_email_subject_label";
import { common_email_to_label } from "#paraglide/messages/common_email_to_label";
import { errors_status_email_to_you } from "#paraglide/messages/errors_status_email_to_you";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { isTauri } from "@alook/shared/mode";
import technostalgia from "@/components/brand/technostalgia";
import { TypewriterVisual } from "@/components/brand/typewriter-visual";
import { useHydratedClient } from "@/hooks/use-hydrated-client";
import { resolveErrorHomeHref } from "@/lib/native-app-routes";

const INK_COLOR = "var(--tn-text, #1f1a15)";

export function TypewriterStatusPage({
	from,
	subject,
	body,
	homeHref,
	hardHomeNavigation,
	homeVariant,
	homeClassName,
	homeContent,
	primaryAction,
}: {
	from: string;
	subject: string;
	body: string;
	homeHref?: string;
	hardHomeNavigation: boolean;
	homeVariant: "default" | "secondary";
	homeClassName: string;
	homeContent: ReactNode;
	primaryAction?: ReactNode;
}) {
	const pathname = usePathname();
	const hydrated = useHydratedClient();
	const resolvedHomeHref = resolveErrorHomeHref(homeHref, pathname, hydrated && isTauri());
	const linkProps = {
		href: resolvedHomeHref,
		"data-variant": homeVariant,
		"data-size": "lg",
		className: homeClassName,
	};
	const homeLink = hardHomeNavigation ? (
		<a {...linkProps}>{homeContent}</a>
	) : (
		<Link {...linkProps}>{homeContent}</Link>
	);

	return (
		<div
			className={[
				technostalgia.theme,
				"landing flex min-w-0 w-full flex-1 flex-col items-center justify-center overflow-x-clip px-6",
			].join(" ")}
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
									color: INK_COLOR,
									lineHeight: 1.7,
									borderBottom: "1px solid var(--tn-line, oklch(0.15 0.01 55 / 10%))",
									paddingBottom: "10px",
									marginBottom: "12px",
								}}
							>
								<div className="tw-email-line">
									<span style={{ color: INK_COLOR }}>{common_email_from_label()}</span> {from}
								</div>
								<div className="tw-email-line">
									<span style={{ color: INK_COLOR }}>{common_email_to_label()}</span> {errors_status_email_to_you()}
								</div>
								<div className="tw-email-line">
									<span style={{ color: INK_COLOR }}>{common_email_subject_label()}</span> {subject}
								</div>
							</div>
							<div
								className="tw-email-body"
								style={{
									fontFamily: "var(--font-sans)",
									color: INK_COLOR,
									fontSize: "17px",
									lineHeight: 1.6,
								}}
							>
								{body}
							</div>
						</>
					}
				/>
			</div>
			{primaryAction ? (
				<div className="mt-8 flex items-center gap-4">
					{primaryAction}
					{homeLink}
				</div>
			) : (
				homeLink
			)}
		</div>
	);
}

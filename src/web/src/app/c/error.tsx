"use client";

import { ErrorContent } from "@/components/layout/error-content";
import { NATIVE_APP_HOME_PATH } from "@/lib/native-app-routes";

export default function CommunityError({
	error,
	reset,
}: {
	error: Error & { digest?: string };
	reset: () => void;
}) {
	return <ErrorContent error={error} reset={reset} homeHref={NATIVE_APP_HOME_PATH} boundary="community_error" />;
}

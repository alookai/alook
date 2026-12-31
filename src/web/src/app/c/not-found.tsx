import type { Metadata } from "next";
import { errors_not_found_meta_desc } from "#paraglide/messages/errors_not_found_meta_desc";
import { errors_not_found_meta_title } from "#paraglide/messages/errors_not_found_meta_title";
import { NotFoundContent } from "@/components/layout/not-found-content";
import { NATIVE_APP_HOME_PATH } from "@/lib/native-app-routes";

export const metadata: Metadata = {
	title: errors_not_found_meta_title(),
	description: errors_not_found_meta_desc(),
	robots: { index: false, follow: false },
};

export default function CommunityNotFound() {
	return <NotFoundContent homeHref={NATIVE_APP_HOME_PATH} />;
}

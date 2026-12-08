import type { Metadata } from "next";
import { NotFoundContent } from "@/components/layout/not-found-content";
import { NATIVE_APP_HOME_PATH } from "@/lib/native-app-routes";

export const metadata: Metadata = {
	title: "Page Not Found",
	description: "The page you're looking for doesn't exist or has been moved.",
	robots: { index: false, follow: false },
};

export default function CommunityNotFound() {
	return <NotFoundContent homeHref={NATIVE_APP_HOME_PATH} />;
}

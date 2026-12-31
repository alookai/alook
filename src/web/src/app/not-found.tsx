import "@/app/public-utilities.css";
import type { Metadata } from "next";
import { errors_not_found_meta_desc } from "#paraglide/messages/errors_not_found_meta_desc";
import { errors_not_found_meta_title } from "#paraglide/messages/errors_not_found_meta_title";
import { NotFoundContent } from "@/components/layout/not-found-content";

export const metadata: Metadata = {
  title: errors_not_found_meta_title(),
  description: errors_not_found_meta_desc(),
  robots: { index: false, follow: true },
};

export default function NotFound() {
	return <NotFoundContent />;
}

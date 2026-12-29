import type { Metadata, Viewport } from "next";
import * as m from "#paraglide/messages";
import { BRAND_DESCRIPTION, BRAND_SLOGAN, BRAND_TITLE } from "@/lib/brand-copy";
import { ALOOK_ORGANIZATION } from "@/lib/seo/entities";

export const SITE_URL = "https://alook.ai";
export const SITE_OG_IMAGE_URL = "/social/readme-card-5bd18df22853.png";
export const SITE_OG_IMAGE = {
	url: SITE_OG_IMAGE_URL,
	width: 1200,
	height: 630,
	alt: BRAND_TITLE,
};

export const siteViewport: Viewport = {
	width: "device-width",
	initialScale: 1,
	viewportFit: "cover",
	interactiveWidget: "resizes-visual",
};

export const communityViewport: Viewport = {
	...siteViewport,
	maximumScale: 1,
	userScalable: false,
};

export const siteMetadata: Metadata = {
	metadataBase: new URL(SITE_URL),
	title: {
		default: BRAND_TITLE,
		template: m.seo_site_title_template(),
	},
	description: BRAND_DESCRIPTION,
	icons: {
		icon: [{ url: "/favicon.ico", type: "image/x-icon" }],
		apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
	},
	openGraph: {
		type: "website",
		siteName: m.brand_name(),
		title: BRAND_TITLE,
		description: BRAND_DESCRIPTION,
		url: SITE_URL,
		images: [SITE_OG_IMAGE],
	},
	twitter: {
		card: "summary_large_image",
		site: "@alook_ai",
		title: BRAND_TITLE,
		description: BRAND_DESCRIPTION,
		images: [SITE_OG_IMAGE_URL],
	},
	alternates: {
		canonical: SITE_URL,
		types: {
			"text/markdown": "/llms.txt",
		},
	},
};

export const siteStructuredData = [
	{
		"@context": "https://schema.org",
		"@type": "WebApplication",
		name: m.brand_name(),
		url: SITE_URL,
		description: BRAND_DESCRIPTION,
		applicationCategory: "DeveloperApplication",
		operatingSystem: "All",
		offers: {
			"@type": "Offer",
			price: "0",
			priceCurrency: "USD",
		},
	},
	{
		"@context": "https://schema.org",
		...ALOOK_ORGANIZATION,
		slogan: BRAND_SLOGAN,
	},
];

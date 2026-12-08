import type { Metadata, Viewport } from "next";
import { AnalyticsConsent } from "@/components/runtime/analytics-consent";
import { ServiceWorkerRegistration } from "@/components/runtime/service-worker-registration";
import { caveat, dmMono, dmSans, instrumentSerif, literata, vt323 } from "@/app/fonts";
import { BRAND_CJK_FONT_STYLESHEET_HREF, brandCjkFontBootstrapScript } from "@/lib/brand-cjk-font";
import { ThemeColorSync } from "@/components/theme/theme-color-sync";
import { ThemeProvider } from "@/components/theme/theme-provider";
import { siteMetadata, siteStructuredData, siteViewport } from "@/lib/seo/site-metadata";
import "./globals.css";

export const viewport: Viewport = siteViewport;
export const metadata: Metadata = siteMetadata;

export default function BlogRootLayout({
	children,
}: Readonly<{
	children: React.ReactNode;
}>) {
	return (
		<html
			lang="en"
			className={`${dmSans.variable} ${dmMono.variable} ${instrumentSerif.variable} ${caveat.variable} ${vt323.variable} ${literata.variable} h-full antialiased`}
			suppressHydrationWarning
		>
			<head>
				<script dangerouslySetInnerHTML={{ __html: brandCjkFontBootstrapScript }} />
				<noscript>
					<link rel="stylesheet" href={BRAND_CJK_FONT_STYLESHEET_HREF} />
				</noscript>
				<link rel="manifest" href="/manifest.json" />
				<meta name="mobile-web-app-capable" content="yes" />
				<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
			</head>
			<body className="blog-shell min-h-full flex flex-col">
				<script
					type="application/ld+json"
					dangerouslySetInnerHTML={{ __html: JSON.stringify(siteStructuredData) }}
				/>
				<ThemeProvider attribute={["class", "data-tn-mode"]} defaultTheme="system" enableSystem>
					<ThemeColorSync />
					{children}
        <AnalyticsConsent />
				</ThemeProvider>
				<ServiceWorkerRegistration />
			</body>
		</html>
	);
}

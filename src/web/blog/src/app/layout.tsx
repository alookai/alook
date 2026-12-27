import type { Metadata, Viewport } from "next";
import { AnalyticsConsent } from "@/components/runtime/analytics-consent";
import { ServiceWorkerRegistration } from "@/components/runtime/service-worker-registration";
import { caveat, dmMono, dmSans } from "@/app/fonts";
import { ThemeColorSync } from "@/components/theme/theme-color-sync";
import { ThemeProvider } from "@/components/theme/theme-provider";
import { siteMetadata, siteStructuredData, siteViewport } from "@/lib/seo/site-metadata";
import { serializeJsonLd } from "@/lib/seo/json-ld";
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
			className={`${dmSans.variable} ${dmMono.variable} ${caveat.variable} h-full antialiased`}
			suppressHydrationWarning
		>
			<head>
				<link rel="manifest" href="/manifest.json" />
				<meta name="mobile-web-app-capable" content="yes" />
				<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
			</head>
			<body className="blog-shell min-h-full flex flex-col">
				{siteStructuredData.map((schema) => (
					<script
						key={schema["@type"]}
						type="application/ld+json"
						dangerouslySetInnerHTML={{ __html: serializeJsonLd(schema) }}
					/>
				))}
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

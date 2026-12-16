import "./globals.css";
import technostalgia from "@/components/brand/technostalgia";
import type { Metadata, Viewport } from "next";
import { CSPProvider } from "@base-ui/react/csp-provider";
import { AnalyticsConsent } from "@/components/runtime/analytics-consent";
import { ThemeProvider } from "@/components/theme/theme-provider";
import { ToasterProvider } from "@/components/runtime/toaster-provider";
import { MessageNotificationToaster } from "@/components/ui/toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { MockNetworkBanner } from "@/components/dev/mock-network-banner";
import { NativeKeyboardSync } from "@/hooks/use-native-keyboard";
import { NativeRouteContainmentGuard } from "@/hooks/use-native-route-guard";
import { TauriThemeSync } from "@/components/theme/tauri-theme-sync";
import { DesktopWindowCaptionFallback } from "@/components/desktop-chrome/desktop-window-caption-fallback";
import { ThemeColorSync } from "@/components/theme/theme-color-sync";
import { ServiceWorkerRegistration } from "@/components/runtime/service-worker-registration";
import { siteMetadata, siteStructuredData, siteViewport } from "@/lib/seo/site-metadata";
import { communityShellLayoutBootstrapScript } from "@/components/community/shell/shell-frame-geometry";
import { businessDocumentVersionBootstrapScript } from "@/lib/service-worker/business-upgrade";
import { DEFAULT_THEME_PACK_ID, THEME_MODE_ATTR, themePackBootstrapScript } from "@/lib/theme/registry";
import { textScaleBootstrapScript } from "@/lib/theme/text-scale";
import { ThemePackProvider } from "@/lib/theme/theme-context";
import { WEB_BUILD_ID } from "@/lib/web-build";
import { BRAND_CJK_FONT_STYLESHEET_HREF, brandCjkFontBootstrapScript } from "@/lib/brand-cjk-font";
import { caveat, dmMono, dmSans, instrumentSerif, literata, vt323 } from "./fonts";

export const viewport: Viewport = siteViewport;
export const metadata: Metadata = siteMetadata;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      data-alook-theme={DEFAULT_THEME_PACK_ID}
      className={`${dmSans.variable} ${dmMono.variable} ${instrumentSerif.variable} ${caveat.variable} ${vt323.variable} ${literata.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <head>
        <meta name="alook-web-build" content={WEB_BUILD_ID} />
        <script dangerouslySetInnerHTML={{ __html: businessDocumentVersionBootstrapScript }} />
        <script dangerouslySetInnerHTML={{ __html: communityShellLayoutBootstrapScript }} />
        <script dangerouslySetInnerHTML={{ __html: themePackBootstrapScript }} />
        <script dangerouslySetInnerHTML={{ __html: textScaleBootstrapScript }} />
        <script dangerouslySetInnerHTML={{ __html: brandCjkFontBootstrapScript }} />
        <noscript>
          <link rel="stylesheet" href={BRAND_CJK_FONT_STYLESHEET_HREF} />
        </noscript>
        <link rel="manifest" href="/manifest.json" />
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
        <script dangerouslySetInnerHTML={{ __html: `
          document.addEventListener('gesturestart', function(e) { e.preventDefault(); });
        `}} />
      </head>
      <body
        className={`${technostalgia.theme} min-h-full flex flex-col`}
      >
        <div data-slot="app-safe-bounds" aria-hidden className="app-safe-viewport app-safe-overlay-viewport pointer-events-none invisible fixed" />
        <div data-alook-native-caption="" data-tauri-drag-region="" aria-hidden className="app-native-caption" />
        <DesktopWindowCaptionFallback />
        <MockNetworkBanner />
        <ServiceWorkerRegistration />
        {siteStructuredData.map((schema) => (
          <script
            key={schema["@type"]}
            type="application/ld+json"
            dangerouslySetInnerHTML={{
              __html: JSON.stringify(schema),
            }}
          />
        ))}
        <ThemeProvider attribute={["class", THEME_MODE_ATTR, "data-tn-mode"]} defaultTheme="system" enableSystem>
          <ThemePackProvider>
            <CSPProvider disableStyleElements>
              <ThemeColorSync />
              <TauriThemeSync />
              <NativeKeyboardSync />
              <MessageNotificationToaster />
              <TooltipProvider>
                <NativeRouteContainmentGuard>{children}</NativeRouteContainmentGuard>
              </TooltipProvider>
              <ToasterProvider />
              <AnalyticsConsent />
            </CSPProvider>
          </ThemePackProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}

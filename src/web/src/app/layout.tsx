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
import { serializeJsonLd } from "@/lib/seo/json-ld";
import { communityShellLayoutBootstrapScript } from "@/components/community/shell/shell-frame-geometry";
import {
  DEFAULT_THEME_PACK_ID,
  THEME_MODE_ATTR,
  buildCleanWarmBodyClassBootstrapScript,
  buildThemePackBootstrapScript,
} from "@/lib/theme/registry-core";
import { textScaleBootstrapScript } from "@/lib/theme/text-scale";
import { webviewGestureContainmentBootstrapScript } from "@/lib/native-app-routes";
import { ThemePackProvider } from "@/lib/theme/theme-context";
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version";
import { locales as configuredLocales } from "#paraglide/runtime";
import {
  buildLocaleBootstrapScript,
  getBuildTimeLocale,
  isSupportedLocale,
} from "@/lib/i18n/locale";
import { buildPreHydrationBootGuardScript, WEB_BUILD_ID } from "@/lib/web-build";
import { caveat, dmMono, dmSans, literata } from "./fonts";

export const viewport: Viewport = siteViewport;
export const metadata: Metadata = siteMetadata;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const ssrLocale = getBuildTimeLocale();
  const activeLocales = configuredLocales.filter(isSupportedLocale);
  return (
    <html
      lang={ssrLocale}
      dir="ltr"
      data-alook-ssr-locale={ssrLocale}
      data-alook-theme={DEFAULT_THEME_PACK_ID}
      className={`${dmSans.variable} ${dmMono.variable} ${caveat.variable} ${literata.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <head>
        <meta name="alook-web-build" content={WEB_BUILD_ID} />
        <script
          dangerouslySetInnerHTML={{
            __html: buildPreHydrationBootGuardScript(WEB_BUILD_ID, BUSINESS_SCHEMA_VERSION),
          }}
        />
        <script
          dangerouslySetInnerHTML={{
            __html: buildLocaleBootstrapScript(ssrLocale, activeLocales),
          }}
        />
        <script dangerouslySetInnerHTML={{ __html: communityShellLayoutBootstrapScript }} />
        <script dangerouslySetInnerHTML={{ __html: buildThemePackBootstrapScript() }} />
        <script dangerouslySetInnerHTML={{ __html: textScaleBootstrapScript }} />
        <link rel="manifest" href="/manifest.json" />
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
        <script dangerouslySetInnerHTML={{ __html: webviewGestureContainmentBootstrapScript }} />
      </head>
      <body
        className={`${technostalgia.theme} min-h-full flex flex-col`}
        suppressHydrationWarning
      >
        <script dangerouslySetInnerHTML={{ __html: buildCleanWarmBodyClassBootstrapScript(technostalgia.theme) }} />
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
              __html: serializeJsonLd(schema),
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

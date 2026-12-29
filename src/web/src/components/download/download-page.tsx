/* eslint-disable @next/next/no-html-link-for-pages -- Product entrances require a new document to unload public tracking. */

import Image from "next/image"
import * as m from "#paraglide/messages"
import { ArrowDown, ArrowUpRight, Globe, Monitor, Smartphone } from "lucide-react"
import { SiApple, SiLinux, SiAndroid, SiGoogleplay } from "@icons-pack/react-simple-icons"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import { LandingFooter } from "@/components/home/landing-footer"
import { LandingPoster, LandingReachPoster } from "@/components/home/landing-reach-frame"
import {
  ALOOK_RELEASES_URL,
  DOWNLOAD_TARGETS,
  IOS_TESTFLIGHT_URL,
  LINUX_ARM64_TARGET_IDS,
  hasLinuxArm64Installers,
  type DownloadEnvironment,
} from "@/lib/download-platforms"
import type { DownloadCatalog } from "@/lib/download-catalog"
import { DownloadCurrentPlatform } from "./download-current-platform"
import { DesktopPlatformIcon } from "@/components/home/hero-download-cta"
import { trackDesktopDownloadClicked } from "@/lib/analytics"
import landing from "@/components/home/landing-page.module.css"
import styles from "./download-page.module.css"
import { buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { HandAccent } from "@/components/brand/hand-accent"

const INSTALLER = cn(buttonVariants({ variant: "secondary" }), "h-auto min-h-13 w-full justify-between gap-4 px-4 py-2 text-left whitespace-normal")

const PRIMARY = buttonVariants({ size: "lg" }) + " h-12 px-5 text-sm"
const SECONDARY = buttonVariants({ size: "lg", variant: "secondary" }) + " h-12 px-5 text-sm"

function InstallerChoices({ platform, catalog, loading = false, showLinuxArm64 = false }: { platform: "macos" | "windows" | "linux" | "android"; catalog: DownloadCatalog; loading?: boolean; showLinuxArm64?: boolean }) {
  const targets = DOWNLOAD_TARGETS.filter(target =>
    target.platform === platform && (showLinuxArm64 || !LINUX_ARM64_TARGET_IDS.has(target.id)),
  )
  return <ul className={styles.installers}>
    {targets.map(target => {
      const installer = catalog.installers.find(item => item.id === target.id)
      return <li key={target.id}>
        {installer ? <a href={installer.url} onClick={() => trackDesktopDownloadClicked({ surface: "download_page", platform, delivery: "direct_installer" })} data-variant="secondary" className={`${INSTALLER} ${styles.installer}`}>
          <span><strong>{target.label}</strong><small className="tabular-nums">{target.format} · v{installer.version} · {(installer.bytes / 1_000_000).toFixed(1)}{"\u00A0"}MB</small></span>
          <ArrowDown size={18} aria-hidden="true" />
        </a> : (
          <span className={styles.unavailable}>
            <strong>{target.label} · {target.format}</strong>
            <small>{loading ? m.download_state_loading() : m.download_state_unavailable()}</small>
          </span>
        )}
      </li>
    })}
  </ul>
}

export function DownloadPageView({ catalog, initialEnvironment, loading = false }: { catalog: DownloadCatalog; initialEnvironment?: DownloadEnvironment; loading?: boolean }) {
  const showLinuxArm64 = hasLinuxArm64Installers(catalog.installers)
  return <div className={`landing ${landing.page} ${styles.page}`}>
    <PublicSiteHeader currentPath="/download" />
    <main>
      <section className={`${landing.siteContainer} ${styles.hero}`} aria-labelledby="download-heading">
        <div className={styles.heroCopy}>
          <p className={styles.eyebrow}>{m.download_hero_eyebrow()}</p>
          <h1 id="download-heading">
            {m.download_hero_heading_prefix()}
            <HandAccent>{m.brand_name()}</HandAccent>{" "}
            <br />
            {m.download_hero_heading_suffix()}
          </h1>
          <p className={styles.intro}>{m.download_hero_intro()}</p>
          <div className={styles.heroActions}>
            <DownloadCurrentPlatform
              installers={catalog.installers}
              initialEnvironment={initialEnvironment}
            />
            <a data-variant="secondary" className={SECONDARY} href="/c/me">
              <Globe size={18} aria-hidden="true" />
              {m.download_hero_open_browser()}
              <ArrowUpRight size={16} aria-hidden="true" />
            </a>
          </div>
          <a className={styles.textLink} href="#desktop">
            {m.download_hero_see_platforms()} <ArrowDown size={14} aria-hidden="true" />
          </a>
        </div>
        <div className={styles.heroMedia} role="group" aria-label={m.download_hero_media_aria()}>
          <div className={styles.characters} aria-hidden="true">
            {["purple", "teal", "red", "blue"].map(color => (
              <Image key={color} src={`/download/character-${color}.svg`} width={80} height={80} alt="" />
            ))}
          </div>
          <LandingReachPoster />
        </div>
      </section>

      <section id="desktop" className={styles.desktop} aria-labelledby="desktop-heading">
        <div className={landing.siteContainer}>
          <div className={styles.sectionLead}>
            <p className={styles.eyebrow}>
              <Monitor size={16} aria-hidden="true" />
              {m.download_desktop_eyebrow()}
            </p>
            <h2 id="desktop-heading">
              {m.download_desktop_heading_prefix()}
              <HandAccent>{m.download_desktop_heading_accent()}</HandAccent>
            </h2>
            <p>{m.download_desktop_subline()}</p>
          </div>
          <div className={styles.desktopBody}>
            <div className={styles.desktopMedia} role="img" aria-label={m.download_desktop_media_aria()}>
              <LandingPoster
                poster="/landing/posters/machine.webp"
                darkPoster="/landing/posters/machine-dark.webp"
                width={1120}
                height={660}
              />
            </div>
            <div className={styles.platformList}>
              <details className={styles.platform} id="macos" open>
                <summary>
                  <SiApple size={23} aria-hidden="true" />
                  <h3>{m.download_platform_macos()}</h3>
                  <span>{m.download_macos_choose_chip()}</span>
                </summary>
                <InstallerChoices platform="macos" catalog={catalog} loading={loading} />
              </details>
              <details className={styles.platform} id="windows" open>
                <summary>
                  <DesktopPlatformIcon platform="windows" className="size-5" />
                  <h3>{m.download_platform_windows()}</h3>
                  <span>{m.download_arch_x64()}</span>
                </summary>
                <InstallerChoices platform="windows" catalog={catalog} loading={loading} />
              </details>
              <details className={styles.platform} id="linux" open>
                <summary>
                  <SiLinux size={23} aria-hidden="true" />
                  <h3>{m.download_platform_linux()}</h3>
                  <span>{showLinuxArm64 ? m.download_linux_arch_all() : m.download_arch_x64()}</span>
                </summary>
                <InstallerChoices
                  platform="linux"
                  catalog={catalog}
                  loading={loading}
                  showLinuxArm64={showLinuxArm64}
                />
              </details>
            </div>
          </div>
          <p className={styles.releaseNote}>
            {!loading && catalog.unavailable
              ? m.download_release_note_unavailable()
              : m.download_release_note_fallback()}
            <a href={ALOOK_RELEASES_URL}>
              {m.download_release_note_link()} <ArrowUpRight size={14} aria-hidden="true" />
            </a>
          </p>
        </div>
      </section>

      <section id="mobile" className={`${landing.siteContainer} ${styles.mobile}`} aria-labelledby="mobile-heading">
        <div className={styles.phoneMedia} role="img" aria-label={m.download_mobile_media_aria()}>
          <LandingPoster
            poster="/landing/posters/mobile.webp"
            darkPoster="/landing/posters/mobile-dark.webp"
            width={390}
            height={788}
          />
        </div>
        <div className={styles.mobileCopy}>
          <p className={styles.eyebrow}>
            <Smartphone size={16} aria-hidden="true" />
            {m.download_mobile_eyebrow()}
          </p>
          <h2 id="mobile-heading">
            {m.download_mobile_heading_prefix()}
            <HandAccent>{m.download_mobile_heading_accent()}</HandAccent>
          </h2>
          <p>{m.download_mobile_subline()}</p>
          <div className={styles.stores} role="group" aria-label={m.download_stores_aria()}>
            <a
              className={styles.store}
              href="https://apps.apple.com/app/alook-ai/id6808140039"
              onClick={() =>
                trackDesktopDownloadClicked({
                  surface: "download_page",
                  platform: "ios",
                  delivery: "store_link",
                })
              }
            >
              <SiApple size={24} aria-hidden="true" />
              <span>{m.download_store_app_store()}</span>
            </a>
            <a
              className={styles.store}
              href="https://play.google.com/store/apps/details?id=ai.alook.android"
              onClick={() =>
                trackDesktopDownloadClicked({
                  surface: "download_page",
                  platform: "android",
                  delivery: "store_link",
                })
              }
            >
              <SiGoogleplay size={24} aria-hidden="true" />
              <span>{m.download_store_google_play()}</span>
            </a>
          </div>
          <div className={styles.mobileDownload}>
            <h3>
              <Image src="/download/testflight.png" width={21} height={21} alt="" />
              {m.download_ios_testflight_heading()}
            </h3>
            <ul className={styles.installers}>
              <li>
                <a
                  data-variant="secondary"
                  className={`${INSTALLER} ${styles.installer}`}
                  href={IOS_TESTFLIGHT_URL}
                  onClick={() =>
                    trackDesktopDownloadClicked({
                      surface: "download_page",
                      platform: "ios",
                      delivery: "store_link",
                    })
                  }
                >
                  <span>
                    <strong>{m.download_ios_testflight_devices()}</strong>
                    <small>{m.download_ios_public_beta()}</small>
                  </span>
                  <ArrowUpRight size={18} aria-hidden="true" />
                </a>
              </li>
            </ul>
          </div>
          <div id="android" className={styles.mobileDownload}>
            <h3>
              <SiAndroid size={21} aria-hidden="true" />
              {m.download_android_apk_heading()}
            </h3>
            <InstallerChoices platform="android" catalog={catalog} loading={loading} />
          </div>
        </div>
      </section>

      <section className={styles.browser} aria-labelledby="browser-heading">
        <div className={landing.siteContainer}>
          <p className={styles.eyebrow}>{m.download_browser_eyebrow()}</p>
          <h2 id="browser-heading">
            {m.download_browser_heading_prefix()}
            <HandAccent>{m.download_browser_heading_accent()}</HandAccent>
          </h2>
          <p>{m.download_browser_subline()}</p>
          <a data-variant="default" className={PRIMARY} href="/c/me">
            {m.common_open_alook()}
            <ArrowUpRight size={18} aria-hidden="true" />
          </a>
          <a className={styles.textLink} href="https://alook.ai/c/invite/nC7ax53lwm">
            {m.download_browser_cta_help()}
          </a>
        </div>
      </section>
    </main>
    <LandingFooter />
  </div>
}

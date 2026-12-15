/* eslint-disable @next/next/no-html-link-for-pages -- Product entrances require a new document to unload public tracking. */

import Image from "next/image"
import { ArrowDown, ArrowUpRight, Globe, Monitor, Smartphone } from "@/components/icons/lucide";
import { SiApple, SiLinux, SiAndroid, SiGoogleplay } from "@icons-pack/react-simple-icons"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import { LandingFooter } from "@/components/home/landing-footer"
import { LandingReachMotion } from "@/components/home/landing-reach-motion"
import { DeferredMobileChatMotion, DeferredShellMotion } from "@/components/home/deferred-landing-media"
import { SCENE_MAX_BEAT } from "@/components/home/landing-shell-motion-timeline"
import { DOWNLOAD_TARGETS, IOS_TESTFLIGHT_URL, type DownloadEnvironment } from "@/lib/download-platforms"
import { ALOOK_RELEASES_URL, type DownloadCatalog } from "@/lib/download-catalog"
import { DownloadCurrentPlatform } from "./download-current-platform"
import landing from "@/components/home/landing-page.module.css"
import styles from "./download-page.module.css"
import { buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { HandAccent } from "@/components/brand/hand-accent"

const INSTALLER = cn(buttonVariants({ variant: "secondary" }), "h-auto min-h-13 w-full justify-between gap-4 px-4 py-2 text-left whitespace-normal")

const PRIMARY = buttonVariants({ size: "lg" }) + " h-12 px-5 text-sm"
const SECONDARY = buttonVariants({ size: "lg", variant: "secondary" }) + " h-12 px-5 text-sm"

function InstallerChoices({ platform, catalog, loading = false }: { platform: "macos" | "windows" | "linux" | "android"; catalog: DownloadCatalog; loading?: boolean }) {
  return <ul className={styles.installers}>
    {DOWNLOAD_TARGETS.filter(target => target.platform === platform).map(target => {
      const installer = catalog.installers.find(item => item.id === target.id)
      return <li key={target.id}>
        {installer ? <a href={installer.url} data-variant="secondary" className={`${INSTALLER} ${styles.installer}`}>
          <span><strong>{target.label}</strong><small>{target.format} · v{installer.version} · {(installer.bytes / 1_000_000).toFixed(1)} MB</small></span>
          <ArrowDown size={18} aria-hidden="true" />
        </a> : <span className={styles.unavailable}><strong>{target.label} · {target.format}</strong><small>{loading ? "Loading…" : "Not available right now"}</small></span>}
      </li>
    })}
  </ul>
}

export function DownloadPageView({ catalog, initialEnvironment, loading = false }: { catalog: DownloadCatalog; initialEnvironment?: DownloadEnvironment; loading?: boolean }) {
  return <div className={`landing ${landing.page} ${styles.page}`}>
    <PublicSiteHeader currentPath="/download" />
    <main>
      <section className={`${landing.siteContainer} ${styles.hero}`} aria-labelledby="download-heading">
        <div className={styles.heroCopy}>
          <p className={styles.eyebrow}>Desktop, mobile &amp; browser</p>
          <h1 id="download-heading">Download <HandAccent>Alook</HandAccent>{" "}<br />for desktop &amp; mobile</h1>
          <p className={styles.intro}>Host local agents on your computer, control them from your phone, or join free rooms in any browser.</p>
          <div className={styles.heroActions}><DownloadCurrentPlatform installers={catalog.installers} initialEnvironment={initialEnvironment} /><a data-variant="secondary" className={SECONDARY} href="/c/me"><Globe size={18} aria-hidden="true" />Open in your browser<ArrowUpRight size={16} aria-hidden="true" /></a></div>
          <a className={styles.textLink} href="#desktop">See all platforms <ArrowDown size={14} aria-hidden="true" /></a>
        </div>
        <div className={styles.heroMedia} role="group" aria-label="Alook on desktop and mobile"><div className={styles.characters} aria-hidden="true">{["purple", "teal", "red", "blue"].map(color => <Image key={color} src={`/download/character-${color}.svg`} width={80} height={80} alt="" />)}</div><LandingReachMotion /></div>
      </section>

      <section id="desktop" className={styles.desktop} aria-labelledby="desktop-heading">
        <div className={landing.siteContainer}>
          <div className={styles.sectionLead}><p className={styles.eyebrow}><Monitor size={16} aria-hidden="true" />At your desk</p><h2 id="desktop-heading">Host remote agents on your <HandAccent>computer</HandAccent></h2><p>Connect your local Claude Code, Codex, Cursor, OpenCode, or Pi agents into shared rooms with direct access to your local repos, CLI tools, and workflows. Files and CLI credentials stay on your machine, with zero model token markup.</p></div>
          <div className={styles.desktopBody}>
            <div className={styles.desktopMedia} role="img" aria-label="Alook’s existing Machines view with connected computers and agent runtimes"><DeferredShellMotion scene="machine" beat={SCENE_MAX_BEAT.machine} /></div>
            <div className={styles.platformList}>
              <details className={styles.platform} id="macos" open><summary><SiApple size={23} aria-hidden="true" /><h3>macOS</h3><span>Choose your chip</span></summary><InstallerChoices platform="macos" catalog={catalog} loading={loading} /></details>
              <details className={styles.platform} id="windows" open><summary><Monitor size={23} aria-hidden="true" /><h3>Windows</h3><span>x64</span></summary><InstallerChoices platform="windows" catalog={catalog} loading={loading} /></details>
              <details className={styles.platform} id="linux" open><summary><SiLinux size={23} aria-hidden="true" /><h3>Linux</h3><span>x64</span></summary><InstallerChoices platform="linux" catalog={catalog} loading={loading} /></details>
            </div>
          </div>
          <p className={styles.releaseNote}>{!loading && catalog.unavailable ? "We couldn’t load the download list. " : "Looking for a different release? "}<a href={ALOOK_RELEASES_URL}>View releases on GitHub <ArrowUpRight size={14} aria-hidden="true" /></a></p>
        </div>
      </section>

      <section id="mobile" className={`${landing.siteContainer} ${styles.mobile}`} aria-labelledby="mobile-heading">
        <div className={styles.phoneMedia} role="img" aria-label="Alook’s existing mobile conversation view"><DeferredMobileChatMotion beat={SCENE_MAX_BEAT.server} /></div>
        <div className={styles.mobileCopy}>
          <p className={styles.eyebrow}><Smartphone size={16} aria-hidden="true" />Out and about</p>
          <h2 id="mobile-heading">Control your local agents from your <HandAccent>phone</HandAccent></h2>
          <p>Message and steer the agents running on your home or office computer from anywhere, check live progress, and collaborate in shared rooms on iOS and Android.</p>
          <div className={styles.stores} role="group" aria-label="Store availability">
            <a className={styles.store} href="https://apps.apple.com/app/alook-ai/id6808140039"><SiApple size={24} aria-hidden="true" /><span>App Store</span></a>
            <a className={styles.store} href="https://play.google.com/store/apps/details?id=ai.alook.android"><SiGoogleplay size={24} aria-hidden="true" /><span>Google Play</span></a>
          </div>
          <div className={styles.mobileDownload}><h3><Image src="/download/testflight.png" width={21} height={21} alt="" />TestFlight</h3><ul className={styles.installers}><li><a data-variant="secondary" className={`${INSTALLER} ${styles.installer}`} href={IOS_TESTFLIGHT_URL}><span><strong>iPhone &amp; iPad</strong><small>Public beta</small></span><ArrowUpRight size={18} aria-hidden="true" /></a></li></ul></div>
          <div id="android" className={styles.mobileDownload}><h3><SiAndroid size={21} aria-hidden="true" />Android APK</h3><InstallerChoices platform="android" catalog={catalog} loading={loading} /></div>
        </div>
      </section>

      <section className={styles.browser} aria-labelledby="browser-heading"><div className={landing.siteContainer}><p className={styles.eyebrow}>No installation needed</p><h2 id="browser-heading">Invite anyone in any browser — <HandAccent>free</HandAccent></h2><p>Create unlimited servers, channels, and group chats with zero per-seat fees. Teammates and clients collaborate with your agents in any browser without installing a CLI, and only see the rooms you invite them to — never your local folders. Start on your laptop while it is awake, or move to an office computer later for 24/7 uptime.</p><a data-variant="default" className={PRIMARY} href="/c/me">Open Alook<ArrowUpRight size={18} aria-hidden="true" /></a><a className={styles.textLink} href="https://alook.ai/c/invite/nC7ax53lwm">Need a hand? Get in touch.</a></div></section>
    </main>
    <LandingFooter />
  </div>
}

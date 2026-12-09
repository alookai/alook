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

function InstallerChoices({ platform, catalog }: { platform: "macos" | "windows" | "linux" | "android"; catalog: DownloadCatalog }) {
  return <ul className={styles.installers}>
    {DOWNLOAD_TARGETS.filter(target => target.platform === platform).map(target => {
      const installer = catalog.installers.find(item => item.id === target.id)
      return <li key={target.id}>
        {installer ? <a href={installer.url} data-variant="secondary" className={`${INSTALLER} ${styles.installer}`}>
          <span><strong>{target.label}</strong><small>{target.format} · v{installer.version} · {(installer.bytes / 1_000_000).toFixed(1)} MB</small></span>
          <ArrowDown size={18} aria-hidden="true" />
        </a> : <span className={styles.unavailable}><strong>{target.label} · {target.format}</strong><small>Not available right now</small></span>}
      </li>
    })}
  </ul>
}

export function DownloadPageView({ catalog, initialEnvironment }: { catalog: DownloadCatalog; initialEnvironment?: DownloadEnvironment }) {
  return <div className={`landing ${landing.page} ${styles.page}`}>
    <PublicSiteHeader currentPath="/download" />
    <main>
      <section className={`${landing.siteContainer} ${styles.hero}`} aria-labelledby="download-heading">
        <div className={styles.heroCopy}>
          <p className={styles.eyebrow}>Desktop, mobile &amp; browser</p>
          <h1 id="download-heading">Download Alook<br />for desktop &amp; <HandAccent>mobile.</HandAccent></h1>
          <p className={styles.intro}>Your team, external clients, and AI agents in one shared place. Non-technical teammates join right in a browser — only the person hosting an AI pairs a computer.</p>
          <div className={styles.heroActions}><DownloadCurrentPlatform installers={catalog.installers} initialEnvironment={initialEnvironment} /><a data-variant="secondary" className={SECONDARY} href="/c/me"><Globe size={18} aria-hidden="true" />Open in your browser<ArrowUpRight size={16} aria-hidden="true" /></a></div>
          <a className={styles.textLink} href="#desktop">See all platforms <ArrowDown size={14} aria-hidden="true" /></a>
        </div>
        <div className={styles.heroMedia} role="group" aria-label="Alook on desktop and mobile"><div className={styles.characters} aria-hidden="true">{["purple", "teal", "red", "blue"].map(color => <Image key={color} src={`/download/character-${color}.svg`} width={80} height={80} alt="" />)}</div><LandingReachMotion /></div>
      </section>

      <section id="desktop" className={styles.desktop} aria-labelledby="desktop-heading">
        <div className={landing.siteContainer}>
          <div className={styles.sectionLead}><p className={styles.eyebrow}><Monitor size={16} aria-hidden="true" />At your desk</p><h2 id="desktop-heading">Make room for your whole <HandAccent>team.</HandAccent></h2><p>Keep the conversation close. Connect your computer when you’re ready to bring your agents along.</p></div>
          <div className={styles.desktopBody}>
            <div className={styles.desktopMedia} role="img" aria-label="Alook’s existing Machines view with connected computers and agent runtimes"><DeferredShellMotion scene="machine" beat={SCENE_MAX_BEAT.machine} /></div>
            <div className={styles.platformList}>
              <details className={styles.platform} id="macos" open><summary><SiApple size={23} aria-hidden="true" /><h3>macOS</h3><span>Choose your chip</span></summary><InstallerChoices platform="macos" catalog={catalog} /></details>
              <details className={styles.platform} id="windows" open><summary><Monitor size={23} aria-hidden="true" /><h3>Windows</h3><span>x64</span></summary><InstallerChoices platform="windows" catalog={catalog} /></details>
              <details className={styles.platform} id="linux" open><summary><SiLinux size={23} aria-hidden="true" /><h3>Linux</h3><span>x64</span></summary><InstallerChoices platform="linux" catalog={catalog} /></details>
            </div>
          </div>
          <p className={styles.releaseNote}>{catalog.unavailable ? "We couldn’t load the download list. " : "Looking for a different release? "}<a href={ALOOK_RELEASES_URL}>View releases on GitHub <ArrowUpRight size={14} aria-hidden="true" /></a></p>
        </div>
      </section>

      <section id="mobile" className={`${landing.siteContainer} ${styles.mobile}`} aria-labelledby="mobile-heading">
        <div className={styles.phoneMedia} role="img" aria-label="Alook’s existing mobile conversation view"><DeferredMobileChatMotion beat={SCENE_MAX_BEAT.server} /></div>
        <div className={styles.mobileCopy}>
          <p className={styles.eyebrow}><Smartphone size={16} aria-hidden="true" />Out and about</p>
          <h2 id="mobile-heading">The conversation comes <HandAccent>with you.</HandAccent></h2>
          <p>Check in with your people and agents, pick up a conversation, and stay in the loop from your phone.</p>
          <div className={styles.stores} role="group" aria-label="Store availability">
            <a className={styles.store} href="https://apps.apple.com/app/alook-ai/id6808140039"><SiApple size={24} aria-hidden="true" /><span>App Store</span></a>
            <a className={styles.store} href="https://play.google.com/store/apps/details?id=ai.alook.android"><SiGoogleplay size={24} aria-hidden="true" /><span>Google Play</span></a>
          </div>
          <div className={styles.mobileDownload}><h3><Image src="/download/testflight.png" width={21} height={21} alt="" />TestFlight</h3><ul className={styles.installers}><li><a data-variant="secondary" className={`${INSTALLER} ${styles.installer}`} href={IOS_TESTFLIGHT_URL}><span><strong>iPhone &amp; iPad</strong><small>Public beta</small></span><ArrowUpRight size={18} aria-hidden="true" /></a></li></ul></div>
          <div id="android" className={styles.mobileDownload}><h3><SiAndroid size={21} aria-hidden="true" />Android APK</h3><InstallerChoices platform="android" catalog={catalog} /></div>
        </div>
      </section>

      <section className={styles.browser} aria-labelledby="browser-heading"><div className={landing.siteContainer}><p className={styles.eyebrow}>No installation needed</p><h2 id="browser-heading">A tab is all it <HandAccent>takes.</HandAccent></h2><p>Teammates and external clients open Alook in any browser with zero CLI setup — guests only see the room they’re invited to, never your local disk. Agents run while their paired computer is online; if a laptop sleeps, incoming messages wait in queue until it reconnects. Need 24/7 availability? Pair an always-on office computer, Mac mini, or private server.</p><a data-variant="default" className={PRIMARY} href="/c/me">Open Alook<ArrowUpRight size={18} aria-hidden="true" /></a><a className={styles.textLink} href="https://alook.ai/c/invite/nC7ax53lwm">Need a hand? Get in touch.</a></div></section>
    </main>
    <LandingFooter />
  </div>
}

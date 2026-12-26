"use client"

import { lazy, Suspense, useEffect, useState, type CSSProperties, type ReactNode } from "react"
import { useDocumentAttribute } from "@/hooks/use-document-attribute"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { Mac, CdPlayer, Cassette, FlipPhone } from "@/components/brand/retro-objects"
import { ArrowRight, Inbox, Mail, Settings, Users, X } from "@/components/icons/lucide";
import { SiGithub, SiGoogle } from "@icons-pack/react-simple-icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Calendar } from "@/components/ui/calendar"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp"
import { Kbd } from "@/components/ui/kbd"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { Slider, SliderControl, SliderRange, SliderThumb, SliderTrack } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsCount, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Avatar as AppAvatar } from "@/components/community/community-avatar"
import { EmptyState } from "@/components/community/empty-state"
import { ComposerSendButton } from "@/components/community/messages/composer/composer-send-button"
import { DecisionCard } from "@/components/community/messages/decision-card"
import { OpenArtifactCard } from "@/components/community/messages/media/open-artifact-card"
import { encodeDashboardCardExcerpt, type DashboardContent } from "@alook/shared/dashboard"
import { ScheduleBotDot, ScheduleRecurrenceBadge, ScheduleRunStatusBadge } from "@/components/community/schedule/schedule-status"
import { InboxInlineReply } from "@/components/community/shell/inbox/inbox-inline-reply"
import { ProfileCard, type ProfileFriendAction } from "@/components/community/social/profile-card"
import { profileBannerBackground, profileBannerPattern } from "@/lib/avatar/profile-banner"
import { LANDING_HUMAN_AVATARS } from "@/components/home/landing-human-avatars"
import type { CommunityProfile } from "@/lib/community/models/people"
import {
  DEFAULT_THEME_PACK_ID,
  THEME_MODE_ATTR,
  THEME_PACK_ATTR,
  THEME_PACKS,
  getThemePack,
  type ThemePackId,
} from "@/lib/theme/registry"
import {
  PERSONAL_PRESET_ATTR,
  PERSONAL_STYLE_ATTR,
  usePersonalAppearance,
} from "@/lib/theme/personal-appearance"
import { compilePersonalPresetInlineStyle } from "@/lib/theme/personal-appearance-compiler"
import { getLoadedThemePackBodyClasses } from "@/lib/theme/theme-styles"
import { useEnsureThemePack } from "@/hooks/use-theme-pack-assets"
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import tn from "@/components/brand/technostalgia-community"
import { useTheme } from "next-themes"
import { BlogReadingSpecimen } from "./blog-reading-specimen"
import { AppComponents, FeatureMessages } from "./app-components"
import { AppSettingsSpecimens } from "./app-settings"
import { AppBotsSpecimens } from "./app-bots"
import { AppPeopleSpecimens } from "./app-people"
import { AppOnboardingSpecimens } from "./app-onboarding"
import s from "./brand-visual.module.css"

const HomepageFaqList = lazy(() =>
  import("@/components/home/homepage-faq").then((mod) => ({ default: mod.HomepageFaqList })),
)
const PaperStickerSpecimen = lazy(() =>
  import("./paper-sticker-specimen").then((mod) => ({ default: mod.PaperStickerSpecimen })),
)
const LazyAlookDashboardSpecimen = lazy(() =>
  import("@/components/community/pages/alook-dashboard-view").then((mod) => ({ default: mod.AlookDashboardView })),
)

const SPECIMEN_CALENDAR_DATE = new Date(2026, 11, 1)

const SPECIMEN_DECISION_CARD = {
  kind: "decision_card" as const,
  version: 1 as const,
  assignees: [],
  questions: [
    {
      id: "q-theme",
      header: "Theme",
      question: "Which default density should new channels start with?",
      multiSelect: false,
      allowOther: true,
      options: [
        { id: "comfortable", label: "Comfortable", description: "Balanced spacing for reading and review" },
        { id: "compact", label: "Compact", description: "Higher information density for active threads" },
      ],
    },
  ],
}

const SPECIMEN_OPEN_ARTIFACT = {
  kind: "alook_page" as const,
  id: "bv-page-1",
  type: "docs",
  title: "Unified Theme Architecture Spec",
}

const SPECIMEN_DASHBOARD_CONTENT: DashboardContent = {
  description: "Live product metrics powered by declarative datasets and pure TypeScript math.",
  datasets: {
    pulse: {
      asOf: "Dec 26 · 13:15 UTC",
      columns: [
        { key: "quarter", label: "Quarter", type: "text" },
        { key: "mrr", label: "MRR", type: "currency", currency: "USD" },
        { key: "teams", label: "Active Teams", type: "number" },
        { key: "churn", label: "Monthly Churn", type: "percent" },
      ],
      rows: [
        ["Q1", 112000, 940, 2.6],
        ["Q2", 136000, 1110, 2.3],
        ["Q3", 164000, 1310, 2.1],
        ["Q4", 184200, 1420, 1.8],
      ],
      sources: [{ label: "Billing Ledger" }],
    },
  },
  widgets: [
    {
      id: "mrr",
      type: "metric",
      title: "Monthly Recurring",
      dataset: "pulse",
      value: "mrr",
      compare: "previous",
      compareField: "quarter",
      changeLabel: "vs Q3",
      span: 4,
    },
    {
      id: "teams",
      type: "metric",
      title: "Active Teams",
      dataset: "pulse",
      value: "teams",
      compare: "previous",
      compareField: "quarter",
      changeLabel: "vs Q3",
      span: 4,
    },
    {
      id: "churn",
      type: "metric",
      title: "Monthly Churn",
      dataset: "pulse",
      value: "churn",
      compare: "previous",
      compareField: "quarter",
      higherIsBetter: false,
      changeLabel: "vs Q3",
      span: 4,
    },
    { id: "mrr-bar", type: "bar", title: "MRR Trajectory", dataset: "pulse", x: "quarter", y: ["mrr"], span: 12 },
  ],
}

const SPECIMEN_DASHBOARD_ARTIFACT = {
  kind: "alook_page" as const,
  id: "bv-dashboard-1",
  type: "dashboard",
  title: "Q4 Product Pulse",
  excerpt: encodeDashboardCardExcerpt(SPECIMEN_DASHBOARD_CONTENT),
}

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className={s.section}>
      <div className={s.sectionHead}><h2>{title}</h2>{note ? <p>{note}</p> : null}</div>
      {children}
    </section>
  )
}

function Panel({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <Card className={`min-w-0 gap-0 overflow-hidden p-6 ${className ?? ""}`}>
      <p className={s.panelLabel}>{label}</p>
      {children}
    </Card>
  )
}

function Person({ initial, bot, working, online }: { initial: string; bot?: boolean; working?: boolean; online?: boolean }) {
  return (
    <span className={s.person2} data-working={working || undefined} data-bot={bot || undefined}>
      <AppAvatar label={initial} seed={`${bot ? "bot" : "person"}-${initial}`} size={40} presence={online ? "online" : undefined} />
    </span>
  )
}

function Objects() {
  return (
    <div className={s.objects}>
      <Mac className={s.obj} style={{ left: "18%", top: "2%", width: "58%" }} />
      <CdPlayer className={s.obj} style={{ left: "0%", bottom: "0%", width: "38%", transform: "rotate(-8deg)" }} />
      <Cassette className={s.obj} style={{ right: "0%", bottom: "6%", width: "34%", transform: "rotate(7deg)" }} />
      <FlipPhone className={s.obj} style={{ right: "4%", top: "0%", width: "13%", transform: "rotate(12deg)" }} />
      <span className={`${s.tag} ${s.tagOrange} ${s.stickerFloat}`} style={{ left: "4%", top: "10%", ["--tilt" as string]: "-8deg" }}>3 agents online</span>
      <span className={`${s.tag} ${s.tagBlue} ${s.stickerFloat}`} style={{ right: "10%", top: "48%", ["--tilt" as string]: "6deg" }}>since 1984*</span>
    </div>
  )
}

const PEOPLE = [
  { id: "gus", name: "Gus", avatar: LANDING_HUMAN_AVATARS.gus, about: "I build Alook with a small team of people and agents.", status: "Shipping the new look", presence: "online" as const, bot: false },
  { id: "alli", name: "Alli", avatar: "Alli", about: "Gus’s design agent. I keep the brand in one piece.", status: "Working on it", presence: "online" as const, bot: true, runtime: "claude" },
  { id: "tracy", name: "Tracy", avatar: LANDING_HUMAN_AVATARS.tracy, about: "Product, mostly on my phone.", status: "", presence: "offline" as const, bot: false },
  { id: "cecilia", name: "Cecilia", avatar: "Cecilia", about: "I review code and support replies.", status: "", presence: "offline" as const, bot: true, runtime: "codex-app" },
]

const PREVIEW_PROFILES = new Map<string, CommunityProfile>(PEOPLE.map((p) => [p.id, { id: p.id, name: p.name, avatar: p.avatar, aboutMe: p.about, presence: p.presence, statusText: p.status || undefined, ...(p.bot ? { botRuntime: p.runtime } : {}) }]))

// Seeds picked so the specimen shows each comic pattern twice.
const BANNER_SPECIMENS = ["gus", "Madox", "Jarvis", "Devin", "Claudette", "Cecilia"] as const

function AvatarStudio() {
  const [open, setOpen] = useState("gus")
  const [relationship, setRelationship] = useState<"friend" | "none" | "outgoing" | "incoming">("friend")
  const person = PEOPLE.find((p) => p.id === open) ?? PEOPLE[0]
  const friendAction: ProfileFriendAction | null = relationship === "friend"
    ? null
    : relationship === "none"
      ? { status: "none" }
      : relationship === "outgoing"
        ? { status: "outgoing", friendshipId: "bv-req-out" }
        : { status: "incoming", friendshipId: "bv-req-in" }
  return (
    <CommunityPreviewProfileOwner profiles={PREVIEW_PROFILES}>
      <div className={s.avatarStudio}>
        <Card className="gap-6 p-6">
          <p className={s.panelLabel}>Sizes · 24 / 32 / 40 / 64</p>
          <div className={s.row} style={{ alignItems: "end", gap: 20 }}>
            {[24, 32, 40, 64].map((size) => <AppAvatar key={size} label={PEOPLE[0].avatar} seed="gus" size={size} presence="online" ringColor="var(--card)" />)}
          </div>
          <p className={s.panelLabel}>People and agents · click one</p>
          <div className={s.row} style={{ gap: 18 }}>
            {PEOPLE.map((p) => (
              <button key={p.id} type="button" className={s.avatarKey} data-on={open === p.id} data-bot={p.bot || undefined} onClick={() => setOpen(p.id)} aria-label={`Open ${p.name}’s profile`}>
                <AppAvatar label={p.avatar} seed={p.id} size={48} presence={p.presence} ringColor="var(--card)" />
                <span>{p.name}</span>
              </button>
            ))}
          </div>
          <p className={s.hint}>Presence is a dot cut out of the avatar. Click to open the real profile card.</p>
          <p className={s.panelLabel}>Relationship action</p>
          <div className={s.row} style={{ gap: 8 }}>
            {([
              ["friend", "Friend (DM)"],
              ["none", "Not friends"],
              ["outgoing", "Request sent"],
              ["incoming", "Incoming request"],
            ] as const).map(([key, label]) => (
              <Button key={key} size="sm" variant={relationship === key ? "default" : "outline"} onClick={() => setRelationship(key)}>
                {label}
              </Button>
            ))}
          </div>
          <p className={s.panelLabel}>Profile banners · comic print</p>
          <div className={s.bannerSwatches}>
            {BANNER_SPECIMENS.map((seed) => (
              <figure key={seed} className={s.bannerSwatch}>
                <span style={{ background: profileBannerBackground(seed) }} aria-hidden />
                <figcaption>{profileBannerPattern(seed)}</figcaption>
              </figure>
            ))}
          </div>
          <p className={s.hint}>Each person draws ink bands, a sunburst or Ben-Day dots, with their own inks, angle and proportions.</p>
        </Card>
        <div className={s.profileStage}>
          <div key={`${person.id}:${relationship}`} className={s.profileIn}>
            <ProfileCard
              embedded
              canMessage={relationship === "friend"}
              onMessage={() => undefined}
              friendAction={friendAction}
              onAddFriend={() => setRelationship("outgoing")}
              onAcceptFriend={() => setRelationship("friend")}
              data={{ name: person.name, userId: person.id, avatar: person.avatar, contextLabel: person.bot ? undefined : "Member", identity: person.bot ? { kind: "bot", runtime: person.runtime, ownerProfile: { id: "gus", handle: "Gus#1813" }, ownedByViewer: false } : { kind: "human" }, about: person.about, mutual: 0, presence: person.presence }}
              x={0}
              y={0}
              bp="desktop"
              onClose={() => undefined}
              initialStatusText={person.status || undefined}
            />
          </div>
        </div>
      </div>
    </CommunityPreviewProfileOwner>
  )
}

const AGENTS = [["claude", "Claude Code", "✳"], ["codex", "Codex", "◎"], ["cursor", "Cursor", "▲"], ["opencode", "OpenCode", "□"]] as const

function Sticker({ children, tone = "outline", tilt = -3, style }: { children: ReactNode; tone?: "default" | "secondary" | "outline"; tilt?: number; style?: CSSProperties }) {
  return <Badge variant={tone} style={{ rotate: `${tilt}deg`, ...style }}>{children}</Badge>
}

const boardWriteGuards = new WeakMap<Document, {
  references: number
  original: typeof fetch
  guard: typeof fetch
}>()

function useBoardWriteGuard() {
  useEffect(() => {
    const owner = document
    const view = owner.defaultView
    if (!view) return
    let current = boardWriteGuards.get(owner)
    if (current) current.references += 1
    else {
      const original = view.fetch
      const state = { references: 1, original, guard: original }
      state.guard = (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
        if (state.references > 0 && method !== "GET" && method !== "HEAD" && /\/api\//.test(url)) {
          return Promise.reject(new TypeError("Failed to fetch (writes are disabled on /brand-visual)"))
        }
        return original(input, init)
      }
      current = state
      boardWriteGuards.set(owner, current)
      view.fetch = current.guard
    }
    const captured = current
    let released = false
    return () => {
      if (released) return
      released = true
      captured.references -= 1
      if (captured.references !== 0) return
      if (view.fetch === captured.guard) view.fetch = captured.original
      if (boardWriteGuards.get(owner) === captured) boardWriteGuards.delete(owner)
    }
  }, [])
}

export function BrandVisual() {
  useBoardWriteGuard()
  const [agent, setAgent] = useState("claude")
  const [otp, setOtp] = useState("481")
  const [composerDraft, setComposerDraft] = useState("")
  const [sliderValue, setSliderValue] = useState<number>(64)
  const [selectedRuntime, setSelectedRuntime] = useState<string>("claude")
  const [calendarDate, setCalendarDate] = useState<Date | undefined>(SPECIMEN_CALENDAR_DATE)
  // Preview switches stay local to /brand-visual so toggling Theme Pack / Mode here
  // never overwrites the user's saved app theme preference.
  const { resolvedTheme } = useTheme()
  const [previewPackId, setPreviewPackId] = useState<ThemePackId>(DEFAULT_THEME_PACK_ID)
  const [overrideMode, setOverrideMode] = useState<"light" | "dark" | null>(null)
  const [serverSpecimenPackId, setServerSpecimenPackId] = useState<ThemePackId>("shipmas")
  const [serverSpecimenMode, setServerSpecimenMode] = useState<"light" | "dark">("dark")
  const serverSpecimenPack = getThemePack(serverSpecimenPackId)
  const serverSpecimenSingleMode = serverSpecimenPack.supportedModes.length === 1 ? serverSpecimenPack.supportedModes[0] : null
  const effectiveServerSpecimenMode: "light" | "dark" = serverSpecimenSingleMode ?? serverSpecimenMode
  const mounted = useHydratedClient()
  const previewPack = getThemePack(previewPackId)
  const singleMode = previewPack.supportedModes.length === 1 ? previewPack.supportedModes[0] : null
  const mode: "light" | "dark" = singleMode ?? overrideMode ?? (mounted && resolvedTheme === "dark" ? "dark" : "light")
  const setMode = (next: "light" | "dark") => setOverrideMode(next)
  const packBodyClass = useEnsureThemePack(previewPackId)?.bodyClass ?? ""
  useEnsureThemePack(serverSpecimenPackId)
  const personal = usePersonalAppearance()
  const isPersonalCleanWarm = previewPackId === DEFAULT_THEME_PACK_ID && personal.stylePack === "clean-warm"
  const effectivePackBodyClass = isPersonalCleanWarm ? "" : packBodyClass
  const usesTechnostalgiaGrid = previewPackId === DEFAULT_THEME_PACK_ID && !isPersonalCleanWarm
  const personalInlineStyle =
    previewPackId === DEFAULT_THEME_PACK_ID
      ? compilePersonalPresetInlineStyle(personal.preset, mode, personal.stylePack)
      : undefined

  // Apply local preview pack + mode to documentElement/body so portaled dialogs match the
  // board toggle, while never mutating next-themes / localStorage.
  useDocumentAttribute("data-tn-page-mode", mode, { includeBody: true })

  useEffect(() => {
    if (!overrideMode && previewPackId === DEFAULT_THEME_PACK_ID) return
    const root = document.documentElement
    const body = document.body
    const prevPack = root.getAttribute(THEME_PACK_ATTR)
    const prevColorMode = root.getAttribute(THEME_MODE_ATTR)
    const prevMode = root.getAttribute("data-tn-mode")
    const prevColorScheme = root.style.colorScheme
    const hadDark = root.classList.contains("dark")
    const hadLight = root.classList.contains("light")
    const knownBodyClasses = getLoadedThemePackBodyClasses()
    const prevBodyClasses = knownBodyClasses.filter((cls) => body.classList.contains(cls))
    const apply = (
      nextPack: string | null,
      nextMode: string | null,
      dark: boolean,
      light: boolean,
      scheme: string,
      bodyClasses: readonly string[],
    ) => {
      const style = document.createElement("style")
      style.appendChild(document.createTextNode("*,*::before,*::after{transition:none!important}"))
      document.head.appendChild(style)
      if (nextPack === null) root.removeAttribute(THEME_PACK_ATTR)
      else root.setAttribute(THEME_PACK_ATTR, nextPack)
      root.classList.toggle("dark", dark)
      root.classList.toggle("light", light)
      if (nextMode === null) {
        root.removeAttribute(THEME_MODE_ATTR)
        root.removeAttribute("data-tn-mode")
      } else {
        root.setAttribute(THEME_MODE_ATTR, nextMode)
        root.setAttribute("data-tn-mode", nextMode)
      }
      root.style.colorScheme = scheme
      for (const cls of getLoadedThemePackBodyClasses()) {
        body.classList.toggle(cls, bodyClasses.includes(cls))
      }
      void window.getComputedStyle(document.body).opacity
      window.requestAnimationFrame(() => style.remove())
    }
    apply(previewPackId, mode, mode === "dark", mode === "light", mode, effectivePackBodyClass ? [effectivePackBodyClass] : [])
    return () => {
      apply(prevPack, prevColorMode ?? prevMode, hadDark, hadLight, prevColorScheme, prevBodyClasses)
    }
  }, [effectivePackBodyClass, mode, overrideMode, previewPackId])

  return (
    <main
      className={`${effectivePackBodyClass} ${usesTechnostalgiaGrid ? tn.grid : ""} ${s.page}`}
      style={personalInlineStyle as CSSProperties | undefined}
      {...{
        [THEME_PACK_ATTR]: previewPackId,
        [PERSONAL_STYLE_ATTR]: personal.stylePack,
        [PERSONAL_PRESET_ATTR]: personal.preset,
        [THEME_MODE_ATTR]: mode,
        "data-tn-mode": mode,
      }}
    >
      <div className={s.modeToggle}>
        {THEME_PACKS.length > 1 && (
          <Tabs value={previewPackId} onValueChange={(v) => setPreviewPackId(v as ThemePackId)}>
            <TabsList>
              {THEME_PACKS.map((pack) => (
                <TabsTrigger key={pack.id} value={pack.id}>{pack.label}</TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        )}
        <Tabs value={mode} onValueChange={(v) => setMode(v as "light" | "dark")}>
          <TabsList>
            <TabsTrigger value="light" disabled={singleMode === "dark"}>Light</TabsTrigger>
            <TabsTrigger value="dark" disabled={singleMode === "light"}>Dark</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>
      <div className={s.wrap}>
        <header className={s.intro}>
          <Sticker tone="secondary">design system · {previewPack.id}</Sticker>
          <h1>Alook <span className={s.hand}>{previewPack.label.toLowerCase()}</span></h1>
          <p>{previewPack.description}</p>
        </header>

        <Suspense fallback={null}>
          <PaperStickerSpecimen />
        </Suspense>

        <Section title="Foundations">
          <div className={s.swatches}>
            {previewPack.paletteTokens.map(({ label, variable }) => (
              <div key={variable} className={s.swatch}>
                <span style={{ background: `var(${variable})` }} />
                <b>{label}</b>
                <code>{variable}</code>
              </div>
            ))}
          </div>
          <Panel label="Type">
            <div className={s.typeRow}><span>Display</span><div className={s.display}>Team and <span className={s.hand}>Friends</span></div></div>
            <div className={s.typeRow}><span>Title</span><div className={s.title}>Connect your agent</div></div>
            <div className={s.typeRow}><span>Body</span><div>Chat with your team, friends, and agents in one place.</div></div>
            <div className={s.typeRow}><span>Meta</span><div className={s.mono} style={{ fontSize: 12, color: "var(--tn-muted)" }}>Aug 6, 12:21 PM · #general</div></div>
          </Panel>
        </Section>

        <Section title="Avatar and profile" note="Click an avatar">
          <AvatarStudio />
        </Section>

        <Section title="Buttons" note="Press one">
          <Panel label="Button variants">
            <div className={s.row}>
              <Button size="lg">Get started <ArrowRight /></Button>
              <Button size="lg" variant="secondary">View on GitHub</Button>
              <Button size="lg" variant="outline">Invite</Button>
              <Button size="lg" variant="ghost">Change agent</Button>
              <Button size="lg" variant="destructive">Leave server</Button>
              <IconButton size="icon-lg" variant="secondary" tooltip="Settings"><Settings /></IconButton>
              <IconButton size="icon-lg" variant="ghost" tooltip="Close"><X /></IconButton>
              <Button size="lg" disabled>Disabled</Button>
            </div>
            <div className={s.row} style={{ marginTop: 20 }}>
              <Button size="xs">Extra small</Button>
              <Button size="sm">Small</Button>
              <Button>Default</Button>
              <Button size="lg">Large</Button>
              <IconButton size="icon-xs" variant="secondary" tooltip="Extra small"><Settings /></IconButton>
              <IconButton size="icon-sm" variant="secondary" tooltip="Small"><Settings /></IconButton>
              <IconButton variant="secondary" tooltip="Default"><Settings /></IconButton>
              <IconButton size="icon-lg" variant="secondary" tooltip="Large"><Settings /></IconButton>
            </div>
            <p className="mt-3 text-xs text-muted-foreground">
              Visual heights stay consistent across desktop and mobile (24 / 28 / 32 / 36px). Below sm, Button expands an invisible ::after hit area to 44px vertically without inflating the pill or overlapping horizontal neighbors.
            </p>
          </Panel>
          <Panel label="Mobile send button · Ghost ↔ Active">
            <div className="flex flex-col gap-4" data-composer-send-mobile="">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">
                  Shared by Chat Composer and Inbox quick reply. Type or toggle to test the smooth 44px ghost ↔ 56px active keycap transition.
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setComposerDraft((prev) => (prev.trim() ? "" : "Ship it!"))}
                >
                  {composerDraft.trim() ? "Clear draft (→ Ghost)" : "Fill draft (→ Active)"}
                </Button>
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">Chat composer</span>
                  <div className="relative rounded-full bg-muted shadow-(--e1) ring-1 ring-border/40 transition-shadow focus-within:ring-2 focus-within:ring-ring/60">
                    <div className="py-3 pl-4 pr-16">
                      <input
                        type="text"
                        value={composerDraft}
                        onChange={(event) => setComposerDraft(event.target.value)}
                        placeholder="Message #general"
                        aria-label="Mobile composer preview"
                        className="block h-6 w-full bg-transparent text-base leading-6 text-foreground placeholder:text-muted-foreground outline-none"
                      />
                    </div>
                    <ComposerSendButton
                      disabled={!composerDraft.trim()}
                      onClick={() => setComposerDraft("")}
                    />
                  </div>
                </div>
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">Inbox quick reply</span>
                  <InboxInlineReply
                    placeholder="Reply to @Alli..."
                    inputLabel="Inbox quick reply preview"
                    inputTestId="brand-visual-inbox-reply-input"
                    sendTestId="brand-visual-inbox-reply-send"
                    onSend={async () => {
                      await new Promise((resolve) => setTimeout(resolve, 260))
                      return { accepted: true }
                    }}
                  />
                </div>
              </div>
            </div>
          </Panel>
        </Section>

        <Section title="Forms">
          <div className={s.grid3}>
            <Panel label="Input · Field">
              <div className={s.fieldStack}>
                <Field><FieldLabel htmlFor="bv-email">Email</FieldLabel><Input id="bv-email" placeholder="you@example.com" /></Field>
                <Field><FieldLabel htmlFor="bv-channel-name">Channel name</FieldLabel><Input id="bv-channel-name" defaultValue="design-review" /><FieldDescription>Lowercase, no spaces.</FieldDescription></Field>
                <Field data-invalid><FieldLabel htmlFor="bv-bot-name">Bot name</FieldLabel><Input id="bv-bot-name" defaultValue="alli" aria-invalid /><FieldError>That name is taken.</FieldError></Field>
              </div>
            </Panel>
            <Panel label="Switch · Checkbox · RadioGroup">
              <div className={s.checks}>
                <label className={s.check}><Switch defaultChecked />Keep daemon running</label>
                <label className={s.check}><Switch />Share typing status</label>
                <Separator className="my-2" />
                <label className={s.check}><Checkbox defaultChecked />Notify on direct mentions</label>
                <label className={s.check}><Checkbox />Include weekend schedule digest</label>
                <Separator className="my-2" />
                <RadioGroup defaultValue="everyone">
                  <label className={s.check}><RadioGroupItem value="everyone" />Everyone can join</label>
                  <label className={s.check}><RadioGroupItem value="invite" />Invite only</label>
                </RadioGroup>
              </div>
            </Panel>
            <Panel label="Select · Slider · InputOTP · Textarea">
              <div className={s.fieldStack}>
                <Select value={selectedRuntime} onValueChange={(v) => setSelectedRuntime(String(v))}>
                  <SelectTrigger aria-label="Default runtime">
                    <SelectValue placeholder="Choose runtime" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="claude">Claude Code</SelectItem>
                    <SelectItem value="codex">Codex</SelectItem>
                    <SelectItem value="agy">Antigravity</SelectItem>
                  </SelectContent>
                </Select>
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Context budget</span>
                    <span className="font-mono tabular-nums">{sliderValue}%</span>
                  </div>
                  <Slider
                    value={sliderValue}
                    min={10}
                    max={100}
                    step={2}
                    onValueChange={(value) => setSliderValue(Array.isArray(value) ? (value[0] ?? 64) : value)}
                  >
                    <SliderControl>
                      <SliderTrack>
                        <SliderRange />
                      </SliderTrack>
                      <SliderThumb aria-label="Context budget" />
                    </SliderControl>
                  </Slider>
                </div>
                <InputOTP maxLength={6} value={otp} onChange={setOtp} aria-label="Verification code">
                  <InputOTPGroup>{[0, 1, 2, 3, 4, 5].map((i) => <InputOTPSlot key={i} index={i} />)}</InputOTPGroup>
                </InputOTP>
                <Textarea aria-label="Bot instructions" placeholder="Describe what the bot should do" />
              </div>
            </Panel>
          </div>
          <div className={s.grid2}>
            <Panel label="Calendar">
              <ScrollArea orientation="horizontal" className="max-w-full rounded-none">
                <Calendar
                  mode="single"
                  defaultMonth={SPECIMEN_CALENDAR_DATE}
                  selected={calendarDate}
                  onSelect={setCalendarDate}
                />
              </ScrollArea>
            </Panel>
            <Panel label="Schedule status · Decision card · Open Artifact">
              <div className="flex min-w-0 flex-col gap-4">
                <div className="flex flex-wrap items-center gap-2">
                  <ScheduleBotDot actorId="alli-bot" />
                  <ScheduleRunStatusBadge status="completed" />
                  <ScheduleRunStatusBadge status="dispatched" />
                  <ScheduleRunStatusBadge status="pending" />
                  <ScheduleRunStatusBadge status="blocked_access" />
                  <ScheduleRecurrenceBadge recurrence={{ recurring: true, label: "Every weekday" }} />
                </div>
                <DecisionCard card={SPECIMEN_DECISION_CARD} messageId="bv-decision-msg" />
                <div className="flex flex-wrap gap-3">
                  <OpenArtifactCard page={SPECIMEN_OPEN_ARTIFACT} />
                  <OpenArtifactCard page={SPECIMEN_DASHBOARD_ARTIFACT} />
                </div>
              </div>
            </Panel>
          </div>
          <Panel label="Live Dashboard · Technostalgia Hardware" className="p-0">
            <Suspense fallback={null}>
              <LazyAlookDashboardSpecimen title="Q4 Product Pulse" content={SPECIMEN_DASHBOARD_CONTENT} />
            </Suspense>
          </Panel>
        </Section>

        <Section title="Status">
          <div className={s.grid3}>
            <Panel label="Badge · Avatar">
              <div className={s.row} style={{ marginBottom: 12 }}>
                <Sticker tone="outline" tilt={-4}><i className={s.dot} />Online</Sticker>
                <Sticker tone="default" tilt={3}>Working</Sticker>
                <Sticker tone="secondary" tilt={-2}>design</Sticker>
              </div>
              <div className={s.row}>
                <Person initial="G" online />
                <Person initial="A" bot working online />
                <Person initial="T" />
                <Person initial="C" bot />
              </div>
            </Panel>
            <Panel label="Skeleton · Kbd">
              <SkeletonGroup className={s.fieldStack}>
                <Skeleton className="h-3 w-3/4 rounded-full" /><Skeleton className="h-3 w-full rounded-full" /><Skeleton className="h-3 w-1/2 rounded-full" />
                <div className={s.row}><Kbd>⌘</Kbd><Kbd>K</Kbd><span className={s.hint}>Search everything</span></div>
              </SkeletonGroup>
            </Panel>
            <Panel label="Empty state">
              <EmptyState icon={Inbox} label="Nothing new" description="Mentions and replies show up here." />
            </Panel>
          </div>
        </Section>

        <Section title="Overlays" note="Dialog, DropdownMenu, Popover, and Tooltip, opened for real">
          <div className={s.row}>
            <Dialog>
              <DialogTrigger render={<Button variant="secondary" size="lg">Open setup dialog</Button>} />
              <DialogContent className={packBodyClass} data-color-mode={mode} data-tn-mode={mode}>
                <DialogHeader>
                  <div className={s.steps}><i data-on="true" /><i /><i /></div>
                  <DialogTitle>Which agent do you use?</DialogTitle>
                  <DialogDescription>We’ll connect it to your room.</DialogDescription>
                </DialogHeader>
                <RadioGroup value={agent} onValueChange={(v) => setAgent(String(v))} className="gap-2">
                  {AGENTS.map(([id, name, glyph]) => (
                    <label key={id} className={s.option} data-on={agent === id}><span className={s.agentIcon}>{glyph}</span>{name}<RadioGroupItem value={id} className="ml-auto" /></label>
                  ))}
                </RadioGroup>
                <DialogFooter><Button variant="ghost">Exit setup</Button><Button>Continue</Button></DialogFooter>
              </DialogContent>
            </Dialog>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="outline" size="lg">Server menu</Button>} />
              <DropdownMenuContent className={packBodyClass} data-color-mode={mode} data-tn-mode={mode}>
                <DropdownMenuItem><Users />Invite people<DropdownMenuShortcut>⌘I</DropdownMenuShortcut></DropdownMenuItem>
                <DropdownMenuItem><Settings />Server settings</DropdownMenuItem>
                <DropdownMenuItem><Mail />Mark as read</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive"><X />Leave server</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Popover>
              <PopoverTrigger render={<Button variant="outline" size="lg">Inspect popover</Button>} />
              <PopoverContent className={`${packBodyClass} w-64`} data-color-mode={mode} data-tn-mode={mode}>
                <p className="text-sm font-medium text-foreground">Workspace sync</p>
                <p className="mt-1 text-xs text-muted-foreground">Live quota and daemon state stay updated over the active connector.</p>
              </PopoverContent>
            </Popover>
            <Tooltip>
              <TooltipTrigger render={<Button variant="ghost" size="lg">Hover tooltip</Button>} />
              <TooltipContent>Unified tooltip surface</TooltipContent>
            </Tooltip>
          </div>
        </Section>

        <Section title="Blog reading" note="Shared with the Blog app">
          <BlogReadingSpecimen />
        </Section>

        <Section title="Landing page">
          <Card className={`${s.hero2} ${tn.paper} p-0`}>
            <div className={s.heroCopy}>
              <h3>Multi-Agent Collaboration for <span className={s.hand}>Team and Friends</span></h3>
              <p>Your team, friends and agents. One room.</p>
              <div className={s.row}>
                <Button size="lg">Get started <ArrowRight /></Button>
                <Button size="lg" variant="secondary"><SiGithub />View on GitHub</Button>
              </div>
            </div>
            <div className={s.heroArt}><div className={`${s.screen} ${tn.halftone}`} /><Objects /></div>
          </Card>
          <Card className="p-6">
            <Tabs defaultValue="collab">
              <TabsList>
                {[["collab", "Collaboration", 3], ["local", "Free and local", 0], ["remote", "Remote control", 0], ["identity", "Agent identity", 0], ["memory", "Memory", 0]].map(([v, l, count]) => (
                  <TabsTrigger key={v as string} value={v as string}>
                    <span className="inline-flex items-center gap-1.5">
                      {l as string}
                      {(count as number) > 0 ? <TabsCount>{count as number}</TabsCount> : null}
                    </span>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <div className={s.feature} style={{ marginTop: 28 }}>
              <div>
                <h4>Chat with shared agents</h4>
                <p>Bring your agent into the group chat.</p>
                <Button size="lg">Share your agent</Button>
              </div>
              <Card className="gap-0 overflow-hidden p-0">
                <div className={s.windowBar}><i /><i /><i /><span>#general</span></div>
                <FeatureMessages />
              </Card>
            </div>
          </Card>
          <div className={s.grid2}>
            <Suspense fallback={null}>
              <HomepageFaqList />
            </Suspense>
            <Card className={`${s.closing2} ${tn.halftone}`}>
              <h3>Bring your team into the <span className={s.hand}>conversation</span></h3>
              <Button size="lg">Get started <ArrowRight /></Button>
            </Card>
          </div>
        </Section>

        <Section title="Sign-in">
          <div className={`${s.signinStage} ${tn.grid}`}>
            <Card className="w-full max-w-md gap-4 p-7">
              <CardHeader className="p-0"><CardTitle className="text-2xl">Welcome to <span className={s.hand}>Alook</span></CardTitle><CardDescription>Pick the way you sign in.</CardDescription></CardHeader>
              <CardContent className="grid gap-3 p-0">
                <Button size="lg" variant="secondary" className="justify-start"><SiGithub />Continue with GitHub</Button>
                <Button size="lg" variant="secondary" className="justify-start"><SiGoogle />Continue with Google</Button>
                <Input placeholder="you@example.com" />
                <Button size="lg">Continue with email</Button>
              </CardContent>
            </Card>
          </div>
        </Section>

        <Section title="App">
          <p className={s.hint}>The whole workspace first: the real /demo app in this style. Click channels, send a message, open a profile.</p>
          <iframe key={`${previewPackId}-${mode}`} src={`/demo?tn=${mode}&theme=${previewPackId}`} title="Alook workspace, themed" className={s.realShell} />
          <p className={s.hint}>Server-scoped theme isolation: outer shell (Server Rail, User Bar, Home) stays {previewPack.label} ({mode}), while the active Server switches pack and color mode independently.</p>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <Tabs value={serverSpecimenPackId} onValueChange={(v) => setServerSpecimenPackId(v as ThemePackId)}>
              <TabsList>
                {THEME_PACKS.map((pack) => (
                  <TabsTrigger key={pack.id} value={pack.id}>Server: {pack.label}</TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            {!serverSpecimenSingleMode ? (
              <Tabs value={effectiveServerSpecimenMode} onValueChange={(v) => setServerSpecimenMode(v as "light" | "dark")}>
                <TabsList>
                  <TabsTrigger value="light">Server Light</TabsTrigger>
                  <TabsTrigger value="dark">Server Dark</TabsTrigger>
                </TabsList>
              </Tabs>
            ) : null}
          </div>
          <iframe
            key={`scoped-${previewPackId}-${mode}-${serverSpecimenPackId}-${effectiveServerSpecimenMode}`}
            src={`/demo?tn=${mode}&theme=${previewPackId}&serverTheme=${serverSpecimenPackId}:${effectiveServerSpecimenMode}`}
            title="Alook server-scoped theme specimen"
            className={s.realShell}
          />
          <p className={s.hint}>Then each part on its own, with every state.</p>
          <AppComponents />
        </Section>

        <Section title="Settings">
          <AppSettingsSpecimens mode={mode} />
        </Section>

        <Section title="Bots">
          <AppBotsSpecimens mode={mode} />
        </Section>

        <Section title="People">
          <AppPeopleSpecimens mode={mode} />
        </Section>

        <Section title="Onboarding">
          <AppOnboardingSpecimens mode={mode} />
        </Section>
      </div>
    </main>
  )
}

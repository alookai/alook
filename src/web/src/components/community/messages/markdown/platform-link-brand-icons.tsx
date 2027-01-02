import {
  SiAnthropic,
  SiArxiv,
  SiCloudflare,
  SiDevdotto,
  SiDiscord,
  SiFigma,
  SiGithub,
  SiGitlab,
  SiGoogledrive,
  SiHashnode,
  SiLinear,
  SiLoom,
  SiMedium,
  SiNotion,
  SiNpm,
  SiProducthunt,
  SiReddit,
  SiStackoverflow,
  SiSubstack,
  SiVercel,
  SiWechat,
  SiWikipedia,
  SiX,
  SiXiaohongshu,
  SiYcombinator,
  SiYoutube,
  SiZhihu,
} from "@icons-pack/react-simple-icons"
import type { PlatformLinkKind } from "@/lib/community/platform-link"

export type PlatformBrandIconKind = Exclude<PlatformLinkKind, "alook" | "local" | "email" | "openai">

export const PLATFORM_BRAND_ICONS = {
  github: SiGithub,
  gitlab: SiGitlab,
  x: SiX,
  reddit: SiReddit,
  youtube: SiYoutube,
  figma: SiFigma,
  notion: SiNotion,
  discord: SiDiscord,
  linear: SiLinear,
  "google-drive": SiGoogledrive,
  cloudflare: SiCloudflare,
  vercel: SiVercel,
  npm: SiNpm,
  loom: SiLoom,
  anthropic: SiAnthropic,
  stackoverflow: SiStackoverflow,
  "hacker-news": SiYcombinator,
  substack: SiSubstack,
  medium: SiMedium,
  "dev-community": SiDevdotto,
  hashnode: SiHashnode,
  "product-hunt": SiProducthunt,
  arxiv: SiArxiv,
  wikipedia: SiWikipedia,
  zhihu: SiZhihu,
  xiaohongshu: SiXiaohongshu,
  wechat: SiWechat,
} satisfies Record<PlatformBrandIconKind, typeof SiGithub>

export function PlatformBrandIcon({ kind }: { kind: PlatformBrandIconKind }) {
  const Icon = PLATFORM_BRAND_ICONS[kind]
  return <Icon className="platform-link-badge-icon" aria-hidden="true" />
}

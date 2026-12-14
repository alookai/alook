export const ALOOK_RELEASES_URL = "https://github.com/alookai/alook/releases"
export const RELEASE_CACHE_SECONDS = 300

export interface GitHubAsset {
  name: string
  browser_download_url: string
  size?: number
  state?: string
}

export interface GitHubRelease {
  tag_name: string
  draft: boolean
  prerelease: boolean
  assets: GitHubAsset[]
  body: string | null
  published_at: string | null
}

export { compareSemverTuples as compareVersions, parseStableSemver } from "@alook/shared"

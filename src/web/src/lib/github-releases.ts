export { compareVersions, parseStableSemver } from "@alook/shared"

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

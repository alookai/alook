import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

export async function resolveChromiumExecutablePath() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  }
  try {
    const defaultPath = chromium.executablePath()
    if (defaultPath && existsSync(defaultPath)) return undefined
  } catch {}
  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    join(os.homedir(), '.cache', 'ms-playwright'),
  ].filter(Boolean)
  for (const root of cacheRoots) {
    if (!existsSync(root)) continue
    const entries = (await readdir(root).catch(() => []))
      .filter(name => name.startsWith('chromium_headless_shell-') || name.startsWith('chromium-'))
      .sort()
      .reverse()
    for (const dir of entries) {
      const subDirs = await readdir(join(root, dir)).catch(() => [])
      for (const sub of subDirs) {
        for (const bin of ['chrome-headless-shell', 'chrome', 'Chromium.app/Contents/MacOS/Chromium']) {
          const candidate = join(root, dir, sub, bin)
          if (existsSync(candidate)) return candidate
        }
      }
    }
  }
  return undefined
}

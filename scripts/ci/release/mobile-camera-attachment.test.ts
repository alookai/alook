import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const tauriRoot = resolve(import.meta.dirname, "../../../src/desktop/src-tauri")
const readTauri = (file: string) => readFileSync(resolve(tauriRoot, file), "utf8")

describe("mobile camera and attachment manifest contracts", () => {
  const iosProject = readTauri("gen/apple/project.yml")
  const androidManifest = readTauri("gen/android/app/src/main/AndroidManifest.xml")
  const androidFilePaths = readTauri("gen/android/app/src/main/res/xml/file_paths.xml")

  it("declares iOS camera, microphone, and photo-library-add usage descriptions in project.yml", () => {
    expect(iosProject).toMatch(/^\s+NSPhotoLibraryAddUsageDescription:\s+\S+/m)
    expect(iosProject).toMatch(/^\s+NSCameraUsageDescription:\s+\S+/m)
    expect(iosProject).toMatch(/^\s+NSMicrophoneUsageDescription:\s+\S+/m)
  })

  it("declares Android camera permission, optional camera feature, capture queries, and wry FileProvider", () => {
    expect(androidManifest).toContain('<uses-permission android:name="android.permission.CAMERA" />')
    expect(androidManifest).toContain('<uses-feature android:name="android.hardware.camera" android:required="false" />')

    const queriesMatch = androidManifest.match(/<queries>([\s\S]*?)<\/queries>/)
    expect(queriesMatch).not.toBeNull()
    expect(queriesMatch![1]).toContain('<action android:name="android.media.action.IMAGE_CAPTURE" />')
    expect(queriesMatch![1]).toContain('<action android:name="android.media.action.VIDEO_CAPTURE" />')

    const providerMatch = androidManifest.match(/<provider([\s\S]*?)<\/provider>/)
    expect(providerMatch).not.toBeNull()
    expect(providerMatch![0]).toContain('android:name="androidx.core.content.FileProvider"')
    expect(providerMatch![0]).toContain('android:authorities="${applicationId}.fileprovider"')
    expect(providerMatch![0]).toContain('android:exported="false"')
    expect(providerMatch![0]).toContain('android:grantUriPermissions="true"')
    expect(providerMatch![0]).toContain('android:name="android.support.FILE_PROVIDER_PATHS"')
    expect(providerMatch![0]).toContain('android:resource="@xml/file_paths"')
  })

  it("scopes Android file_paths.xml strictly to external-files Pictures directory", () => {
    expect(androidFilePaths).toContain('<external-files-path name="my_images" path="Pictures" />')
    expect(androidFilePaths).not.toMatch(/path="\s*\.?\s*"/)
    expect(androidFilePaths).not.toContain("<root-path")
  })

  it("keeps Android FileProvider authorities unique across the app and bundled plugins", () => {
    const manifests = [
      androidManifest,
      readTauri("plugins/file-save/android/src/main/AndroidManifest.xml"),
      readTauri("plugins/mobile-share-image/android/src/main/AndroidManifest.xml"),
    ]
    const authorities = manifests.flatMap(content =>
      Array.from(content.matchAll(/android:authorities="([^"]+)"/g), match => match[1]!),
    )
    expect(authorities).toContain("${applicationId}.fileprovider")
    expect(new Set(authorities).size).toBe(authorities.length)
  })
})

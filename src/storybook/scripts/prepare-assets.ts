import { fileURLToPath } from "node:url"
import { copyFile, readFile, writeFile } from "node:fs/promises"
import { prepareBlogImages } from "../../web/blog/scripts/prepare-images.mjs"
import { ensureParaglide } from "../../web/scripts/ensure-paraglide.mjs"
import { prepareHtmlPreview } from "@alook/shared/html-attachment-preview"
import {
  renderLegacyPartnerStorybookAssets,
  renderNerdconfStorybookAssets,
} from "../../../scripts/theme-packs/export-legacy-partners"

ensureParaglide(fileURLToPath(new URL("../../web/", import.meta.url)))

await copyFile(new URL("../../web/src/app/favicon.ico", import.meta.url), new URL("../public/favicon.ico", import.meta.url))
const raw = await readFile(new URL("../fixtures/attachment.html", import.meta.url), "utf8")
await writeFile(new URL("../public/preview/attachment.html", import.meta.url), prepareHtmlPreview(raw))
const rawTall = await readFile(new URL("../fixtures/attachment-tall.html", import.meta.url), "utf8")
await writeFile(new URL("../public/preview/attachment-tall.html", import.meta.url), prepareHtmlPreview(rawTall))
await prepareBlogImages(fileURLToPath(new URL("../../web/blog/", import.meta.url)))
const themeAssetsRoot = fileURLToPath(new URL("../public/api/public/theme-packs/assets", import.meta.url))
await Promise.all([
  renderNerdconfStorybookAssets(themeAssetsRoot),
  renderLegacyPartnerStorybookAssets(themeAssetsRoot),
])

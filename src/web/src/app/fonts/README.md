# Local web fonts

The WOFF2 files are the Latin subsets from Fontsource 5.3.0:

- `@fontsource-variable/dm-sans`
- `@fontsource/dm-mono`
- `@fontsource/instrument-serif`
- `@fontsource-variable/caveat`
- `@fontsource/vt323`
- `@fontsource-variable/literata`

The CJK brand fallback (`Ma Shan Zheng`) uses the 92 `unicode-range` WOFF2
slices and woff2-only `@font-face` stylesheet from `@fontsource/ma-shan-zheng`
5.3.2, served as immutable static assets under
`public/fonts/ma-shan-zheng/5.3.2/`.

The Open Graph image route uses the DM Sans 9pt SemiBold file at
`public/fonts/dm-sans-600.ttf`. Each family is distributed under the SIL Open
Font License 1.1; the corresponding license text is in `licenses/`.

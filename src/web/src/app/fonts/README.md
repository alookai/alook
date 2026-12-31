# Local web fonts

The WOFF2 files are the Latin subsets from Fontsource 5.3.0:

- `@fontsource-variable/dm-sans`
- `@fontsource/dm-mono`
- `@fontsource-variable/caveat`
- `@fontsource-variable/literata`

The CJK brand fallback (`Zhi Mang Xing`) uses the 93 `unicode-range` WOFF2
slices and woff2-only `@font-face` stylesheet from `@fontsource/zhi-mang-xing`
6.0.1, served as immutable static assets under
`public/fonts/zhi-mang-xing/6.0.1/`.

The Open Graph image route uses the DM Sans 9pt SemiBold file at
`public/fonts/dm-sans-600.ttf`. Each family is distributed under the SIL Open
Font License 1.1; the corresponding license text is in `licenses/`.

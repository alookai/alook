<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Blog publishing contract

Read [README.md](README.md) before adding or revising articles. It defines required metadata, images, links, editorial review, and the checks enforced by `pnpm --filter @alook/web build:blog`. Keep the documentation and build checks in sync when changing this contract.

- **Paths**: Posts live in `src/web/blog/src/content/<slug>.mdx`; images live in `src/web/blog/public/blog/<slug>/<name>.<ext>` and are referenced from MDX as `/blog/<slug>/<name>.<ext>`.
- **Frontmatter**: Use `export const metadata = { ... }` — NOT YAML `---` frontmatter (no `remark-frontmatter` plugin). Required fields (see `src/web/blog/src/lib/blog/types.ts`): `slug`, `title`, `date`, `author`, `excerpt`, `readingTime`.
- **Images**: Short semantic names (`hero.png`, `timeline.png`); no date prefix or repeated slug; one format per purpose per post (`.jpg`, `.jpeg`, `.png`, `.svg`, or `.webp`; `<= 2 MiB` each).
- **Safe margin (anti-crop)**: Keep `>= 8%` of the shorter side (and `>= 64px`) empty background padding on all four edges so `rounded-lg` never clips ink or labels; letterbox heroes on `#FEFDFB` instead of stretch-cropping into OG size.

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

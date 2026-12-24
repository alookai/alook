<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Web UI Guardrails

Read [DESIGN.md](../../DESIGN.md) for visual tokens, breakpoints, and copy rules. View-layer effect ratchets, tooltip rules, and Web/API import boundaries are enforced by `scripts/ci/contracts/web-view-effect-contract.test.ts`, `scripts/ci/contracts/web-icon-button-tooltip-contract.test.ts`, and `scripts/ci/contracts/web-api-import-boundary-contract.test.ts`.

### Scrollbar

Use `@/components/ui/scroll-area` (`ScrollArea` or `ScrollAreaRoot` + `ScrollAreaViewport` + `ScrollAreaContent` + `ScrollBar`) for scrollable regions instead of bare `overflow-y-auto` / `overflow-x-auto` or classic `::-webkit-scrollbar` / `scrollbar-width: thin` CSS overrides.

- Scrollbars must reserve `0px` layout gutter (`scrollbar-none` on the viewport), stay hidden at rest, and fade in only on hover or scroll (`data-hovering:` / `data-scrolling:`).
- Always wrap scrollable children in `<ScrollAreaContent>` (or use `<ScrollArea>`, which does this automatically) so Base UI tracks dynamic height growth via `ResizeObserver`.
- Use `scrollbar-none` without a `ScrollBar` only for deliberately hidden horizontal/vertical rails (such as tag bars, server rails, and compact tab strips).
- Inline HTML previews cap rendered height at half the enclosing scroll viewport height (`maxHeight = clamp(floor(viewportHeight * 0.5), 80, 2000)`), cache only `naturalHeight`, apply top/bottom `scroll-fade` masks on the iframe when scrollable, and render a zero-gutter host overlay scrollbar outside the masked iframe.

```tsx
<ScrollArea className="min-h-0 flex-1">...</ScrollArea>
```

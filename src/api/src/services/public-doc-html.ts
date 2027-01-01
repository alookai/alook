import { createHash } from "node:crypto"
import {
  escapeHtmlText,
  extractDocHeadings,
  markdownToDocJson,
  renderDocJsonToHtml,
  stripLeadingMatchingTitleHeading,
} from "@alook/shared/doc-markdown"
import { ALOOK_PUBLIC_LOGO_SVG, PUBLIC_PAGE_TESTIDS } from "@alook/shared/public-share-constants"
import { encodeAssetPathSegments, parseSkillFrontmatter } from "@alook/shared/skill-markdown"

const ALOOK_HOME_URL = "https://alook.ai"
const PUBLIC_BADGE_LOGO_SVG = ALOOK_PUBLIC_LOGO_SVG
  .replaceAll('id="a"', 'id="alook-badge-clip"')
  .replaceAll("url(#a)", "url(#alook-badge-clip)")

export const CAVEAT_FONT_FACE_CSS = `@font-face{font-family:"Caveat";font-style:normal;font-weight:400 700;font-display:swap;src:url("https://alook.ai/fonts/caveat-latin.woff2") format("woff2")}`

export const PUBLIC_FAVICON_HTML = `<link rel="icon" type="image/svg+xml" href="${ALOOK_HOME_URL}/alook.svg"><link rel="icon" href="${ALOOK_HOME_URL}/favicon.ico">`

export const PUBLIC_BADGE_HTML = `<div id="alook-badge-anchor" class="badge-anchor"><span id="alook-badge" class="badge-shell" data-slot="badge" data-testid="${PUBLIC_PAGE_TESTIDS.publicPageBadge}" data-dismiss-visible="false" data-swiping="false"><a href="${ALOOK_HOME_URL}" target="_blank" rel="noopener noreferrer" draggable="false" data-testid="${PUBLIC_PAGE_TESTIDS.publicPageBadgeLink}" class="badge-link"><span class="badge-prefix">Made with</span><span class="badge-wordmark">Alook</span></a><button id="alook-badge-dismiss" type="button" data-testid="${PUBLIC_PAGE_TESTIDS.publicPageBadgeDismiss}" data-dismiss-visible="false" aria-label="Hide Made with Alook badge" class="badge-dismiss"><span aria-hidden="true" class="badge-icon-logo">${PUBLIC_BADGE_LOGO_SVG}</span><span aria-hidden="true" class="badge-icon-x">&times;</span></button></span></div>`

export const PUBLIC_BADGE_CSS = `.badge-anchor{position:fixed;z-index:50;right:calc(16px + env(safe-area-inset-right));bottom:calc(16px + env(safe-area-inset-bottom));transition:transform 180ms cubic-bezier(0.2,0.8,0.2,1),opacity 180ms ease-out}.badge-anchor[hidden]{display:none}.badge-shell{position:relative;display:inline-flex;align-items:center;height:36px;font-family:"DM Sans",ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;white-space:nowrap;border:1px solid var(--badge-border);border-radius:9999px;background:var(--surface);color:var(--ink);box-shadow:var(--shadow);touch-action:pan-y;user-select:none;-webkit-user-select:none;transition:transform 180ms cubic-bezier(0.2,0.8,0.2,1),box-shadow 180ms cubic-bezier(0.2,0.8,0.2,1)}.badge-shell:hover,.badge-shell:focus-within{transform:translateY(-1px);box-shadow:var(--shadow-hover)}.badge-shell[data-swiping="true"]{transform:none;transition:none}.badge-link{display:inline-flex;height:34px;align-items:center;gap:5px;border-radius:9999px;padding:0 14px 0 36px;text-decoration:none;color:inherit;-webkit-user-drag:none}.badge-prefix{font-size:12px;font-weight:500;line-height:1;letter-spacing:-0.01em;color:var(--muted);transition:color 150ms ease-out}.badge-link:hover .badge-prefix{color:var(--ink)}.badge-wordmark{font-family:"Caveat",cursive;font-size:20px;font-weight:700;line-height:1;letter-spacing:-0.01em;color:var(--primary);transform:translateY(-1px);transition:color 150ms ease-out}.badge-dismiss{position:absolute;top:50%;left:5px;width:26px;height:26px;transform:translateY(-50%);display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:9999px;background:transparent;color:var(--muted);cursor:pointer;padding:0;pointer-events:none;transition:background-color 150ms ease-out,color 150ms ease-out}.badge-dismiss[data-dismiss-visible="true"]{pointer-events:auto;background:var(--pill-bg);color:var(--ink)}.badge-dismiss[data-dismiss-visible="true"]:hover{color:var(--danger)}.badge-dismiss:focus-visible{pointer-events:auto;outline:2px solid var(--primary);outline-offset:1px}.badge-icon-logo,.badge-icon-x{position:absolute;inset:0;display:inline-flex;align-items:center;justify-content:center;pointer-events:none;transition:opacity 150ms ease-out,transform 150ms ease-out}.badge-icon-logo svg{width:18px;height:18px;display:block}.badge-icon-x{opacity:0;transform:scale(0.5) rotate(60deg);font-size:14px;font-weight:600;line-height:1}.badge-dismiss[data-dismiss-visible="true"] .badge-icon-logo{opacity:0;transform:scale(0.5) rotate(-60deg)}.badge-dismiss[data-dismiss-visible="true"] .badge-icon-x{opacity:1;transform:scale(1) rotate(0deg)}@media (prefers-reduced-motion:reduce){.badge-anchor,.badge-shell,.badge-prefix,.badge-wordmark,.badge-dismiss,.badge-icon-logo,.badge-icon-x{transition:none}}`

export const PUBLIC_BADGE_SCRIPT = `(function(){var a=document.getElementById('alook-badge-anchor'),b=document.getElementById('alook-badge'),d=document.getElementById('alook-badge-dismiss');if(!a||!b||!d)return;var h=false,f=false,sw=null,sc=false;function sync(){var v=(h||f)?'true':'false';b.dataset.dismissVisible=v;d.dataset.dismissVisible=v;}function hide(){a.hidden=true;}b.addEventListener('pointerenter',function(e){if(e.pointerType!=='touch'){h=true;sync();}});b.addEventListener('pointerleave',function(){h=false;sync();});d.addEventListener('focus',function(){f=true;sync();});d.addEventListener('blur',function(){f=false;sync();});d.addEventListener('click',function(e){e.stopPropagation();hide();});b.addEventListener('pointerdown',function(e){sc=false;if(!e.isPrimary||(e.pointerType==='mouse'&&e.button!==0))return;if(e.target&&e.target.closest&&e.target.closest('button'))return;sw={id:e.pointerId,x:e.clientX,y:e.clientY,t:performance.now(),active:false};});b.addEventListener('pointermove',function(e){if(!sw||sw.id!==e.pointerId)return;var dx=e.clientX-sw.x,dy=e.clientY-sw.y;if(!sw.active){if(Math.abs(dy)>Math.abs(dx)&&Math.abs(dy)>=8){sw=null;return;}if(dx<8)return;sw.active=true;b.dataset.swiping='true';try{b.setPointerCapture&&b.setPointerCapture(e.pointerId);}catch(_){}}var off=Math.max(0,dx);a.style.transform='translateX('+off+'px)';a.style.opacity=String(Math.max(0.25,1-off/120));});function end(e,c){if(!sw||sw.id!==e.pointerId)return;var s=sw;sw=null;try{b.hasPointerCapture&&b.hasPointerCapture(e.pointerId)&&b.releasePointerCapture(e.pointerId);}catch(_){}b.dataset.swiping='false';if(!s.active){a.style.transform='';a.style.opacity='';return;}if(!c){sc=true;var dx=Math.max(0,e.clientX-s.x),v=dx/Math.max(1,performance.now()-s.t);if(dx>=48||(dx>=24&&v>=0.35)){hide();return;}}a.style.transform='';a.style.opacity='';}b.addEventListener('pointerup',function(e){end(e,false);});b.addEventListener('pointercancel',function(e){end(e,true);});b.addEventListener('click',function(e){if(sc){sc=false;e.preventDefault();e.stopPropagation();}},true);})();`

export interface ApiPublicDocHtmlInput {
  title: string
  markdown: string
  updatedAt?: string
  etag?: string
  kind?: "docs" | "skill"
  publicToken?: string
  assets?: ReadonlyArray<{ path: string; size: number }>
}

function editorialCss(): string {
  return `
${CAVEAT_FONT_FACE_CSS}
:root {
  color-scheme: light dark;
  --paper: #faf6ee;
  --paper-raised: #fffdf8;
  --well: #f3ecdf;
  --ink: #1f1a15;
  --muted: #5a5041;
  --line: oklch(0.86 0.012 80);
  --blue: #2D5BFF;
  --blue-side: #2D5BFF;
  --primary: #2D5BFF;
  --warn: #D97706;
  --warn-bar: #FF9915;
  --tip: #2F8F8A;
  --tip-bar: #45ADA8;
  --surface: #ffffff;
  --pill-bg: #F3EFE9;
  --badge-border: rgb(31 26 21 / 12%);
  --danger: #d9383a;
  --shadow: 0 2px 10px rgb(31 26 21 / 9%), 0 1px 2px rgb(31 26 21 / 6%);
  --shadow-hover: 0 6px 18px rgb(31 26 21 / 12%), 0 2px 4px rgb(31 26 21 / 7%);
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #0a0b10;
    --paper-raised: #141822;
    --well: #111520;
    --ink: #eceef4;
    --muted: #9aa0ad;
    --line: rgb(255 255 255 / 11%);
    --blue: #6D92FF;
    --blue-side: #6D92FF;
    --primary: #6D92FF;
    --warn: #FF9915;
    --warn-bar: #FF9915;
    --tip: #5CD1CA;
    --tip-bar: #45ADA8;
    --surface: #222220;
    --pill-bg: #2C2C29;
    --badge-border: rgb(255 255 255 / 12%);
    --danger: #f16b6d;
    --shadow: 0 6px 20px rgb(0 0 0 / 55%), 0 1px 2px rgb(0 0 0 / 45%);
    --shadow-hover: 0 10px 26px rgb(0 0 0 / 68%), 0 2px 6px rgb(0 0 0 / 50%);
  }
}
*, *::before, *::after { box-sizing: border-box; }
html { background: var(--paper); color: var(--ink); scroll-behavior: smooth; }
body {
  margin: 0;
  min-height: 100%;
  background: var(--paper);
  color: var(--ink);
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-kerning: normal;
  font-optical-sizing: auto;
  text-autospace: normal;
  -webkit-font-smoothing: antialiased;
}
.doc-shell {
  max-width: 1080px;
  margin: 0 auto;
  padding: clamp(28px, 5vw, 64px) clamp(20px, 5vw, 40px) 96px;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 40px;
}
.doc-article {
  width: 100%;
  max-width: min(820px, 100%);
  margin: 0 auto;
}
.doc-title,
.doc-meta,
.doc-prose > :where(p, ul, ol, blockquote, aside, hr, h1, h2, h3, h4, h5, h6) {
  max-width: 65ch;
  max-width: min(65ch, 40ic);
}
.doc-title {
  margin: 0 0 8px;
  font-size: clamp(1.75rem, 3.2vw, 2.25rem);
  font-weight: 600;
  letter-spacing: -0.025em;
  line-height: 1.18;
  color: var(--ink);
  text-wrap: balance;
}
.doc-meta {
  margin: 0 0 32px;
  font-size: 0.8125rem;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}
.doc-prose {
  font-size: 1rem;
  line-height: 1.72;
  overflow-wrap: anywhere;
}
@media (min-width: 640px) {
  .doc-prose { font-size: 1.0625rem; }
}
.doc-prose > :first-child { margin-top: 0; }
.doc-prose p, .doc-prose ul, .doc-prose ol, .doc-prose blockquote, .doc-prose aside, .doc-prose figure { margin-block: 1rem; }
.doc-prose p { text-wrap: pretty; }
.doc-prose h1, .doc-prose h2, .doc-prose h3, .doc-prose h4 {
  font-weight: 600;
  letter-spacing: -0.02em;
  scroll-margin-top: 2rem;
  text-wrap: balance;
}
.doc-prose h1 { font-size: 1.625rem; line-height: 1.2; margin: 2.25rem 0 0.65rem; }
.doc-prose h2 { font-size: 1.375rem; line-height: 1.25; margin: 2.25rem 0 0.55rem; }
.doc-prose h3 { font-size: 1.125rem; line-height: 1.3; margin: 1.75rem 0 0.45rem; }
.doc-prose h4 { font-size: 1rem; line-height: 1.35; letter-spacing: -0.01em; margin: 1.5rem 0 0.35rem; }
.doc-prose :is(h1, h2, h3, h4) + :is(p, ul, ol, blockquote) { margin-top: 0; }
.doc-prose a {
  color: var(--blue-side);
  text-decoration: underline;
  text-underline-offset: 0.2em;
  text-decoration-color: color-mix(in oklab, var(--blue) 45%, transparent);
}
.doc-prose a:hover { text-decoration-color: currentColor; }
.doc-prose ul { list-style: none; padding-left: 1.35rem; }
.doc-prose ul:not(.doc-task-list) > li { position: relative; margin-block: 0.45rem; }
.doc-prose ul:not(.doc-task-list) > li::before {
  content: "";
  position: absolute;
  left: -1rem;
  top: 0.68em;
  width: 5px;
  height: 5px;
  border-radius: 1.5px;
  background: var(--blue);
}
.doc-prose ol { padding-left: 1.5rem; }
.doc-prose ol > li { margin-block: 0.45rem; }
.doc-prose ol > li::marker {
  color: var(--muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.875em;
  font-variant-numeric: tabular-nums;
}
.doc-prose .doc-task-list { padding-left: 0; }
.doc-prose .doc-task-list > li { display: flex; align-items: flex-start; gap: 0.6rem; margin-block: 0.45rem; }
.doc-prose .doc-task-box {
  flex: none;
  width: 1rem;
  height: 1rem;
  margin-top: 0.34rem;
  border-radius: 4px;
  border: 1px solid var(--line);
  background: var(--paper-raised);
  display: inline-grid;
  place-items: center;
  font-size: 0.7rem;
  font-weight: 600;
  color: var(--blue-side);
}
.doc-prose .doc-task-list > li[data-checked="true"] .doc-task-body { color: var(--muted); text-decoration: line-through; }
.doc-prose .doc-task-body > p { margin: 0; }
.doc-prose blockquote {
  margin-inline: 0;
  padding: 0.75rem 1rem;
  border: 0;
  border-left: 3px solid var(--blue);
  border-radius: 0 12px 12px 0;
  background: var(--well);
}
.doc-prose blockquote > :first-child { margin-top: 0; }
.doc-prose blockquote > :last-child { margin-bottom: 0; }
.doc-prose .doc-callout {
  padding: 0.85rem 1.05rem;
  border: 1px solid color-mix(in oklab, var(--primary) 22%, var(--line));
  border-left: 3px solid var(--primary);
  border-radius: 0 12px 12px 0;
  background: color-mix(in oklab, var(--primary) 6%, var(--paper-raised));
}
.doc-prose .doc-callout[data-variant="tip"] {
  border-color: color-mix(in oklab, var(--tip-bar) 28%, var(--line));
  border-left-color: var(--tip-bar);
  background: color-mix(in oklab, var(--tip-bar) 8%, var(--paper-raised));
}
.doc-prose .doc-callout[data-variant="warning"] {
  border-color: color-mix(in oklab, var(--warn-bar) 30%, var(--line));
  border-left-color: var(--warn-bar);
  background: color-mix(in oklab, var(--warn-bar) 8%, var(--paper-raised));
}
.doc-prose .doc-callout-label {
  font-family: "Caveat", cursive;
  font-size: 1.25rem;
  font-weight: 700;
  line-height: 1.15;
  letter-spacing: -0.01em;
  color: var(--primary);
  margin-bottom: 0.25rem;
}
.doc-prose .doc-callout[data-variant="tip"] .doc-callout-label { color: var(--tip); }
.doc-prose .doc-callout[data-variant="warning"] .doc-callout-label { color: var(--warn); }
.doc-prose .doc-callout-body > :first-child { margin-top: 0; }
.doc-prose .doc-callout-body > :last-child { margin-bottom: 0; }
.doc-prose :not(pre) > code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.875em;
  background: var(--well);
  border-radius: 4px;
  padding: 0.12rem 0.32rem;
}
.doc-prose .doc-code-block {
  margin-block: 1.25rem;
  border: 1px solid var(--line);
  border-radius: 12px;
  overflow: hidden;
  background: var(--paper-raised);
}
.doc-prose .doc-code-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.4rem 0.6rem 0.4rem 0.9rem;
  border-bottom: 1px solid var(--line);
  background: color-mix(in oklab, var(--well) 70%, var(--paper-raised));
}
.doc-prose .doc-code-lang {
  display: inline-flex;
  align-items: center;
  font-family: "Caveat", cursive;
  font-size: 1.15rem;
  font-weight: 700;
  line-height: 1.1;
  letter-spacing: -0.01em;
  color: var(--primary);
}
.doc-prose .doc-code-copy {
  position: relative;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted);
  font-family: inherit;
  font-size: 0.75rem;
  font-weight: 500;
  height: 1.75rem;
  padding: 0 0.55rem;
  border-radius: 6px;
  cursor: pointer;
}
@media (max-width: 639px), (pointer: coarse) {
  .doc-prose .doc-code-copy {
    min-height: 2.75rem;
    min-width: 2.75rem;
  }
}
.doc-prose .doc-code-copy:hover {
  color: var(--primary);
  border-color: color-mix(in oklab, var(--primary) 24%, var(--line));
  background: color-mix(in oklab, var(--primary) 6%, var(--paper-raised));
}
.doc-prose pre {
  margin: 0;
  padding: 0.9rem 1rem;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.85rem;
  line-height: 1.65;
}
.doc-prose .doc-table-scroll {
  margin-block: 1.25rem;
  max-width: 100%;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--paper-raised);
}
.doc-prose table { width: max-content; min-width: 100%; border-collapse: collapse; font-size: 0.875rem; font-variant-numeric: tabular-nums; }
.doc-prose th, .doc-prose td { padding: 0.55rem 0.85rem; text-align: left; vertical-align: top; border-bottom: 1px solid var(--line); overflow-wrap: break-word; word-break: normal; }
.doc-prose tbody tr:last-child td { border-bottom: 0; }
.doc-prose th { background: var(--well); font-weight: 600; white-space: nowrap; }
.doc-prose td { max-width: 24rem; }
.doc-prose td code { overflow-wrap: anywhere; }
.doc-prose hr { border: 0; border-top: 1px solid var(--line); margin-block: 2rem; }
.doc-prose img { max-width: 100%; height: auto; border-radius: 12px; border: 1px solid var(--line); display: block; }
.doc-toc { display: none; }
@media (min-width: 1024px) {
  .doc-shell[data-has-toc="true"] {
    grid-template-columns: minmax(0, 820px) 210px;
    justify-content: center;
  }
  .doc-shell[data-has-toc="true"] .doc-article { margin: 0; }
  .doc-shell[data-has-toc="true"] .doc-toc {
    display: block;
    position: sticky;
    top: 40px;
    align-self: start;
    padding-left: 16px;
  }
}
.doc-toc-title {
  margin: 0 0 10px;
  font-family: "Caveat", cursive;
  font-size: 1.15rem;
  font-weight: 700;
  line-height: 1.15;
  letter-spacing: -0.01em;
  color: var(--primary);
}
.doc-toc ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.doc-toc a { display: block; font-size: 0.8125rem; line-height: 1.4; color: var(--muted); text-decoration: none; }
.doc-toc a:hover { color: var(--ink); }
.doc-toc li[data-level="3"] a { padding-left: 10px; font-size: 0.78rem; }
.doc-skill-desc { margin: 8px 0 0; font-size: 0.95rem; line-height: 1.5; color: var(--muted); }
.doc-assets { margin-top: 32px; }
.doc-assets h2 { margin: 0 0 12px; font-size: 1rem; font-weight: 600; }
.doc-assets ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.doc-assets li { display: flex; justify-content: space-between; gap: 12px; font-size: 0.875rem; }
.doc-assets a { color: var(--primary); text-decoration: none; font-family: ui-monospace, Menlo, monospace; }
.doc-assets a:hover { text-decoration: underline; }
.doc-assets span { color: var(--muted); font-size: 0.8rem; white-space: nowrap; }
${PUBLIC_BADGE_CSS}
`.trim()
}

function publicDocScript(): string {
  return `(function(){document.addEventListener('click',function(e){var btn=e.target&&e.target.closest&&e.target.closest('[data-copy-code]');if(!btn)return;var block=btn.closest('.doc-code-block');var code=block&&block.querySelector('pre code');if(!code||!navigator.clipboard)return;navigator.clipboard.writeText(code.textContent||'').then(function(){btn.textContent='Copied';setTimeout(function(){btn.textContent='Copy';},1400);}).catch(function(){});});})();${PUBLIC_BADGE_SCRIPT}`
}

const EDITORIAL_CSS = editorialCss()
const PUBLIC_DOC_SCRIPT = publicDocScript()

export function cspSha256(content: string): string {
  return `'sha256-${createHash("sha256").update(content, "utf8").digest("base64")}'`
}

const EDITORIAL_CSS_HASH = cspSha256(EDITORIAL_CSS)
const PUBLIC_DOC_SCRIPT_HASH = cspSha256(PUBLIC_DOC_SCRIPT)

const PUBLIC_DOC_CSP = [
  "default-src 'none'",
  `script-src ${PUBLIC_DOC_SCRIPT_HASH}`,
  `style-src ${EDITORIAL_CSS_HASH}`,
  "font-src 'self' https://alook.ai",
  "img-src 'self' https: data: blob:",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ")

const formatAssetBytes = (size: number): string =>
  size >= 1048576 ? `${(size / 1048576).toFixed(1)} MiB`
    : size >= 1024 ? `${(size / 1024).toFixed(1)} KiB`
      : `${size} B`

export function renderPublicDocResponse(input: ApiPublicDocHtmlInput): Response {
  const isSkill = input.kind === "skill"
  const parsedSkill = isSkill ? parseSkillFrontmatter(input.markdown) : null
  const doc = stripLeadingMatchingTitleHeading(
    markdownToDocJson(parsedSkill?.bodyMarkdown ?? input.markdown),
    input.title,
  )
  const headings = extractDocHeadings(doc)
  const showToc = headings.length >= 3
  const bodyHtml = renderDocJsonToHtml(doc)
  const escapedTitle = escapeHtmlText(input.title)
  const defaultMeta = isSkill ? "Alook Skill" : "Alook Doc"
  const parsedDate = input.updatedAt ? new Date(input.updatedAt) : null
  const updatedLabel = parsedDate && Number.isFinite(parsedDate.getTime())
    ? `${isSkill ? "Skill · " : ""}Updated ${parsedDate.toISOString().slice(0, 10)}`
    : defaultMeta

  const skillDescHtml = parsedSkill?.meta.description
    ? `<p class="doc-skill-desc">${escapeHtmlText(parsedSkill.meta.description)}</p>`
    : ""
  const assetsHtml = isSkill && input.publicToken && input.assets && input.assets.length > 0
    ? `<section class="doc-assets"><h2>Attached Files (${input.assets.length})</h2><ul>${input.assets
        .map((a) => {
          const href = `/p/${encodeURIComponent(input.publicToken!)}/assets/${encodeAssetPathSegments(a.path)}`
          return `<li><a href="${escapeHtmlText(href)}" download>${escapeHtmlText(a.path)}</a>`
            + `<span>${formatAssetBytes(a.size)}</span></li>`
        })
        .join("")}</ul></section>`
    : ""

  const tocHtml = showToc
    ? `<nav class="doc-toc" aria-label="On this page"><p class="doc-toc-title">On this page</p><ul>${headings
        .map((h) => `<li data-level="${h.level}"><a href="#${escapeHtmlText(h.id)}">${escapeHtmlText(h.text)}</a></li>`)
        .join("")}</ul></nav>`
    : ""

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport"`
    + ` content="width=device-width,initial-scale=1"><meta name="referrer" content="strict-origin">`
    + `<meta name="robots" content="noindex,nofollow">${PUBLIC_FAVICON_HTML}<title>${escapedTitle} · Alook</title>`
    + `<style>${EDITORIAL_CSS}</style></head><body><div class="doc-shell" data-has-toc="${showToc ? "true" : "false"}">`
    + `<article class="doc-article" data-testid="${PUBLIC_PAGE_TESTIDS.publicDocArticle}">`
    + `<header><h1 class="doc-title">${escapedTitle}</h1><p class="doc-meta">${escapeHtmlText(updatedLabel)}</p>`
    + `${skillDescHtml}</header><div class="doc-prose">${bodyHtml}</div>${assetsHtml}</article>${tocHtml}</div>`
    + `${PUBLIC_BADGE_HTML}<script>${PUBLIC_DOC_SCRIPT}</script></body></html>`

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-cache",
      "Referrer-Policy": "strict-origin",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": PUBLIC_DOC_CSP,
      ...(input.etag ? { ETag: `"${input.etag}"` } : {}),
    },
  })
}

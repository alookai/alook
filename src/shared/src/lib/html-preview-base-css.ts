const HOST_UNLAYERED_CSS =
  'html{background:transparent;color:var(--foreground);font-family:var(--font-sans,system-ui),system-ui,-apple-system,sans-serif;font-size:15px;line-height:1.6;color-scheme:light dark;overscroll-behavior:auto;scrollbar-width:none;-ms-overflow-style:none}' +
  'body{margin:0;background:transparent;scrollbar-width:none;-ms-overflow-style:none}' +
  'html::-webkit-scrollbar,body::-webkit-scrollbar{display:none;width:0;height:0}' +
  'code,pre,kbd,samp{font-family:var(--font-mono,ui-monospace),ui-monospace,SFMono-Regular,Menlo,monospace}' +
  ':focus-visible{outline:2px solid var(--ring);outline-offset:-2px}' +
  'table[data-alook-overflow-x="table"]{display:block!important;max-width:100%!important;min-width:0!important;overflow-x:auto!important;box-sizing:border-box;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain}' +
  '[data-alook-overflow-x="container"]{max-width:100%!important;min-width:0!important;overflow-x:auto!important;box-sizing:border-box;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain}' +
  '[data-alook-overflow-x]{scrollbar-width:thin;scrollbar-color:color-mix(in oklab,currentColor 24%,transparent) transparent}' +
  '[data-alook-overflow-x]::-webkit-scrollbar{height:8px;width:8px}' +
  '[data-alook-overflow-x]::-webkit-scrollbar-track,[data-alook-overflow-x]::-webkit-scrollbar-corner{background:transparent}' +
  '[data-alook-overflow-x]::-webkit-scrollbar-thumb{border-radius:9999px;border:2px solid transparent;background-clip:content-box;background-color:color-mix(in oklab,currentColor 24%,transparent)}'

const LAYERED_TECHNOSTALGIA_CSS = `@layer alook-base{
*,*::before,*::after{box-sizing:border-box}
img{max-width:100%;height:auto}
svg{max-width:100%}
h1,h2,h3,h4{margin:1.15em 0 .45em;font-weight:650;letter-spacing:-.02em;color:var(--foreground)}
h1{font-size:1.375rem;line-height:1.2}
h2{font-size:1.125rem;line-height:1.25}
h3{font-size:1rem;line-height:1.3}
h4{font-size:.9375rem;line-height:1.35}
p{margin:0 0 .75em}
ul,ol{margin:0 0 .75em;padding-left:1.35em}
li+li{margin-top:.25em}
:is(h1,h2,h3,h4,p,ul,ol,blockquote,pre,hr,table,details):first-child{margin-top:0}
:is(p,ul,ol,blockquote,pre,hr,table,details):last-child{margin-bottom:0}
a{color:var(--link);text-decoration-thickness:1px;text-underline-offset:2px;transition:color 150ms ease-out,opacity 150ms ease-out}
hr{border:0;border-top:1px solid var(--border);margin:16px 0}
blockquote{margin:0 0 .75em;padding:10px 14px;border:1px solid color-mix(in oklab,var(--border) 75%,transparent);border-left:3px solid var(--primary);background:var(--surface-recessed);border-radius:0 var(--radius) var(--radius) 0;color:var(--foreground)}
code{padding:.12em .4em;border-radius:calc(var(--radius)*.45);background:var(--muted);font-size:.875em}
pre{margin:0 0 .75em;padding:12px 14px;background:var(--surface-recessed);border:1px solid var(--border);border-radius:var(--radius);overflow-x:auto;font-size:.84375rem;line-height:1.55}
pre code{padding:0;border-radius:0;background:transparent;font-size:inherit}
small{font-size:.8125rem;color:var(--muted-foreground)}
table{width:100%;border-collapse:separate;border-spacing:0;border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;background:var(--card);font-size:.875rem;font-variant-numeric:tabular-nums}
th,td{padding:8px 12px;text-align:left;border-bottom:1px solid var(--border);vertical-align:top}
th{font-size:.8125rem;font-weight:600;color:var(--muted-foreground);background:color-mix(in oklab,var(--muted) 72%,var(--card))}
tbody tr:last-child td{border-bottom:0}
tbody td{transition:background-color 150ms ease-out}
button,input[type="button"],input[type="submit"],input[type="reset"]{display:inline-flex;align-items:center;justify-content:center;gap:6px;font:inherit;font-size:.875rem;font-weight:600;line-height:1.25;padding:7px 14px;min-height:36px;border-radius:var(--radius);border:1px solid var(--border);background-color:var(--surface-raised);color:var(--foreground);box-shadow:0 1px 0 color-mix(in oklab,var(--border) 90%,transparent);cursor:pointer;user-select:none;white-space:nowrap;transition:transform 90ms ease-out,background-color 150ms ease-out,border-color 150ms ease-out,color 150ms ease-out,opacity 150ms ease-out}
button:not(:disabled):active,input:is([type="button"],[type="submit"],[type="reset"]):not(:disabled):active{transform:translateY(1px)}
button:disabled,input:is([type="button"],[type="submit"],[type="reset"]):disabled{background-color:var(--muted);border-color:var(--border);color:var(--muted-foreground);box-shadow:none;cursor:not-allowed}
button[data-variant="primary"]{background-color:var(--primary);border-color:var(--primary);color:var(--primary-foreground);box-shadow:0 1px 0 color-mix(in oklab,var(--primary) 65%,black)}
button[data-variant="ghost"]{background-color:transparent;border-color:transparent;color:var(--foreground);box-shadow:none}
button[data-variant="destructive"]{background-color:color-mix(in oklab,var(--destructive) 11%,var(--card));border-color:color-mix(in oklab,var(--destructive) 30%,transparent);color:var(--destructive);box-shadow:none}
html.dark button[data-variant="destructive"]{background-color:color-mix(in oklab,var(--destructive) 18%,var(--card));border-color:color-mix(in oklab,var(--destructive) 36%,transparent);color:color-mix(in oklab,var(--destructive) 72%,var(--foreground))}
input:not([type="checkbox"],[type="radio"],[type="range"],[type="color"],[type="file"],[type="button"],[type="submit"],[type="reset"]),select,textarea{font:inherit;font-size:.9375rem;line-height:1.4;color:var(--foreground);background-color:var(--surface-base);border:1px solid var(--input);border-radius:var(--radius);padding:7px 11px;min-height:36px;max-width:100%;min-width:0;transition:border-color 150ms ease-out,background-color 150ms ease-out}
input:not([type="checkbox"],[type="radio"],[type="range"],[type="color"],[type="file"],[type="button"],[type="submit"],[type="reset"]):focus-visible,select:focus-visible,textarea:focus-visible{border-color:var(--ring)}
textarea{resize:vertical;min-height:76px}
input::placeholder,textarea::placeholder{color:var(--muted-foreground);opacity:.8}
input[type="range"],input[type="checkbox"],input[type="radio"]{accent-color:var(--primary);cursor:pointer}
input[type="range"]{width:100%;margin:4px 0}
label{font-size:.875rem;font-weight:500;color:var(--foreground)}
details{background:var(--card);border:1px solid var(--border);border-radius:var(--radius);padding:12px 16px}
summary{cursor:pointer;font-weight:600;list-style:none;display:flex;align-items:center;gap:8px;user-select:none}
summary::-webkit-details-marker{display:none}
summary::before{content:"";width:6px;height:6px;flex:none;border-right:1.75px solid var(--muted-foreground);border-bottom:1.75px solid var(--muted-foreground);transform:rotate(-45deg);transition:transform 150ms cubic-bezier(.2,.8,.2,1)}
details[open]>summary::before{transform:rotate(45deg)}
details[open]>summary{margin-bottom:10px}
progress{appearance:none;-webkit-appearance:none;display:block;width:100%;height:8px;border:0;border-radius:999px;background:var(--muted);overflow:hidden}
progress::-webkit-progress-bar{background:var(--muted);border-radius:999px}
progress::-webkit-progress-value{background:var(--primary);border-radius:999px}
progress::-moz-progress-bar{background:var(--primary);border-radius:999px}
.al-stack{display:flex;flex-direction:column;gap:12px;min-width:0}
.al-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
.al-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:12px;min-width:0}
.al-grid>*{min-width:0}
.al-card{background:var(--card);color:var(--card-foreground);border:1px solid var(--border);border-radius:var(--radius);padding:16px;min-width:0}
.al-subtle{background:var(--surface-recessed);border:1px solid color-mix(in oklab,var(--border) 75%,transparent);border-radius:var(--radius);padding:12px 16px;min-width:0}
.al-stat{display:flex;flex-direction:column;gap:4px;min-width:0}
.al-stat-label{font-size:.8125rem;font-weight:500;color:var(--muted-foreground);line-height:1.3}
.al-stat-value{font-size:1.625rem;font-weight:700;letter-spacing:-.025em;line-height:1.15;font-variant-numeric:tabular-nums;color:var(--foreground)}
.al-stat-note{font-size:.8125rem;color:var(--muted-foreground);line-height:1.35}
.al-badge{display:inline-flex;align-items:center;gap:4px;padding:2px 9px;border-radius:999px;border:1px solid var(--border);background:var(--muted);color:var(--muted-foreground);font-size:.75rem;font-weight:600;line-height:1.4;white-space:nowrap}
.al-badge-primary{background:color-mix(in oklab,var(--primary) 13%,var(--card));border-color:color-mix(in oklab,var(--primary) 28%,transparent);color:var(--link)}
.al-badge-success{background:color-mix(in oklab,#2f7a49 12%,var(--card));border-color:color-mix(in oklab,#2f7a49 26%,transparent);color:#255a37}
.al-badge-warning{background:color-mix(in oklab,var(--warning) 14%,var(--card));border-color:color-mix(in oklab,var(--warning) 30%,transparent);color:color-mix(in oklab,var(--warning) 82%,var(--foreground))}
.al-badge-danger{background:color-mix(in oklab,var(--destructive) 11%,var(--card));border-color:color-mix(in oklab,var(--destructive) 28%,transparent);color:var(--destructive)}
html.dark .al-badge-primary{background:color-mix(in oklab,var(--primary) 20%,var(--card));border-color:color-mix(in oklab,var(--primary) 38%,transparent);color:color-mix(in oklab,var(--primary) 38%,var(--foreground))}
html.dark .al-badge-success{background:color-mix(in oklab,#6fe0a6 16%,var(--card));border-color:color-mix(in oklab,#6fe0a6 34%,transparent);color:#8ce6b5}
html.dark .al-badge-warning{background:color-mix(in oklab,var(--warning) 18%,var(--card));border-color:color-mix(in oklab,var(--warning) 34%,transparent);color:color-mix(in oklab,var(--warning) 75%,var(--foreground))}
html.dark .al-badge-danger{background:color-mix(in oklab,var(--destructive) 18%,var(--card));border-color:color-mix(in oklab,var(--destructive) 36%,transparent);color:color-mix(in oklab,var(--destructive) 72%,var(--foreground))}
.al-tabs{display:inline-flex;flex-wrap:wrap;align-items:center;align-self:flex-start;width:fit-content;gap:2px;padding:3px;border-radius:18px;background:var(--muted);border:1px solid color-mix(in oklab,var(--border) 80%,transparent);max-width:100%}
.al-tabs [role="tab"]{min-height:30px;padding:4px 12px;border:0;border-radius:999px;background-color:transparent;box-shadow:none;color:var(--muted-foreground);font-size:.8125rem;font-weight:600}
.al-tabs [role="tab"]:not(:disabled):active{transform:scale(.97)}
.al-tabs [role="tab"][aria-selected="true"]{background-color:var(--card);color:var(--foreground);box-shadow:0 1px 2px rgb(0 0 0 / 8%)}
html.dark .al-tabs{background:var(--surface-recessed)}
html.dark .al-tabs [role="tab"][aria-selected="true"]{background-color:var(--popover);color:var(--foreground);box-shadow:inset 0 0 0 1px color-mix(in oklab,var(--primary) 35%,transparent)}
.al-bar{width:100%;height:8px;border-radius:999px;background:var(--muted);overflow:hidden}
.al-bar-fill{height:100%;width:var(--value,0%);max-width:100%;border-radius:999px;background:var(--bar-color,var(--primary))}
.al-muted{color:var(--muted-foreground)}
.al-mono{font-family:var(--font-mono,ui-monospace),ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums}
[hidden]{display:none}
@media (max-width:480px){
th,td{padding:7px 9px}
}
@media (hover:hover) and (pointer:fine){
a:hover{opacity:.82}
tbody tr:hover td{background-color:color-mix(in oklab,var(--muted) 42%,transparent)}
button:not(:disabled):hover,input:is([type="button"],[type="submit"],[type="reset"]):not(:disabled):hover{background-color:var(--muted);border-color:color-mix(in oklab,var(--border) 62%,var(--foreground))}
button[data-variant="primary"]:not(:disabled):hover{background-color:color-mix(in oklab,var(--primary) 88%,var(--foreground));border-color:color-mix(in oklab,var(--primary) 88%,var(--foreground))}
button[data-variant="ghost"]:not(:disabled):hover{background-color:var(--accent);border-color:transparent;color:var(--accent-foreground)}
button[data-variant="destructive"]:not(:disabled):hover{background-color:color-mix(in oklab,var(--destructive) 18%,var(--card));border-color:color-mix(in oklab,var(--destructive) 42%,transparent)}
html.dark button[data-variant="destructive"]:not(:disabled):hover{background-color:color-mix(in oklab,var(--destructive) 26%,var(--card));border-color:color-mix(in oklab,var(--destructive) 48%,transparent)}
.al-tabs [role="tab"]:not([aria-selected="true"],:disabled):hover{background-color:transparent;border-color:transparent;color:var(--foreground)}
.al-tabs [role="tab"][aria-selected="true"]:not(:disabled):hover{background-color:var(--card);border-color:transparent}
html.dark .al-tabs [role="tab"][aria-selected="true"]:not(:disabled):hover{background-color:var(--popover);border-color:transparent}
}
@media (pointer:coarse){
button,input:is([type="button"],[type="submit"],[type="reset"]),input:not([type="checkbox"],[type="radio"],[type="range"],[type="color"],[type="file"]),select,summary{min-height:44px}
.al-tabs [role="tab"]{min-height:38px;padding:6px 13px}
}
@media (prefers-reduced-motion:reduce){
a,button,input,select,textarea,summary::before,tbody td{transition:none}
}
}`.replace(/\n/g, "")

export const HTML_PREVIEW_BASE_CSS = HOST_UNLAYERED_CSS + LAYERED_TECHNOSTALGIA_CSS

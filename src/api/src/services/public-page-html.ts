import { randomBytes } from "node:crypto"
import {
  ALOOK_PUBLIC_LOGO_SVG,
  OPEN_ARTIFACT_FRAME_ALLOW,
  OPEN_ARTIFACT_SANDBOX,
  PUBLIC_PAGE_TESTIDS,
} from "@alook/shared/public-share-constants"
import {
  CAVEAT_FONT_FACE_CSS,
  PUBLIC_BADGE_CSS,
  PUBLIC_BADGE_HTML,
  PUBLIC_BADGE_SCRIPT,
  PUBLIC_FAVICON_HTML,
} from "./public-doc-html"

const ALOOK_HOME_URL = "https://alook.ai"
const PUBLIC_FRAME_NAME = "alook-public-page-frame"

export interface ApiPublicPageHtmlInput {
  token: string
  title: string
  directUrl: string
  contentOrigin: string
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029")
}

const BASE_CSS = `
${CAVEAT_FONT_FACE_CSS}
:root {
  color-scheme: light dark;
  --bg: #FEFDFB;
  --ink: #1F1A15;
  --muted: #6E655D;
  --surface: #FFFFFF;
  --badge-border: rgb(31 26 21 / 12%);
  --pill-bg: #F3EFE9;
  --primary: #2D5BFF;
  --danger: #D9383A;
  --shadow: 0 2px 10px rgb(31 26 21 / 9%), 0 1px 2px rgb(31 26 21 / 6%);
  --shadow-hover: 0 6px 18px rgb(31 26 21 / 12%), 0 2px 4px rgb(31 26 21 / 7%);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #171716;
    --ink: #EDEDEB;
    --muted: #A3A09A;
    --surface: #222220;
    --badge-border: rgb(255 255 255 / 12%);
    --pill-bg: #2C2C29;
    --primary: #6D92FF;
    --danger: #F16B6D;
    --shadow: 0 6px 20px rgb(0 0 0 / 55%), 0 1px 2px rgb(0 0 0 / 45%);
    --shadow-hover: 0 10px 26px rgb(0 0 0 / 68%), 0 2px 6px rgb(0 0 0 / 50%);
  }
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; background: var(--bg); color: var(--ink); font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; -webkit-font-smoothing: antialiased; }
main.shell { position: fixed; inset: 0; display: flex; flex-direction: column; background: var(--bg); }
iframe.frame { width: 100%; height: 100%; flex: 1; border: 0; background: var(--bg); opacity: 0; transition: opacity 180ms ease-out; }
iframe.frame[data-visible="true"] { opacity: 1; }
.overlay { position: absolute; inset: 0; z-index: 10; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; padding: 32px 24px; text-align: center; background: var(--bg); pointer-events: none; user-select: none; transition: opacity 180ms ease-out; }
.overlay[hidden] { display: none; }
.overlay.fade-out { opacity: 0; }
.mark { width: 44px; height: 44px; border-radius: 12px; display: grid; place-items: center; background: var(--pill-bg); animation: pulse 1.4s ease-in-out infinite; }
.mark svg { width: 24px; height: 24px; display: block; }
@keyframes pulse { 0%, 100% { transform: scale(1); opacity: 0.92; } 50% { transform: scale(1.06); opacity: 1; } }
.loading-title { max-width: 320px; margin: 0; font-size: 14px; font-weight: 500; letter-spacing: -0.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.loading-label { margin: 4px 0 0; font-size: 12px; color: var(--muted); }
.state { min-height: 100dvh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; padding: 48px 24px; text-align: center; background: var(--bg); }
.state[hidden] { display: none; }
.state-icon { width: 48px; height: 48px; border-radius: 9999px; display: grid; place-items: center; background: var(--pill-bg); color: var(--muted); font-size: 18px; }
.state h1 { margin: 0; font-size: 16px; font-weight: 600; }
.state p { margin: 6px 0 0; max-width: 320px; font-size: 14px; line-height: 1.5; color: var(--muted); }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 34px; padding: 0 14px; border-radius: 8px; border: 1px solid var(--badge-border); background: var(--surface); color: var(--ink); font: 500 13px/1 inherit; text-decoration: none; cursor: pointer; }
.btn:hover { border-color: var(--muted); }
${PUBLIC_BADGE_CSS}
@media (prefers-reduced-motion: reduce) {
  .mark, iframe.frame, .overlay { animation: none; transition: none; }
}
`.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").replace(/\s*([{}:;,])\s*/g, "$1").replace(/;\}/g, "}").trim()

function commonHeaders(csp: string): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "strict-origin",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": csp,
  }
}

export function renderPublicPageUnavailableResponse(status = 404): Response {
  const nonce = randomBytes(18).toString("base64url")
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="strict-origin"><meta name="robots" content="noindex,nofollow">${PUBLIC_FAVICON_HTML}<title>Page unavailable · Alook</title><style nonce="${nonce}">${BASE_CSS}</style></head><body><main class="state" data-testid="${PUBLIC_PAGE_TESTIDS.publicPageUnavailable}"><span class="state-icon" aria-hidden="true">&#128274;</span><div><h1>Page unavailable</h1><p>This page is unavailable or sharing is turned off.</p></div><a href="${ALOOK_HOME_URL}" class="btn">Go to Alook</a></main>${PUBLIC_BADGE_HTML}<script nonce="${nonce}">${PUBLIC_BADGE_SCRIPT}</script></body></html>`
  const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; font-src 'self' https://alook.ai; img-src 'self' https://alook.ai data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
  return new Response(html, { status, headers: commonHeaders(csp) })
}

export function renderPublicPageRateLimitedResponse(retryAfterSec: number): Response {
  const nonce = randomBytes(18).toString("base64url")
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="strict-origin"><meta name="robots" content="noindex,nofollow">${PUBLIC_FAVICON_HTML}<title>Too many requests · Alook</title><style nonce="${nonce}">${BASE_CSS}</style></head><body><main class="state"><span class="state-icon" aria-hidden="true">!</span><div><h1>Please try again shortly</h1><p>Too many page opens in a short time. Wait a moment and reload.</p></div><a href="${ALOOK_HOME_URL}" class="btn">Go to Alook</a></main>${PUBLIC_BADGE_HTML}<script nonce="${nonce}">${PUBLIC_BADGE_SCRIPT}</script></body></html>`
  const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; font-src 'self' https://alook.ai; img-src 'self' https://alook.ai data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
  return new Response(html, {
    status: 429,
    headers: { ...commonHeaders(csp), "Retry-After": String(retryAfterSec) },
  })
}

export function renderPublicPageResponse(input: ApiPublicPageHtmlInput): Response {
  const nonce = randomBytes(18).toString("base64url")
  const escapedTitle = escapeHtml(input.title)
  const preconnects = `<link rel="preconnect" href="${escapeHtml(input.contentOrigin)}">`

  const configJson = escapeScriptJson({
    token: input.token,
    contentOrigin: input.contentOrigin,
  })

  const viewerScript = `
(function(){
  var cfg=${configJson};
  var frame=document.getElementById('alook-public-frame');
  var overlay=document.getElementById('alook-public-loading');
  var errBox=document.getElementById('alook-public-error');
  var retryBtn=document.getElementById('alook-public-retry');
  var revealed=false;
  var fallbackTimer=null;

  function reveal(){
    if(revealed)return;
    revealed=true;
    if(fallbackTimer){clearTimeout(fallbackTimer);fallbackTimer=null;}
    if(frame){frame.dataset.visible='true';frame.removeAttribute('aria-hidden');}
    if(overlay){overlay.classList.add('fade-out');setTimeout(function(){overlay.hidden=true;},190);}
  }
  function armFallback(){
    if(fallbackTimer)clearTimeout(fallbackTimer);
    fallbackTimer=setTimeout(reveal,6000);
  }
  function showError(){
    if(fallbackTimer){clearTimeout(fallbackTimer);fallbackTimer=null;}
    if(frame)frame.hidden=true;
    if(overlay)overlay.hidden=true;
    if(errBox)errBox.hidden=false;
  }
  var ch='alook-page-v1',base='/api/public/pages/'+encodeURIComponent(cfg.token);
  function rp(id,ok,v){
    if(frame&&frame.contentWindow&&cfg.contentOrigin)frame.contentWindow.postMessage(ok?{channel:ch,id:id,ok:true,result:v}:{channel:ch,id:id,ok:false,error:v},cfg.contentOrigin);
  }
  window.addEventListener('message',function(e){
    var m=e.data;
    if(!frame||e.source!==frame.contentWindow||!cfg.contentOrigin||e.origin!==cfg.contentOrigin||!m||typeof m!=='object'||m.channel!==ch||typeof m.id!=='string')return;
    if(m.method==='init')return rp(m.id,true,{mode:'public',canWrite:false,canSend:false,botName:null});
    if(m.method==='state.get')return void fetch(base+'/state',{credentials:'omit'}).then(function(r){if(!r.ok)throw 0;return r.json();}).then(function(d){rp(m.id,true,d);},function(){rp(m.id,false,{code:'LOAD_FAILED',message:'Could not load page data'});});
    rp(m.id,false,{code:'READ_ONLY',message:'This shared link is view only'});
  });
  if(frame){frame.addEventListener('load',reveal);}
  if(retryBtn){
    retryBtn.addEventListener('click',function(){
      retryBtn.disabled=true;
      fetch(base+'/viewer-token',{method:'POST',credentials:'omit'})
        .then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json();})
        .then(function(data){
          revealed=false;
          if(errBox)errBox.hidden=true;
          if(overlay){overlay.classList.remove('fade-out');overlay.hidden=false;}
          if(frame){frame.hidden=false;frame.dataset.visible='false';frame.setAttribute('aria-hidden','true');}
          if(data.directUrl&&typeof data.directUrl==='string'&&data.directUrl.indexOf(cfg.contentOrigin+'/')===0&&frame){
            frame.src=data.directUrl;
          }else{
            throw new Error('Untrusted origin');
          }
          armFallback();
        })
        .catch(function(){showError();})
        .finally(function(){retryBtn.disabled=false;});
    });
  }
  armFallback();
})();`

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="strict-origin"><meta name="robots" content="noindex,nofollow">${PUBLIC_FAVICON_HTML}<title>${escapedTitle} · Alook</title>${preconnects}<style nonce="${nonce}">${BASE_CSS}</style></head><body><main class="shell"><iframe id="alook-public-frame" name="${PUBLIC_FRAME_NAME}" data-testid="${PUBLIC_PAGE_TESTIDS.publicPageFrame}" title="${escapedTitle}" src="${escapeHtml(input.directUrl)}" sandbox="${OPEN_ARTIFACT_SANDBOX}" allow="${OPEN_ARTIFACT_FRAME_ALLOW}" referrerpolicy="strict-origin" aria-hidden="true" class="frame"></iframe><div id="alook-public-loading" role="status" aria-live="polite" aria-atomic="true" data-testid="${PUBLIC_PAGE_TESTIDS.publicPageLoading}" class="overlay"><div class="mark" aria-hidden="true">${ALOOK_PUBLIC_LOGO_SVG}</div><div><p class="loading-title">${escapedTitle}</p><p class="loading-label">Opening page…</p></div></div><div id="alook-public-error" class="state" hidden><span class="state-icon" aria-hidden="true">!</span><div><h1>Couldn&apos;t open page</h1><p>This page couldn&apos;t finish loading. Try again in a moment.</p></div><button id="alook-public-retry" type="button" class="btn">Retry</button></div></main>${PUBLIC_BADGE_HTML}<script nonce="${nonce}">${viewerScript.replace(/^\s+/gm, "").replace(/\n/g, "")}${PUBLIC_BADGE_SCRIPT}</script></body></html>`

  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "font-src 'self' https://alook.ai",
    "img-src 'self' https://alook.ai data:",
    "connect-src 'self'",
    `frame-src ${input.contentOrigin}`,
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ")

  return new Response(html, { status: 200, headers: commonHeaders(csp) })
}

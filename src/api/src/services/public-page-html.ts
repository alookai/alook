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
  isLive?: boolean
  liveTicket?: string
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
html, body {
  height: 100%;
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font-family: system-ui, -apple-system, sans-serif;
  font-kerning: normal;
  font-optical-sizing: auto;
  text-autospace: normal;
  -webkit-font-smoothing: antialiased;
}
main.shell { position: fixed; inset: 0; display: flex; flex-direction: column; background: var(--bg); }
iframe.frame { width: 100%; height: 100%; flex: 1; border: 0; background: var(--bg); opacity: 0; transition: opacity 180ms ease-out; }
iframe.frame[data-visible="true"] { opacity: 1; }
.overlay, .state { display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; background: var(--bg); }
.overlay { position: absolute; inset: 0; z-index: 10; gap: 14px; padding: 32px 24px; pointer-events: none; user-select: none; transition: opacity 180ms ease-out; }
.overlay[hidden], .state[hidden] { display: none; }
.overlay.fade-out { opacity: 0; }
.mark, .state-icon { display: grid; place-items: center; background: var(--pill-bg); }
.mark { width: 44px; height: 44px; border-radius: 12px; animation: pulse 1.4s ease-in-out infinite; }
.mark svg { width: 24px; height: 24px; display: block; }
@keyframes pulse { 0%, 100% { transform: scale(1); opacity: 0.92; } 50% { transform: scale(1.06); opacity: 1; } }
.loading-title {
  max-width: 320px;
  margin: 0;
  font-size: 0.875rem;
  font-weight: 500;
  line-height: 1.4;
  letter-spacing: -0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.loading-label { margin: 4px 0 0; font-size: 0.75rem; color: var(--muted); }
.state { min-height: 100dvh; gap: 16px; padding: 48px 24px; }
.state-icon { width: 48px; height: 48px; border-radius: 9999px; color: var(--muted); font-size: 1.125rem; }
.state h1 { margin: 0; font-size: 1rem; font-weight: 600; line-height: 1.3; text-wrap: balance; }
.state p { margin: 6px 0 0; max-width: 34ch; font-size: 0.875rem; line-height: 1.5; color: var(--muted); text-wrap: pretty; }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 2.25rem; padding: 0 14px; border-radius: 8px; border: 1px solid var(--badge-border); background: var(--surface); color: var(--ink); font-family: inherit; font-size: 0.8125rem; font-weight: 500; line-height: 1.2; text-decoration: none; cursor: pointer; }
@media (max-width: 639px), (pointer: coarse) { .btn { min-height: 2.75rem; } }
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

  const isLive = Boolean(input.isLive)
  const configJson = escapeScriptJson({
    token: input.token,
    contentOrigin: input.contentOrigin,
    ...(isLive ? { isLive: true, liveTicket: input.liveTicket || null } : {}),
  })
  const vidJs = isLive
    ? "var vid='';var vk='alook_vid:'+cfg.token;var vRe=/^[A-Za-z0-9_-]{12,64}$/;var mkVid=function(){"
      + "var u=typeof crypto!=='undefined'&&crypto&&crypto.randomUUID?crypto.randomUUID().replace(/-/g,''):'';"
      + "return vRe.test(u)?u:Math.random().toString(36).slice(2,10)"
      + "+Math.random().toString(36).slice(2,10)+Date.now().toString(36);};"
      + "try{var s=localStorage.getItem(vk)||'';"
      + "vid=vRe.test(s)?s:mkVid();if(vid!==s)localStorage.setItem(vk,vid);}"
      + "catch(_){vid=vRe.test(vid)?vid:mkVid();}"
    : ""
  const initReplyJs = isLive
    ? `{mode:'public',canWrite:false,canSend:false,botName:null,`
      + `isLive:Boolean(cfg.isLive),liveTicket:cfg.liveTicket,vid:vid}`
    : `{mode:'public',canWrite:false,canSend:false,botName:null,isLive:false,liveTicket:null}`
  const liveMsgJs = isLive ? `
    if(m.method==='live.ticket'){
      if(!cfg.isLive)return rp(m.id,false,{code:'NOT_LIVE',message:'Live disabled'});
      return void fetch(base+'/viewer-token',{method:'POST',credentials:'omit'})
        .then(function(r){if(!r.ok)throw 0;return r.json();})
        .then(function(d){
          if(!d||!d.liveTicket)throw 0;
          cfg.liveTicket=d.liveTicket;
          rp(m.id,true,{liveTicket:d.liveTicket,isLive:Boolean(d.isLive)});
        },function(){
          rp(m.id,false,{code:'TICKET_FAILED',message:'Could not refresh live ticket'});
        });
    }` : `
    if(m.method==='live.ticket')return rp(m.id,false,{code:'NOT_LIVE',message:'Live disabled'});`
  const liveRetryJs = isLive ? `
          cfg.isLive=Boolean(data&&data.isLive);
          cfg.liveTicket=data&&typeof data.liveTicket==='string'?data.liveTicket:null;` : ""

  const viewerScript = `
(function(){
  var cfg=${configJson};${vidJs}
  var $=function(i){return document.getElementById('alook-public-'+i);};
  var frame=$('frame'),overlay=$('loading'),errBox=$('error'),retryBtn=$('retry'),rv=false,ft=null;
  function reveal(){
    if(rv)return;
    rv=true;
    if(ft){clearTimeout(ft);ft=null;}
    if(frame){frame.dataset.visible='true';frame.removeAttribute('aria-hidden');}
    if(overlay){overlay.classList.add('fade-out');setTimeout(function(){overlay.hidden=true;},190);}
  }
  function arm(){if(ft)clearTimeout(ft);ft=setTimeout(reveal,6000);}
  function showError(){
    if(ft){clearTimeout(ft);ft=null;}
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
    if(m.method==='init')return rp(m.id,true,${initReplyJs});${liveMsgJs}
    rp(m.id,false,{code:'READ_ONLY',message:'This shared link is view only'});
  });
  if(frame){frame.addEventListener('load',reveal);}
  if(retryBtn){
    retryBtn.addEventListener('click',function(){
      retryBtn.disabled=true;
      fetch(base+'/viewer-token',{method:'POST',credentials:'omit'})
        .then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json();})
        .then(function(data){
          rv=false;${liveRetryJs}
          if(errBox)errBox.hidden=true;
          if(overlay){overlay.classList.remove('fade-out');overlay.hidden=false;}
          if(frame){frame.hidden=false;frame.dataset.visible='false';frame.setAttribute('aria-hidden','true');}
          if(data.directUrl&&typeof data.directUrl==='string'&&data.directUrl.indexOf(cfg.contentOrigin+'/')===0&&frame){
            frame.src=data.directUrl;
          }else{
            throw new Error('Untrusted origin');
          }
          arm();
        })
        .catch(function(){showError();})
        .finally(function(){retryBtn.disabled=false;});
    });
  }
  arm();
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

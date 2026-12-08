import { randomBytes } from "node:crypto"
import {
  OPEN_ARTIFACT_FRAME_ALLOW,
  OPEN_ARTIFACT_HOST_PROTOCOL,
  OPEN_ARTIFACT_SANDBOX,
} from "../media/open-artifact-policy"
import { tid } from "../testids"

const ALOOK_HOME_URL = "https://alook.ai"
const PUBLIC_FRAME_NAME = "alook-public-page-frame"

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

function baseCss(): string {
  return `
:root {
  color-scheme: light dark;
  --bg: #FEFDFB;
  --fg: #1F1A15;
  --muted: #6E655D;
  --surface: #FFFFFF;
  --border: rgb(31 26 21 / 12%);
  --pill-bg: #F3EFE9;
  --primary: #2D5BFF;
  --danger: #D9383A;
  --shadow: 0 2px 10px rgb(31 26 21 / 9%), 0 1px 2px rgb(31 26 21 / 6%);
  --shadow-hover: 0 6px 18px rgb(31 26 21 / 12%), 0 2px 4px rgb(31 26 21 / 7%);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #171716;
    --fg: #EDEDEB;
    --muted: #A3A09A;
    --surface: #222220;
    --border: rgb(255 255 255 / 12%);
    --pill-bg: #2C2C29;
    --primary: #6D92FF;
    --danger: #F16B6D;
    --shadow: 0 6px 20px rgb(0 0 0 / 55%), 0 1px 2px rgb(0 0 0 / 45%);
    --shadow-hover: 0 10px 26px rgb(0 0 0 / 68%), 0 2px 6px rgb(0 0 0 / 50%);
  }
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; background: var(--bg); color: var(--fg); font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; -webkit-font-smoothing: antialiased; }
main.shell { position: fixed; inset: 0; display: flex; flex-direction: column; background: var(--bg); }
iframe.frame { width: 100%; height: 100%; flex: 1; border: 0; background: var(--bg); opacity: 0; transition: opacity 180ms ease-out; }
iframe.frame[data-visible="true"] { opacity: 1; }
.overlay { position: absolute; inset: 0; z-index: 10; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; padding: 32px 24px; text-align: center; background: var(--bg); pointer-events: none; user-select: none; transition: opacity 180ms ease-out; }
.overlay[hidden] { display: none; }
.overlay.fade-out { opacity: 0; }
.mark { width: 44px; height: 44px; border-radius: 12px; display: grid; place-items: center; background: var(--pill-bg); animation: pulse 1.4s ease-in-out infinite; }
.mark img { width: 24px; height: 24px; display: block; }
@keyframes pulse { 0%, 100% { transform: scale(1); opacity: 0.92; } 50% { transform: scale(1.06); opacity: 1; } }
.loading-title { max-width: 320px; margin: 0; font-size: 14px; font-weight: 500; letter-spacing: -0.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.loading-label { margin: 4px 0 0; font-size: 12px; color: var(--muted); }
.state { min-height: 100dvh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; padding: 48px 24px; text-align: center; background: var(--bg); }
.state[hidden] { display: none; }
.state-icon { width: 48px; height: 48px; border-radius: 9999px; display: grid; place-items: center; background: var(--pill-bg); color: var(--muted); font-size: 18px; }
.state h1 { margin: 0; font-size: 16px; font-weight: 600; }
.state p { margin: 6px 0 0; max-width: 320px; font-size: 14px; line-height: 1.5; color: var(--muted); }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 34px; padding: 0 14px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--fg); font: 500 13px/1 inherit; text-decoration: none; cursor: pointer; }
.btn:hover { border-color: var(--muted); }
.badge-anchor { position: fixed; z-index: 50; right: calc(16px + env(safe-area-inset-right)); bottom: calc(16px + env(safe-area-inset-bottom)); transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1), opacity 180ms ease-out; }
.badge-anchor[hidden] { display: none; }
.badge-shell { position: relative; display: inline-flex; align-items: center; height: 36px; border: 1px solid var(--border); border-radius: 9999px; background: var(--surface); color: var(--fg); box-shadow: var(--shadow); touch-action: pan-y; user-select: none; -webkit-user-select: none; transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1), box-shadow 180ms cubic-bezier(0.2, 0.8, 0.2, 1); }
.badge-shell:hover, .badge-shell:focus-within { transform: translateY(-1px); box-shadow: var(--shadow-hover); }
.badge-shell[data-swiping="true"] { transform: none; transition: none; }
.badge-link { display: inline-flex; height: 34px; align-items: center; gap: 5px; border-radius: 9999px; padding: 0 14px 0 36px; text-decoration: none; color: inherit; -webkit-user-drag: none; }
.badge-prefix { font-size: 12px; font-weight: 500; color: var(--muted); }
.badge-wordmark { font-size: 15px; font-weight: 700; letter-spacing: -0.02em; color: var(--primary); }
.badge-dismiss { position: absolute; top: 50%; left: 5px; width: 26px; height: 26px; transform: translateY(-50%); display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 9999px; background: transparent; color: var(--muted); cursor: pointer; padding: 0; pointer-events: none; transition: background-color 150ms ease-out, color 150ms ease-out; }
.badge-dismiss[data-dismiss-visible="true"] { pointer-events: auto; background: var(--pill-bg); color: var(--fg); }
.badge-dismiss[data-dismiss-visible="true"]:hover { color: var(--danger); }
.badge-dismiss:focus-visible { pointer-events: auto; outline: 2px solid var(--primary); outline-offset: 1px; }
.badge-icon-logo, .badge-icon-x { position: absolute; inset: 0; display: inline-flex; align-items: center; justify-content: center; pointer-events: none; transition: opacity 150ms ease-out, transform 150ms ease-out; }
.badge-icon-logo img { width: 18px; height: 18px; display: block; }
.badge-icon-x { opacity: 0; transform: scale(0.5) rotate(60deg); font-size: 14px; font-weight: 600; line-height: 1; }
.badge-dismiss[data-dismiss-visible="true"] .badge-icon-logo { opacity: 0; transform: scale(0.5) rotate(-60deg); }
.badge-dismiss[data-dismiss-visible="true"] .badge-icon-x { opacity: 1; transform: scale(1) rotate(0deg); }
@media (prefers-reduced-motion: reduce) {
  .mark, iframe.frame, .overlay, .badge-anchor, .badge-shell, .badge-dismiss, .badge-icon-logo, .badge-icon-x { animation: none; transition: none; }
}
`.trim()
}

function badgeMarkup(): string {
  return `<div id="alook-badge-anchor" class="badge-anchor"><span id="alook-badge" class="badge-shell" data-slot="badge" data-testid="${tid.publicPageBadge}" data-dismiss-visible="false" data-swiping="false"><a href="${ALOOK_HOME_URL}" target="_blank" rel="noopener noreferrer" draggable="false" data-testid="${tid.publicPageBadgeLink}" class="badge-link"><span class="badge-prefix">Made with</span><span class="badge-wordmark">Alook</span></a><button id="alook-badge-dismiss" type="button" data-testid="${tid.publicPageBadgeDismiss}" data-dismiss-visible="false" aria-label="Hide Made with Alook badge" class="badge-dismiss"><span aria-hidden="true" class="badge-icon-logo"><img src="/alook.svg" alt="" width="18" height="18"></span><span aria-hidden="true" class="badge-icon-x">&times;</span></button></span></div>`
}

function badgeScript(): string {
  return `
(function(){
  var anchor=document.getElementById('alook-badge-anchor');
  var badge=document.getElementById('alook-badge');
  var dismiss=document.getElementById('alook-badge-dismiss');
  if(!anchor||!badge||!dismiss)return;
  var hovered=false,focused=false,swipe=null,suppressClick=false;
  function syncDismiss(){var v=(hovered||focused)?'true':'false';badge.dataset.dismissVisible=v;dismiss.dataset.dismissVisible=v;}
  function hide(){anchor.hidden=true;}
  badge.addEventListener('pointerenter',function(e){if(e.pointerType!=='touch'){hovered=true;syncDismiss();}});
  badge.addEventListener('pointerleave',function(){hovered=false;syncDismiss();});
  dismiss.addEventListener('focus',function(){focused=true;syncDismiss();});
  dismiss.addEventListener('blur',function(){focused=false;syncDismiss();});
  dismiss.addEventListener('click',function(e){e.stopPropagation();hide();});
  badge.addEventListener('pointerdown',function(e){
    suppressClick=false;
    if(!e.isPrimary||(e.pointerType==='mouse'&&e.button!==0))return;
    if(e.target&&e.target.closest&&e.target.closest('button'))return;
    swipe={id:e.pointerId,x:e.clientX,y:e.clientY,t:performance.now(),active:false};
  });
  badge.addEventListener('pointermove',function(e){
    if(!swipe||swipe.id!==e.pointerId)return;
    var dx=e.clientX-swipe.x,dy=e.clientY-swipe.y;
    if(!swipe.active){
      if(Math.abs(dy)>Math.abs(dx)&&Math.abs(dy)>=8){swipe=null;return;}
      if(dx<8)return;
      swipe.active=true;badge.dataset.swiping='true';
      try{badge.setPointerCapture&&badge.setPointerCapture(e.pointerId);}catch(_){}
    }
    var off=Math.max(0,dx);
    anchor.style.transform='translateX('+off+'px)';
    anchor.style.opacity=String(Math.max(0.25,1-off/120));
  });
  function endSwipe(e,cancel){
    if(!swipe||swipe.id!==e.pointerId)return;
    var s=swipe;swipe=null;
    try{badge.hasPointerCapture&&badge.hasPointerCapture(e.pointerId)&&badge.releasePointerCapture(e.pointerId);}catch(_){}
    badge.dataset.swiping='false';
    if(!s.active){anchor.style.transform='';anchor.style.opacity='';return;}
    if(!cancel){
      suppressClick=true;
      var dx=Math.max(0,e.clientX-s.x),v=dx/Math.max(1,performance.now()-s.t);
      if(dx>=48||(dx>=24&&v>=0.35)){hide();return;}
    }
    anchor.style.transform='';anchor.style.opacity='';
  }
  badge.addEventListener('pointerup',function(e){endSwipe(e,false);});
  badge.addEventListener('pointercancel',function(e){endSwipe(e,true);});
  badge.addEventListener('click',function(e){if(suppressClick){suppressClick=false;e.preventDefault();e.stopPropagation();}},true);
})();`
}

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
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="strict-origin"><meta name="robots" content="noindex,nofollow"><title>Page unavailable · Alook</title><style nonce="${nonce}">${baseCss()}</style></head><body><main class="state" data-testid="${tid.publicPageUnavailable}"><span class="state-icon" aria-hidden="true">&#128274;</span><div><h1>Page unavailable</h1><p>This page is unavailable or sharing is turned off.</p></div><a href="${ALOOK_HOME_URL}" class="btn">Go to Alook</a></main>${badgeMarkup()}<script nonce="${nonce}">${badgeScript()}</script></body></html>`
  const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
  return new Response(html, { status, headers: commonHeaders(csp) })
}

export function renderPublicPageRateLimitedResponse(retryAfterSec: number): Response {
  const nonce = randomBytes(18).toString("base64url")
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="strict-origin"><meta name="robots" content="noindex,nofollow"><title>Too many requests · Alook</title><style nonce="${nonce}">${baseCss()}</style></head><body><main class="state"><span class="state-icon" aria-hidden="true">!</span><div><h1>Please try again shortly</h1><p>Too many page opens in a short time. Wait a moment and reload.</p></div><a href="${ALOOK_HOME_URL}" class="btn">Go to Alook</a></main>${badgeMarkup()}<script nonce="${nonce}">${badgeScript()}</script></body></html>`
  const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
  return new Response(html, {
    status: 429,
    headers: { ...commonHeaders(csp), "Retry-After": String(retryAfterSec) },
  })
}

export function renderPublicPageResponse(input: {
  token: string
  title: string
  pageOrigin: string
  directUrl?: string | null
  contentOrigin: string | null
  openAction: string | null
  openAssertion: string | null
  embedUrl: string
}): Response {
  const nonce = randomBytes(18).toString("base64url")
  const escapedTitle = escapeHtml(input.title)
  const useDirectContent = Boolean(input.directUrl && input.contentOrigin)
  const preconnects = [
    ...(input.contentOrigin ? [`<link rel="preconnect" href="${escapeHtml(input.contentOrigin)}">`] : []),
    `<link rel="preconnect" href="${escapeHtml(input.pageOrigin)}" crossorigin>`,
  ].join("")

  const useDirectPost = !useDirectContent && Boolean(input.openAction && input.openAssertion)
  const formHtml = useDirectPost
    ? `<form id="alook-open-form" method="POST" target="${PUBLIC_FRAME_NAME}" action="${escapeHtml(input.openAction!)}" hidden><input id="alook-open-assertion" type="hidden" name="assertion" value="${escapeHtml(input.openAssertion!)}"></form>`
    : ""
  const frameSrcAttr = useDirectContent
    ? ` src="${escapeHtml(input.directUrl!)}"`
    : (useDirectPost ? "" : ` src="${escapeHtml(input.embedUrl)}"`)

  const configJson = escapeScriptJson({
    token: input.token,
    pageOrigin: input.pageOrigin,
    contentOrigin: input.contentOrigin,
    protocol: OPEN_ARTIFACT_HOST_PROTOCOL,
    useDirectContent,
    useDirectPost,
  })

  const viewerScript = `
(function(){
  var cfg=${configJson};
  var frame=document.getElementById('alook-public-frame');
  var overlay=document.getElementById('alook-public-loading');
  var errBox=document.getElementById('alook-public-error');
  var retryBtn=document.getElementById('alook-public-retry');
  var form=document.getElementById('alook-open-form');
  var assertionInput=document.getElementById('alook-open-assertion');
  var activeDirect=cfg.useDirectContent;
  var activeOrigin=cfg.useDirectContent&&cfg.contentOrigin?cfg.contentOrigin:cfg.pageOrigin;
  var revealed=false;
  var fallbackTimer=null;
  var mq=window.matchMedia?window.matchMedia('(prefers-color-scheme: dark)'):null;

  function scheme(){return mq&&mq.matches?'dark':'light';}
  function postHello(){
    if(!frame||!frame.contentWindow)return;
    frame.contentWindow.postMessage({openArtifact:'host_hello',protocol:cfg.protocol,caps:{toolbar:true,switcher:true},theme:{scheme:scheme()}},activeOrigin);
  }
  function reveal(){
    if(revealed)return;
    revealed=true;
    if(fallbackTimer){clearTimeout(fallbackTimer);fallbackTimer=null;}
    if(frame){frame.dataset.visible='true';frame.removeAttribute('aria-hidden');}
    if(overlay){overlay.classList.add('fade-out');setTimeout(function(){overlay.hidden=true;},190);}
  }
  function armFallback(){
    if(fallbackTimer)clearTimeout(fallbackTimer);
    fallbackTimer=setTimeout(reveal,12000);
  }
  function showError(){
    if(fallbackTimer){clearTimeout(fallbackTimer);fallbackTimer=null;}
    if(frame)frame.hidden=true;
    if(overlay)overlay.hidden=true;
    if(errBox)errBox.hidden=false;
  }
  if(frame){frame.addEventListener('load',function(){if(activeDirect)reveal();});}
  window.addEventListener('message',function(e){
    if(!frame||e.source!==frame.contentWindow||e.origin!==activeOrigin)return;
    var d=e.data;
    if(!d||typeof d!=='object')return;
    if(d.openArtifact==='shell_hello'){postHello();}
    else if(d.openArtifact==='shell_ready'){reveal();}
    else if(d.openArtifact==='bootstrap_error'){showError();}
    else if(d.openArtifact==='open_external'&&typeof d.url==='string'&&/^https?:\\/\\//i.test(d.url)){window.open(d.url,'_blank','noopener,noreferrer');}
  });
  if(mq&&mq.addEventListener){mq.addEventListener('change',postHello);}
  if(retryBtn){
    retryBtn.addEventListener('click',function(){
      retryBtn.disabled=true;
      fetch('/api/public/pages/'+encodeURIComponent(cfg.token)+'/viewer-token',{method:'POST',credentials:'omit'})
        .then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json();})
        .then(function(data){
          revealed=false;
          if(errBox)errBox.hidden=true;
          if(overlay){overlay.classList.remove('fade-out');overlay.hidden=false;}
          if(frame){frame.hidden=false;frame.dataset.visible='false';frame.setAttribute('aria-hidden','true');}
          if(data.directUrl&&cfg.contentOrigin&&typeof data.directUrl==='string'&&data.directUrl.indexOf(cfg.contentOrigin+'/')===0&&frame){
            activeDirect=true;
            activeOrigin=cfg.contentOrigin;
            frame.src=data.directUrl;
          }else if(data.openAction&&data.openAssertion&&typeof data.openAction==='string'&&data.openAction.indexOf(cfg.pageOrigin+'/')===0&&form&&assertionInput){
            activeDirect=false;
            activeOrigin=cfg.pageOrigin;
            form.action=data.openAction;
            assertionInput.value=data.openAssertion;
            form.submit();
          }else if(data.embedUrl&&typeof data.embedUrl==='string'&&data.embedUrl.indexOf(cfg.pageOrigin+'/')===0&&frame){
            activeDirect=false;
            activeOrigin=cfg.pageOrigin;
            frame.src=data.embedUrl;
          }else{
            throw new Error('Untrusted origin');
          }
          armFallback();
        })
        .catch(function(){showError();})
        .finally(function(){retryBtn.disabled=false;});
    });
  }
  if(cfg.useDirectPost&&form){form.submit();}
  armFallback();
})();`

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="strict-origin"><meta name="robots" content="noindex,nofollow"><title>${escapedTitle} · Alook</title>${preconnects}<style nonce="${nonce}">${baseCss()}</style></head><body><main class="shell"><iframe id="alook-public-frame" name="${PUBLIC_FRAME_NAME}" data-testid="${tid.publicPageFrame}" title="${escapedTitle}"${frameSrcAttr} sandbox="${OPEN_ARTIFACT_SANDBOX}" allow="${OPEN_ARTIFACT_FRAME_ALLOW}" referrerpolicy="strict-origin" aria-hidden="true" class="frame"></iframe><div id="alook-public-loading" role="status" aria-live="polite" aria-atomic="true" data-testid="${tid.publicPageLoading}" class="overlay"><div class="mark" aria-hidden="true"><img src="/alook.svg" alt="" width="24" height="24"></div><div><p class="loading-title">${escapedTitle}</p><p class="loading-label">Opening page…</p></div></div><div id="alook-public-error" class="state" hidden><span class="state-icon" aria-hidden="true">!</span><div><h1>Couldn&apos;t open page</h1><p>This page couldn&apos;t finish loading. Try again in a moment.</p></div><button id="alook-public-retry" type="button" class="btn">Retry</button></div>${formHtml}</main>${badgeMarkup()}<script nonce="${nonce}">${viewerScript}${badgeScript()}</script></body></html>`

  const frameSrc = input.contentOrigin
    ? `frame-src ${input.contentOrigin} ${input.pageOrigin}`
    : `frame-src ${input.pageOrigin}`

  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "connect-src 'self'",
    frameSrc,
    `form-action ${input.pageOrigin}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ")

  return new Response(html, { status: 200, headers: commonHeaders(csp) })
}

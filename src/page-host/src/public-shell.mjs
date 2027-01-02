import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

const ALOOK_HOME_URL = "https://alook.ai";
const PUBLIC_FRAME_NAME = "alook-public-page-frame";
const STATIC_PAGE_SANDBOX = "allow-scripts allow-same-origin allow-downloads allow-popups allow-popups-to-escape-sandbox";
const STATIC_PAGE_FRAME_ALLOW = "fullscreen";
const PUBLIC_FAVICON_HTML = `<link rel="icon" type="image/svg+xml" href="/alook.svg"><link rel="icon" href="/favicon.ico">`;

export const ALOOK_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" fill="none"><g clip-path="url(#a)"><path d="M-26.6 311.2-39.9 185C-56 31.6 22.4-72.3 148.9-102.7 194.5-113.8 206.8-178.9 309.8-189.7 482.2-207.8 613.3-72.8 633 114.3l13.3 126.2c12.1 115.6-86.4 189.8-317.7 214.1S-14.4 426.9-26.6 311.2Z" fill="#FE4365"/><path d="m523.7 365.2 26.9-306.6c5.7-65.2 60.6-97 127.7-91.2L1015.5-3.1c67.1 5.9 115.6 46.8 109.9 112l-26.8 306.5c-8.7 99.7-100 149.6-301.2 132s-282.4-82.6-273.7-182.2Z" fill="#8A5A9E"/><path d="m-78.8 606.4-7.1-101.8c-7.1-101.7 47-156.6 120.4-178.8-7.5-59.1 37.9-91.3 86.3-57.2 15-53.8 91.3-59.2 112.1-6.1 49.8-42.7 106.4-12.6 103.7 45.6 69.2 15.6 113.1 58.5 120.1 158.6l7.2 101.7c6.5 93.3-74.8 150.1-261.3 163.2S-72.3 699.7-78.8 606.4Z" fill="#45ADA8"/><path d="m-110 949.4 10.2-97.4C-85.8 719 24.7 635.4 172.1 637.8c158.9 1.9 264.1 109.8 247.4 268.8l-10.3 97.3c-9.4 89.3-95.6 129.4-274.1 110.7s-254.5-76-245.1-165.2Z" fill="#6A8CAF"/><path d="m73.4 800 6.9-198c8.4-240.8 152.1-384.4 354.3-403.8 72.9-7.4 106.1-105.3 267.8-99.7 270.5 9.5 443.9 246.8 433.6 540.4l-6.9 198c-6.3 181.4-174.7 274.6-537.6 262S67 981.4 73.4 800Z" fill="#FF9915"/><circle cx="499.8" cy="467.5" r="69.5" fill="#fff"/><circle cx="522.4" cy="480.5" r="33" fill="#000"/><circle cx="758.5" cy="467.5" r="69.5" fill="#fff"/><circle cx="781.1" cy="480.5" r="33" fill="#000"/><path d="M711.5 571.1c10.6-8.1 25.9-6 34 4.6 8.1 10.7 6 25.9-4.7 34-60.2 45.8-132.2 59.5-213.4 43.3-13.2-2.6-21.7-15.4-19.1-28.5 2.7-13.2 15.4-21.7 28.6-19.1 69.7 14 127 1.8 174.6-34.3Z" fill="#000"/></g><defs><clipPath id="a"><rect width="1024" height="1024" rx="236" fill="#fff"/></clipPath></defs></svg>`;

export const ALOOK_FAVICON_ICO = new Uint8Array(
  Buffer.from(
    "AAABAAIAICAAAAAAIAAtAwAAJgAAABAQAAAAACAArQEAAFMDAACJUE5HDQoaCgAAAA1JSERSAAAAIAAAACAIBgAAAHN6evQAAAL0SURBVHgB7cADoCRZlsbx/3fujcjMp3JLY65t27Zt27Zt27ZtaYyelkqvnjIzIu75drdqeqaHO2vVr/Lfi8q/g7/rwceZlq9F+qW5n+K3oV3SB579a/5liH8Df9eDjzMcfhbw0bxgf43iu+kW36P3uXWX5w/xr+Rvu+61yfwu8IN5kehWIt5HH3DPb/O8EP8Cf9d1D2ZorwW8NPDawEvzbxIfow+696t5TogXwN923WuT7auAl+Y/ingffeDZ7+bZEM/F3/Xg4wxH3wV+a/5T6G30Qff9NFcgHsDf9eDjDIe/Bbw0/2l0K/3Gy+h9bt0FCB5oPPwp4KX5T+UHMx5+NlcQPJO/9cx7Y16b/wrmvbiC4H7WZ/EvOfXi8OY/BW/43XDqxXker/J58OY/BS/3CfwLjvtbz7w3QAD4W8+8N/jB/Eve/Kfghlfja37myey+9OfzHF7ig+AlPojfftLIT9/+CLj+1Xjh9NYAAYD12rwoZsf47d/+bT76oz+ar/6OH+c59DsAfPZnfzZv8zZvA9s380LZrwUgAH/LmYvAcf4lj3xneO2v5au/4ot574f8LcfP/TrP0h+Dt/hpfvvvzrL7tD/mraev5F/Ul4cIwN9yxvx3iPI64W8989L8O916Pnmf79lHH3SWW88n/wpUVI7jxr/Ge3/3Ps+4kADcer5x67nGsUXwWW++yYNPBf8KVP4N3vqlZ/z2k0b++vaJ93rlOQ8+XXjrl+o5viH+laj8G7z1S/e89Uv3/Aeg8t+Lyn8vKpmvzX8fgojf5r8Plf9G+oB7fjv0Aff8NugZ/JfTMwACAPTV/Nf7boAA0Afd+9Wg7+G/jP6GfuOrAYJn0gfd994QH8N/Ov0Nfby13ufWXQDxXPxd1z2YId8b/NHAMf7jXAJ9Nf3GV+t9bt3lCsQL4W+77rVxe2vMS4MeDH4Q/yp6BvDbyL9Nt/nTep9bd3lOiH8lf9t1r8393B6M9WAA5FtRuZVn0gfc89v8yxD/vfhHkmLRkLMzLAUAAAAASUVORK5CYIKJUE5HDQoaCgAAAA1JSERSAAAAEAAAABAIBgAAAB/z/2EAAAF0SURBVHgB7cADoCRZlsbx/3fujcjMp3JLY65t27Zt27Zt27ZtaYyelkqvnjIzIu75drdqeqaHO2vVr/Iv8LeeeWkox+h4ht7nnlt5TogXwN9yzVsDXwV+MM/216DP0Qfd99NcgXgAf9t1r022twJeG3hpXqD4GH3QvV8NIJ7J33Lmq4CP5kWmt9EH3ffTAeBvueazgY/mX+erAMLfdd2DwR/FAz34Tbn1VX8Krn81AHi5T+DWV/0p6I/xbH6wv+261w6GfGngOM/lu3/817h1twBAf4zP+pJvgNkxnkPma8vfcs1ngz+L57J7ZGoRB2vz648feIeXmzGrPBd9T0U+jnkef3X7xC/83cBGL17xwR2zyvPhB1fMS/N8vM6jOl7nUR0vlLRb+fcwfx1Iu/zbEZjv5t9KvjX0Qff9NOJr+NeSfkYfePa7xTP5u657MGP7aKzXBr8UL9jvIL5bH3j2uwHEC+Fvu+61uV/lVr3PPbfynPhHqR9kX2kLnZkAAAAASUVORK5CYII=",
    "base64",
  ),
);

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeScriptJson(value) {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function cspSha256(content) {
  return `'sha256-${createHash("sha256").update(content, "utf8").digest("base64")}'`;
}

const BASE_CSS = `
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
html, body { height: 100%; margin: 0; background: var(--bg); color: var(--fg); font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-kerning: normal; font-optical-sizing: auto; text-autospace: normal; -webkit-font-smoothing: antialiased; }
main.shell { position: fixed; inset: 0; display: flex; flex-direction: column; background: var(--bg); }
iframe.frame { width: 100%; height: 100%; flex: 1; border: 0; background: var(--bg); opacity: 0; transition: opacity 180ms ease-out; }
iframe.frame[data-visible="true"] { opacity: 1; }
.overlay { position: absolute; inset: 0; z-index: 10; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; padding: 32px 24px; text-align: center; background: var(--bg); pointer-events: none; user-select: none; transition: opacity 180ms ease-out; }
.overlay[hidden] { display: none; }
.overlay.fade-out { opacity: 0; }
.mark { width: 44px; height: 44px; border-radius: 12px; display: grid; place-items: center; background: var(--pill-bg); animation: pulse 1.4s ease-in-out infinite; }
.mark img { width: 24px; height: 24px; display: block; }
@keyframes pulse { 0%, 100% { transform: scale(1); opacity: 0.92; } 50% { transform: scale(1.06); opacity: 1; } }
.loading-title { max-width: 320px; margin: 0; font-size: 0.875rem; font-weight: 500; line-height: 1.4; letter-spacing: -0.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.loading-label { margin: 4px 0 0; font-size: 0.75rem; color: var(--muted); }
.state { min-height: 100dvh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; padding: 48px 24px; text-align: center; background: var(--bg); }
.state[hidden] { display: none; }
.state-icon { width: 48px; height: 48px; border-radius: 9999px; display: grid; place-items: center; background: var(--pill-bg); color: var(--muted); font-size: 1.125rem; }
.state h1 { margin: 0; font-size: 1rem; font-weight: 600; line-height: 1.3; text-wrap: balance; }
.state p { margin: 6px 0 0; max-width: 34ch; font-size: 0.875rem; line-height: 1.5; color: var(--muted); text-wrap: pretty; }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 2.25rem; padding: 0 14px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--fg); font-family: inherit; font-size: 0.8125rem; font-weight: 500; line-height: 1.2; text-decoration: none; cursor: pointer; }
@media (max-width: 639px), (pointer: coarse) { .btn { min-height: 2.75rem; } }
.btn:hover { border-color: var(--muted); }
.badge-anchor { position: fixed; z-index: 50; right: calc(16px + env(safe-area-inset-right)); bottom: calc(16px + env(safe-area-inset-bottom)); transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1), opacity 180ms ease-out; }
.badge-anchor[hidden] { display: none; }
.badge-shell { position: relative; display: inline-flex; align-items: center; height: 36px; border: 1px solid var(--border); border-radius: 9999px; background: var(--surface); color: var(--fg); box-shadow: var(--shadow); touch-action: pan-y; user-select: none; -webkit-user-select: none; transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1), box-shadow 180ms cubic-bezier(0.2, 0.8, 0.2, 1); }
.badge-shell:hover, .badge-shell:focus-within { transform: translateY(-1px); box-shadow: var(--shadow-hover); }
.badge-shell[data-swiping="true"] { transform: none; transition: none; }
.badge-link { display: inline-flex; height: 34px; align-items: center; gap: 5px; border-radius: 9999px; padding: 0 14px 0 36px; text-decoration: none; color: inherit; -webkit-user-drag: none; }
.badge-prefix { font-size: 0.75rem; font-weight: 500; color: var(--muted); }
.badge-wordmark { font-size: 0.9375rem; font-weight: 700; letter-spacing: -0.02em; color: var(--primary); }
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
`.trim();

const BASE_CSS_HASH = cspSha256(BASE_CSS);

const BADGE_MARKUP = `<div id="alook-badge-anchor" class="badge-anchor"><span id="alook-badge" class="badge-shell" data-slot="badge" data-testid="public-page-badge" data-dismiss-visible="false" data-swiping="false"><a href="${ALOOK_HOME_URL}" target="_blank" rel="noopener noreferrer" draggable="false" data-testid="public-page-badge-link" class="badge-link"><span class="badge-prefix">Made with</span><span class="badge-wordmark">Alook</span></a><button id="alook-badge-dismiss" type="button" data-testid="public-page-badge-dismiss" data-dismiss-visible="false" aria-label="Hide Made with Alook badge" class="badge-dismiss"><span aria-hidden="true" class="badge-icon-logo"><img src="/alook.svg" alt="" width="18" height="18"></span><span aria-hidden="true" class="badge-icon-x">&times;</span></button></span></div>`;

const BADGE_SCRIPT = `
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
})();`;

const BADGE_SCRIPT_HASH = cspSha256(BADGE_SCRIPT);

function commonHeaders(csp, extra = {}) {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "private, no-store",
    "referrer-policy": "strict-origin",
    "x-robots-tag": "noindex, nofollow",
    "x-content-type-options": "nosniff",
    "content-security-policy": csp,
    ...extra,
  };
}

export function renderPublicShareUnavailableResponse(status = 404) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="strict-origin"><meta name="robots" content="noindex,nofollow">${PUBLIC_FAVICON_HTML}<title>Page unavailable · Alook</title><style>${BASE_CSS}</style></head><body><main class="state" data-testid="public-page-unavailable"><span class="state-icon" aria-hidden="true">&#128274;</span><div><h1>Page unavailable</h1><p>This page is unavailable or sharing is turned off.</p></div><a href="${ALOOK_HOME_URL}" class="btn">Go to Alook</a></main>${BADGE_MARKUP}<script>${BADGE_SCRIPT}</script></body></html>`;
  const csp = `default-src 'none'; script-src ${BADGE_SCRIPT_HASH}; style-src ${BASE_CSS_HASH}; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
  return new Response(html, { status, headers: commonHeaders(csp) });
}

export function renderPublicSharePageResponse(input, extraHeaders = {}) {
  const escapedTitle = escapeHtml(input.title || "Alook Page");
  const contentOrigin = input.contentOrigin;
  const directUrl = input.directUrl;
  const preconnects = contentOrigin ? `<link rel="preconnect" href="${escapeHtml(contentOrigin)}">` : "";

  const isLive = Boolean(input.isLive);
  const liveTicket = typeof input.liveTicket === "string" && input.liveTicket ? input.liveTicket : null;
  const configJson = escapeScriptJson({
    token: input.token, contentOrigin: contentOrigin || "", ...(isLive ? { isLive: true, liveTicket } : {}),
  });
  const liveMsgJs = isLive ? `
    if(m.method==='live.ticket'){
      if(!cfg.isLive)return replyFrame(m.id,false,{code:'NOT_LIVE',message:'Live disabled'});
      fetch('/api/public/pages/'+encodeURIComponent(cfg.token)+'/viewer-token',{method:'POST',credentials:'omit'})
        .then(function(r){if(!r.ok)throw 0;return r.json();})
        .then(function(d){
          if(!d||!d.liveTicket)throw 0;
          cfg.liveTicket=d.liveTicket;
          replyFrame(m.id,true,{liveTicket:d.liveTicket,isLive:Boolean(d.isLive)});
        })
        .catch(function(){replyFrame(m.id,false,{code:'TICKET_FAILED',message:'Could not refresh live ticket'});});
      return;
    }` : `
    if(m.method==='live.ticket')return replyFrame(m.id,false,{code:'NOT_LIVE',message:'Live disabled'});`;
  const vidJs = isLive
    ? "var vid='';var vk='alook_vid:'+cfg.token;var vRe=/^[A-Za-z0-9_-]{12,64}$/;var mkVid=function(){"
      + "var u=typeof crypto!=='undefined'&&crypto&&crypto.randomUUID?crypto.randomUUID().replace(/-/g,''):'';"
      + "return vRe.test(u)?u:Math.random().toString(36).slice(2,10)"
      + "+Math.random().toString(36).slice(2,10)+Date.now().toString(36);};"
      + "try{var s=localStorage.getItem(vk)||'';"
      + "vid=vRe.test(s)?s:mkVid();if(vid!==s)localStorage.setItem(vk,vid);}"
      + "catch(_){vid=vRe.test(vid)?vid:mkVid();}"
    : "";
  const initLiveFields = isLive
    ? "isLive:Boolean(cfg.isLive),liveTicket:cfg.liveTicket,vid:vid" : "isLive:false,liveTicket:null";
  const liveRetryJs = isLive ? `
          cfg.isLive=Boolean(data&&data.isLive);
          cfg.liveTicket=data&&typeof data.liveTicket==='string'?data.liveTicket:null;` : "";
  const scriptBody = `
(function(){
  var cfg=${configJson};${vidJs}
  var frame=document.getElementById('alook-public-frame');
  var overlay=document.getElementById('alook-public-loading');
  var errBox=document.getElementById('alook-public-error');
  var retryBtn=document.getElementById('alook-public-retry');
  var revealed=false,fallbackTimer=null;
  function reveal(){
    if(revealed)return;
    revealed=true;
    if(fallbackTimer){clearTimeout(fallbackTimer);fallbackTimer=null;}
    if(frame){frame.dataset.visible='true';frame.removeAttribute('aria-hidden');}
    if(overlay){overlay.classList.add('fade-out');setTimeout(function(){overlay.hidden=true;},200);}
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
  function replyFrame(id,ok,payload){
    if(frame&&frame.contentWindow&&cfg.contentOrigin){
      var msg=ok?{channel:'alook-page-v1',id:id,ok:true,result:payload}
        :{channel:'alook-page-v1',id:id,ok:false,error:payload};
      frame.contentWindow.postMessage(msg,cfg.contentOrigin);
    }
  }
  window.addEventListener('message',function(e){
    var m=e.data;
    if(!frame||e.source!==frame.contentWindow||!cfg.contentOrigin||e.origin!==cfg.contentOrigin)return;
    if(!m||typeof m!=='object'||m.channel!=='alook-page-v1')return;
    if(m.event==='frame.ready'){reveal();return;}
    if(typeof m.id!=='string')return;
    if(m.method==='init'){
      reveal();
      return replyFrame(m.id,true,{mode:'public',canWrite:false,canSend:false,botName:null,${initLiveFields}});
    }${liveMsgJs}
    replyFrame(m.id,false,{code:'READ_ONLY',message:'This shared link is view only'});
  });
  if(frame){frame.addEventListener('load',function(){reveal();});}
  if(retryBtn){
    retryBtn.addEventListener('click',function(){
      retryBtn.disabled=true;
      fetch('/api/public/pages/'+encodeURIComponent(cfg.token)+'/viewer-token',{method:'POST',credentials:'omit'})
        .then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json();})
        .then(function(data){
          revealed=false;${liveRetryJs}
          if(errBox)errBox.hidden=true;
          if(overlay){overlay.classList.remove('fade-out');overlay.hidden=false;}
          if(frame){frame.hidden=false;frame.dataset.visible='false';frame.setAttribute('aria-hidden','true');}
          if(data.directUrl&&data.contentOrigin&&typeof data.directUrl==='string'
            &&data.directUrl.indexOf(data.contentOrigin+'/')===0&&frame){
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
})();`;

  const frameOrigins = [...new Set([contentOrigin].filter(Boolean))].join(" ");
  const scriptHash = cspSha256(scriptBody);
  const csp = `default-src 'none'; script-src ${BADGE_SCRIPT_HASH} ${scriptHash}; style-src ${BASE_CSS_HASH}; img-src 'self' data:; connect-src 'self'; frame-src ${frameOrigins}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
  const html = [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="referrer" content="strict-origin">',
    '<meta name="robots" content="noindex,nofollow">',
    PUBLIC_FAVICON_HTML,
    `<title>${escapedTitle} · Alook</title>${preconnects}<style>${BASE_CSS}</style></head><body>`,
    '<main class="shell" data-testid="public-page-viewer">',
    '<div id="alook-public-loading" class="overlay" role="status" aria-live="polite" aria-busy="true">',
    '<div class="mark"><img src="/alook.svg" alt="" width="24" height="24"></div>',
    `<div><p class="loading-title">${escapedTitle}</p><p class="loading-label">Opening page…</p></div></div>`,
    `<iframe id="alook-public-frame" name="${PUBLIC_FRAME_NAME}" class="frame" title="${escapedTitle}"`,
    ` src="${escapeHtml(directUrl)}" data-testid="public-page-frame" data-visible="false" aria-hidden="true"`,
    ` sandbox="${STATIC_PAGE_SANDBOX}" allow="${STATIC_PAGE_FRAME_ALLOW}" referrerpolicy="strict-origin"></iframe>`,
    '<section id="alook-public-error" class="state" hidden role="alert">',
    '<span class="state-icon" aria-hidden="true">!</span>',
    "<div><h1>Couldn't open page</h1><p>This page could not be loaded right now.</p></div>",
    '<button id="alook-public-retry" type="button" class="btn">Retry</button></section></main>',
    `${BADGE_MARKUP}<script>${BADGE_SCRIPT}</script><script>${scriptBody}</script></body></html>`,
  ].join("");

  return new Response(html, { status: 200, headers: commonHeaders(csp, extraHeaders) });
}

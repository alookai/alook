import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { here, pin, prepare, run, upstream } from "./prepare.mjs";
import { SHARED_EDITOR_BASE, shareEditorAssets } from "./editor-assets.mjs";

prepare();

function patch(file, edit, previousEdit) {
  const original = execFileSync("git", ["show", `${pin.revision}:${file}`], { cwd: upstream, encoding: "utf8" });
  const modified = edit(original);
  const path = resolve(upstream, file);
  const current = readFileSync(path, "utf8");
  if (current !== original && current !== modified && (!previousEdit || current !== previousEdit(original))) throw new Error(`Unrecognized upstream change in ${file}`);
  writeFileSync(path, modified);
}

function replaceOnce(text, before, after) {
  if (text.split(before).length !== 2) throw new Error(`Pinned upstream seam changed: ${before}`);
  return text.replace(before, after);
}

for (const type of ["design", "design-system", "whiteboard", "data", "slides", "sheets", "docs", "motion"]) {
  patch(`packages/${type}-editor/vite.config.ts`, text => replaceOnce(text, "base: './',", `base: ${JSON.stringify(SHARED_EDITOR_BASE)},`));
}

patch("packages/host-cloudflare/src/plugins.ts", (text) => {
  text = replaceOnce(text, "export function startCloudflarePlugins(input: {", "export function startCloudflarePlugins(input: {\n  fetch?: typeof fetch;");
  text = replaceOnce(text, "services: pluginServices({", "services: pluginServices({\n      ...(input.fetch ? { fetch: input.fetch } : {}),");
  return `import type { ProductEnv } from './bindings.ts';\nimport { alookWebFetch } from ${JSON.stringify(resolve(here, "src/plugin.mjs"))};\n${text}\n
export function alookPluginFetch(env: ProductEnv): typeof fetch | undefined {
  if (!env.ALOOK_WEB && env.ALOOK_WEB_DEV_LOOPBACK !== '1') return undefined;
  return (input, init) => alookWebFetch(env, input, init);
}\n`;
});
function patchSiteCore(text) {
  text = replaceOnce(text, "import { startCloudflarePlugins, type PluginModules }", "import { alookPluginFetch, startCloudflarePlugins, type PluginModules }");
  text = replaceOnce(text, "  signPageToken,", "  signPageToken,\n  pageHostFits,\n  pageHostOpaque,\n  pageOriginOf,\n  shellBoot,\n  inlineBoot,\n  builtPage,\n  SHELL_BOOT_PLACEHOLDER,\n  type ArtifactRole,\n  type Principal,");
  text = replaceOnce(text, "vars: stringVars(env),\n        modules:", "vars: stringVars(env),\n        fetch: alookPluginFetch(env),\n        modules:");
  text = replaceOnce(text,
`  async scheduled(): Promise<void> {
    if (this.configError) return;
    const catalog = await this.ready();
    const sessions = await catalog.purgeExpiredSessions();
    const codes = await catalog.expireDeviceCodes();
    const plugins = this.plugins;
    const trashed = await purgeExpiredTrash(catalog, (id) => this.removeArtifact(id), {
      days: parseTrashDays(stringVars(this.env)),
      now: this.#now(),
      log: this.#log,
      ...(plugins ? { onPurged: (artifact: ArtifactRow) => emitEvent({ plugins }, 'artifact.deleted', { artifact: artifactRef(artifact), by: { kind: 'system', id: null }, reason: 'expired' }) } : {}),
    });
    if (this.pluginRegistry) await purgeExpiredPluginKv(catalog.driver, this.#now());
    // The cron's own waitUntil holds this answer: what the plugins still do in the background is waited for here.
    await plugins?.idle();
    if (sessions || codes || trashed) this.#log(\`upkeep: purged \${sessions} expired session(s), \${codes} device code(s), \${trashed} artifact(s) from the trash\`);
  }`,
`  #alookEmbedHosts(): string[] | undefined {
    try {
      const parsed = JSON.parse(String((this.env as Record<string, unknown>).ALOOK_EMBED_ORIGINS ?? ''));
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : undefined;
    } catch { return undefined; }
  }

  async computePageHostOpaque(artifactId: string, userId: string): Promise<{ opaque: string; epoch: number } | null> {
    if (!pageHostFits(artifactId)) return null;
    const catalog = await this.ready();
    const epoch = await catalog.siteEpoch();
    const opaque = await pageHostOpaque(this.config.signingKeys, artifactId, { kind: 'user', id: userId }, epoch);
    return { opaque, epoch };
  }

  async mintDirectPageUrl(exec: ExecutionContext, input: {
    artifact: ArtifactRow;
    principal: Principal;
    role: ArtifactRole;
    staticDirectMeta?: { staticPage: boolean; ver: string; rev?: number } | null;
    isPublic?: boolean;
  }): Promise<{ directUrl: string; contentOrigin: string; staticDirect: boolean; contentVersion: string; opaque?: string }> {
    const meta = input.staticDirectMeta ?? null;
    if (input.artifact.type === PAGE_TYPE && meta?.staticPage && meta.ver && pageHostFits(input.artifact.id)) {
      const catalog = await this.ready();
      const epoch = await catalog.siteEpoch();
      const opaque = await pageHostOpaque(this.config.signingKeys, input.artifact.id, { kind: input.principal.kind, id: input.principal.id }, epoch);
      const origin = pageOriginOf(this.config, input.artifact.id, opaque);
      return {
        directUrl: \`\${origin}/_f/\${encodeURIComponent(meta.ver)}/\`,
        contentOrigin: origin,
        staticDirect: true,
        contentVersion: meta.ver,
        opaque,
      };
    }
    const services = this.services(exec);
    const page = await services.pageFor(input.artifact, input.principal, input.role);
    const parsed = new URL(page.pageUrl);
    if (this.#types.has(input.artifact.type) && input.artifact.type !== PAGE_TYPE && parsed.pathname.endsWith('/')) {
      parsed.pathname += 'index.html';
      if (input.isPublic && meta?.rev) parsed.searchParams.set('v', String(meta.rev));
    }
    return {
      directUrl: parsed.href,
      contentOrigin: parsed.origin,
      staticDirect: false,
      contentVersion: meta?.ver || (meta?.rev ? String(meta.rev) : ''),
    };
  }

  async renderDirectShell(exec: ExecutionContext, input: {
    artifact: ArtifactRow;
    principal: Principal;
    role: ArtifactRole;
    embedHosts?: string[];
    setCookie?: string;
    preconnect?: string | null;
  }): Promise<Response> {
    const services = this.services(exec);
    const plugins = this.plugins;
    const ctx: AppCtx = {
      config: this.config,
      catalog: this.catalog,
      now: this.#now,
      log: this.#log,
      ...services,
      ...(plugins ? { plugins, waitUntil: (promise: Promise<unknown>) => exec.waitUntil(promise) } : {}),
    };
    const boot = await shellBoot(ctx, input.artifact, input.principal, input.role);
    const hosts = input.embedHosts ?? this.#alookEmbedHosts();
    if (hosts && boot.cloud) (boot.cloud as Record<string, unknown>).embedHosts = hosts;
    let html = inlineBoot(await ctx.shellHtml(), SHELL_BOOT_PLACEHOLDER, boot);
    const shellUrlPath = \`/a/\${input.artifact.id}\`;
    const replaceScript = \`<script>try{if(location.pathname!==\${JSON.stringify(shellUrlPath)})history.replaceState(null,'',\${JSON.stringify(shellUrlPath)});}catch{}</script>\`;
    const preconnectTag = input.preconnect ? \`<link rel="preconnect" href="\${input.preconnect}">\` : '';
    html = html.replace('<head>', \`<head>\${preconnectTag}\${replaceScript}\`);
    return builtPage(html, this.config, input.artifact.id, {
      headers: input.setCookie ? { 'set-cookie': input.setCookie } : {},
    });
  }

  async scheduled(): Promise<void> {
    if (this.configError) return;
    const catalog = await this.ready();
    const sessions = await catalog.purgeExpiredSessions();
    await this.plugins?.idle();
    if (sessions) this.#log(\`upkeep: purged \${sessions} expired session(s)\`);
  }`);
  text = replaceOnce(text, "maxAgeMs: 2_000,", "maxAgeMs: isLocalHostName(new URL(this.config.appOrigin).hostname) && Number((this.env as Record<string, unknown>).ALOOK_AUTHZ_MAX_AGE_MS) > 0 ? Number((this.env as Record<string, unknown>).ALOOK_AUTHZ_MAX_AGE_MS) : 30_000,");
  return replaceOnce(text,
    "      ...(this.pluginRegistry ? { pluginDescriptions: () => this.pluginRegistry!.describe() } : {}),",
    "      ...(this.pluginRegistry ? { pluginDescriptions: () => this.pluginRegistry!.describe() } : {}),\n      ...(this.#alookEmbedHosts() ? { alookEmbedHosts: this.#alookEmbedHosts() } : {}),");
}
patch("packages/host-cloudflare/src/site.ts", patchSiteCore);
function patchWorkerCore(text) {
  text = replaceOnce(text, "import { startCloudflarePlugins }", "import { alookPluginFetch, startCloudflarePlugins }");
  text = replaceOnce(text, "const ROOM_IMPORT_MAX_BYTES = 256 * 1024 * 1024;", "const ROOM_IMPORT_MAX_BYTES = 32 * 1024 * 1024;");
  text = replaceOnce(text, "const ROOM_IMPORT_MAX_FILES = 20_000;", "const ROOM_IMPORT_MAX_FILES = 2000;");
  text = replaceOnce(text, "        vars,\n        modules:", "        vars,\n        fetch: alookPluginFetch(env),\n        modules:");
  text = replaceOnce(text, "import { parseCloudflareConfig, parseRoomTimings, stringVars } from './config.ts';", "import { isLocalHostName, parseCloudflareConfig, parseRoomTimings, stringVars } from './config.ts';");
  text = replaceOnce(text, "      rootOf: (id) => room!.rootOf(id),", "      rootOf: (id) => room!.rootOf(id),\n      alookEmbedOrigins: (() => { try { const parsed = JSON.parse(String(vars.ALOOK_EMBED_ORIGINS ?? '')); return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []; } catch { return []; } })(),\n      accessMaxAgeMs: isLocalHostName(new URL(parsed.config.appOrigin).hostname) && Number(vars.ALOOK_AUTHZ_MAX_AGE_MS) > 0 ? Number(vars.ALOOK_AUTHZ_MAX_AGE_MS) : 30_000,");
  text = replaceOnce(text, "  async fetch(request: Request): Promise<Response> {\n    if (this.#error", `
  #alookAccessTimer: ReturnType<typeof setTimeout> | null = null;
  #alookWatchAccess(id: string | null): void {
    if (!id || !/^art_[a-z0-9]{10,40}$/.test(id) || this.#alookAccessTimer || !this.#room || !this.#host || this.#room.holders().length === 0) return;
    const rawWatchMs = Number((this.#env as Record<string, unknown>).ALOOK_ACCESS_WATCH_MS);
    const appOrigin = String((this.#env as Record<string, unknown>).OA_APP_ORIGIN ?? '');
    let watchMs = 30_000;
    try { if (appOrigin && isLocalHostName(new URL(appOrigin).hostname) && rawWatchMs > 0) watchMs = rawWatchMs; } catch {}
    this.#alookAccessTimer = setTimeout(() => {
      const room = this.#room;
      const host = this.#host;
      if (!room || !host || room.holders().length === 0) { this.#alookAccessTimer = null; return; }
      void host.refresh(room, id).catch(() => { room.disconnectWhere(() => false); }).finally(() => { this.#alookAccessTimer = null; this.#alookWatchAccess(id); });
    }, watchMs);
  }
  async fetch(request: Request): Promise<Response> {
    const alookId = request.headers.get('x-open-artifact-artifact') ?? (isRoomCall(request) ? new URL(request.url).searchParams.get('id') : null);
    if (this.#error`);
  text = replaceOnce(text, "      return handleRoomCall(this.#room, {", "      const response = await handleRoomCall(this.#room, {");
  text = replaceOnce(text, "        refresh: (room, id) => host.refresh(room, id),", "        refresh: (room, id) => host.refresh(room, id),\n        warm: (room, id, userId, role, registerOpaque) => host.warm(id, userId, role, registerOpaque ? (opaque, ref) => room.registerPageHost(opaque, ref) : undefined),");
  text = replaceOnce(text, "      }, request);\n    }\n    return this.#room.fetch(request);", "      }, request);\n      this.#alookWatchAccess(alookId);\n      return response;\n    }\n    const response = await this.#room.fetch(request);\n    this.#alookWatchAccess(alookId);\n    return response;");
  return text;
}
function patchWorkerPrevious(text) {
  text = `import { deliverPageRequest } from ${JSON.stringify(resolve(here, "src/comments.mjs"))};\n${text}`;
  return patchWorkerCore(replaceOnce(text, "    this.#host = host;", "    host.host.typeApi.wake = (id, body) => deliverPageRequest(env, id, body);\n    host.host.typeApi.presence = async () => ({ presence: 'online', canSend: true, canSendSession: true, busy: false, agentName: 'Agent' });\n    host.host.mayAskAgent = (_id, viewer) => viewer.role === 'editor';\n    host.host.dataRefresh = async (id, viewer, request) => { await deliverPageRequest(env, id, { requests: [{ id: crypto.randomUUID(), text: 'Refresh live data' + (request.queries ? ': ' + JSON.stringify(request.queries) : ''), from: { userId: viewer.id, sourceMessageId: viewer.sourceMessageId, name: viewer.name, role: viewer.role } }] }); return { online: false }; };\n    this.#host = host;"));
}
patch("packages/host-cloudflare/src/worker.ts", (text) =>
  patchWorkerCore(replaceOnce(text, "    this.#host = host;", "    host.host.typeApi.wake = async () => { throw Object.assign(new Error('Agent feedback is disabled on Alook Page.'), { status: 403 }); };\n    host.host.typeApi.presence = async () => ({ presence: 'none', canSend: false, canSendSession: false, busy: false, agentName: 'Agent' });\n    host.host.typeApi.touch = async () => ({});\n    host.host.mayAskAgent = () => false;\n    host.host.dataRefresh = async () => ({ online: false });\n    this.#host = host;")),
patchWorkerPrevious);

patch("packages/host-cloudflare/src/room.ts", text => {
  text = replaceOnce(text,
    "import { dirname, join } from 'node:path';",
    "import { dirname, join, resolve, sep } from 'node:path';");
  text = replaceOnce(text,
    "import { PAGE_HOSTS_TABLE, PAGE_TYPE, pageScaffold, pageTitleOf, RoomFrames, sqlPageHostIndex, type PageHostIndex, type RoomPages } from './frames.ts';",
    "import { pageStaticMeta } from '@open-artifact/server-sdk/frame/core';\nimport { PAGE_HOSTS_TABLE, PAGE_TYPE, pageScaffold, pageTitleOf, RoomFrames, sqlPageHostIndex, type PageHostIndex, type RoomPages } from './frames.ts';");
  const signature = "  async importArtifact(bytes: Uint8Array, options: { id: string; limits?: ImportLimits }): Promise<{ type: string; title: string }> {";
  return replaceOnce(text, signature, `
  registerPageHost(opaque: string, ref: PrincipalRef): void {
    this.pageIndex ??= sqlPageHostIndex(this.state.storage.sql);
    this.pageIndex.set(opaque, ref);
  }

  async alookMeta(): Promise<{ staticPage: boolean; ver: string }> {
    const id = this.requireId();
    await this.boot();
    const root = this.rootOf(id);
    if (!existsSync(root)) return { staticPage: false, ver: '' };
    const guard = {
      inside: (base: string, file: string) => {
        const top = resolve(base);
        const at = resolve(file);
        return at === top || at.startsWith(top + sep);
      },
      real: (p: string) => resolve(p),
    };
    return pageStaticMeta(root, guard);
  }

  private alookImport: Promise<{ type: string; title: string }> | null = null;
  async importArtifact(bytes: Uint8Array, options: { id: string; limits?: ImportLimits }): Promise<{ type: string; title: string }> {
    const prior = this.state.storage.sql.exec<{ value: string }>("SELECT value FROM oa_room_meta WHERE key = 'alook-import'").toArray()[0];
    if (prior) return JSON.parse(prior.value);
    return this.alookImport ??= this.alookImportNew(bytes, options).then(result => {
      this.state.storage.sql.exec("INSERT INTO oa_room_meta (key, value) VALUES ('alook-import', ?)", JSON.stringify(result));
      return result;
    }).finally(() => { this.alookImport = null; });
  }
  private async alookImportNew(bytes: Uint8Array, options: { id: string; limits?: ImportLimits }): Promise<{ type: string; title: string }> {`);
});
patch("packages/host-cloudflare/src/frames.ts", text => {
  text = replaceOnce(text,
`    case 'owner':
      return { level: 'owner', canComment: true };
    case 'editor':
      return { level: 'admin', canComment: true };
    case 'commenter':
      return { level: 'view', canComment: true };`,
`    case 'owner':
      return { level: 'owner', canComment: false };
    case 'editor':
      return { level: 'admin', canComment: false };
    case 'commenter':
      return { level: 'view', canComment: false };`);
  text = replaceOnce(text,
    "    return {\n      file: (name): FrameFile | null => {",
    "    return {\n      base: build.base,\n      file: (name): FrameFile | null => {");
  text = replaceOnce(text,
    "  origins(artifactId: string): { shell: string; template: string; frameSrc: string; app: string };",
    "  origins(artifactId: string): { shell: string; template: string; frameSrc: string; app: string; outer?: string[] };");
  text = replaceOnce(text,
    "        outer: [origins.app],",
    "        outer: [...new Set([origins.app, ...(origins.outer ?? [])])],");
  text = replaceOnce(text,
    "        core.onComments = () => this.#touchComments();",
    "        core.onComments = null;");
  return replaceOnce(text,
    "      daemon: { available: true, touch: (aid, body) => typeApi.touch(aid, body), presence: (aid) => typeApi.presence(aid) },",
    "      daemon: { available: false, touch: () => Promise.resolve({}), presence: () => Promise.resolve({ presence: 'none', canSend: false, canSendSession: false, busy: false, agentName: 'Agent' }) },");
});
patch("packages/type-server/src/server.ts", text => {
  text = replaceOnce(text,
    "if (!isTypeName(type) || !hosted.has(type)) throw new HttpError(404, 'not_found', 'Not found.');",
    "if (type !== '_shared' && (!isTypeName(type) || !hosted.has(type))) throw new HttpError(404, 'not_found', 'Not found.');");
  text = replaceOnce(text,
    "inside(resolve(editorDir(type), 'assets'), file)",
    "inside(resolve(options.assetsDir, 'editors/_shared/assets'), file)");
  text = replaceOnce(text,
    "      const page = withStableAssets(html, artifact.type);",
    `      const stable = withStableAssets(html, artifact.type);
      const isAlookPublicViewer = Boolean(hosting && who.role === 'viewer' && who.id.startsWith('alook_') && (() => { try { return Buffer.from(who.id.slice(6), 'base64url').toString('utf8').startsWith('public:'); } catch { return false; } })());
      let page = (hosting?.appOrigin && !isAlookPublicViewer) ? stable.replace(/(\\s(?:src|href)=["'])\\/_open-artifact\\/editors\\/_shared\\/assets\\//g, \`$1\${hosting.appOrigin}/_open-artifact/editors/_shared/assets/\`) : stable;
      if (hosting) {
        const stores = {
          ...(artifact.db ? { db: artifact.db.documents, comments: false } : {}),
          ...(artifact.history ? { history: true } : {}),
          ...(artifact.sheet ? { sheet: true } : {}),
          ...(artifact.doc ? { doc: true } : {}),
        };
        const preload: Record<string, unknown> = {
          cloud: true,
          mayExport: mayExport(artifact.id, who),
          skipPresence: isAlookPublicViewer,
          artifact: { id: artifact.id, title: artifact.title, type: artifact.type },
          viewer: who,
          downloadsBrowser: true,
          stores,
          session: {
            artifact: { id: artifact.id, title: artifact.title, type: artifact.type },
            viewer: who,
            agent: { available: false, busy: false, waitingForPerson: false, presence: 'none', canSend: false, canSendSession: false, name: 'Agent' },
            stores,
          },
        };
        if (isAlookPublicViewer && artifact.doc) {
          const docSession = artifact.doc.session('preload', who);
          preload.docSession = docSession;
          const files = docSession.project?.files ?? [];
          const wanted = url.searchParams.get('tab');
          const ids = new Set(files.map((f) => f.id));
          const top = files
            .filter((f) => !f.subtabOf || !ids.has(f.subtabOf) || f.subtabOf === f.id)
            .sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : 1));
          const first = (wanted ? files.find((f) => f.id === wanted) : undefined) ?? top[0] ?? files[0];
          if (first) {
            try {
              const read = artifact.doc.read(first.id, who);
              if (JSON.stringify(read).length <= 524_288) preload.docRead = { tab: first.id, data: read };
            } catch { /* fall back to HTTP doc.read */ }
          }
        }
        const preloadJson = JSON.stringify(preload).replace(/[<\\u2028\\u2029]/g, (c) => \`\\\\u\${c.charCodeAt(0).toString(16).padStart(4, '0')}\`);
        const directBridge = \`(function(){try{var p=new URLSearchParams(location.search);var t=p.get('theme');if(t==='dark'||t==='light')document.documentElement.dataset.theme=t;if(p.has('open_artifact_shell')||!window.parent||window.parent===window)return;var a=window.__OA_PRELOAD__.artifact;var notify=function(){try{window.parent.postMessage({openArtifact:'shell_hello',protocol:1,version:'direct',artifact:a.id,id:a.id,title:a.title,type:a.type},'*');window.parent.postMessage({openArtifact:'shell_ready',artifact:a.id},'*');}catch{}};window.addEventListener('message',function(e){if(e.source!==window.parent||!e.data||e.data.openArtifact!=='host_hello')return;var s=e.data.theme&&e.data.theme.scheme;if(s==='dark'||s==='light')document.documentElement.dataset.theme=s;});if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',notify,{once:true});else notify();}catch{}})();\`;
        page = page.replace('<head>', \`<head><script>window.__OA_PRELOAD__=\${preloadJson};\${directBridge}</script>\`);
      }`);
  return replaceOnce(text,
    "      const pageHeaders: Record<string, string> = { 'content-security-policy': `${pageAncestors ? `frame-ancestors ${pageAncestors}; ` : ''}object-src 'none'` };",
    "      const pageHeaders: Record<string, string> = { 'content-security-policy': `${pageAncestors ? `frame-ancestors ${pageAncestors}; ` : ''}object-src 'none'`, ...(isAlookPublicViewer ? { 'x-alook-public': '1' } : {}) };");
});
patch("packages/host-cloudflare/src/fs/assets.ts", text => {
  text = replaceOnce(text,
    "  private readonly base: string;",
    "  private readonly base: string;\n  private readonly cache = new Map<string, Promise<Uint8Array | null>>();");
  return replaceOnce(text,
`  async readAsync(rel: string): Promise<Uint8Array | null> {
    const url = new URL(rel.split('/').map(encodeURIComponent).join('/'), this.base.endsWith('/') ? this.base : this.base + '/');
    const response = await this.fetcher(new Request(url));
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw fsError('EIO', 'open', rel, undefined, \`asset fetch answered \${response.status}\`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    this.fetched++;
    this.bytes += bytes.length;
    return bytes;
  }`,
`  readAsync(rel: string): Promise<Uint8Array | null> {
    let pending = this.cache.get(rel);
    if (!pending) {
      pending = (async () => {
        const url = new URL(rel.split('/').map(encodeURIComponent).join('/'), this.base.endsWith('/') ? this.base : this.base + '/');
        const response = await this.fetcher(new Request(url));
        if (response.status === 404) {
          await response.body?.cancel();
          return null;
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw fsError('EIO', 'open', rel, undefined, \`asset fetch answered \${response.status}\`);
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        this.fetched++;
        this.bytes += bytes.length;
        return bytes;
      })();
      this.cache.set(rel, pending);
      pending.catch(() => { if (this.cache.get(rel) === pending) this.cache.delete(rel); });
    }
    return pending;
  }`);
});
patch("packages/host-cloudflare/src/room-calls.ts", text => {
  text = replaceOnce(text,
    "  refresh(room: ArtifactRoom, artifactId: string): Promise<{ dropped: number }>;",
    "  refresh(room: ArtifactRoom, artifactId: string): Promise<{ dropped: number }>;\n  warm?(room: ArtifactRoom, artifactId: string, userId: string, role: 'editor' | 'viewer', registerOpaque?: boolean): Promise<{ opaque?: string } | void>;");
  text = replaceOnce(text,
    "      case 'refresh':\n        await room.ready(id);\n        return Response.json(await host.refresh(room, id));",
    `      case 'refresh':
        await room.ready(id);
        return Response.json(await host.refresh(room, id));
      case 'alookMeta':
        await room.ready(id);
        return Response.json(await room.alookMeta());
      case 'warm': {
        await room.ready(id);
        const body = (await request.json().catch(() => null)) as { userId?: unknown; role?: unknown; registerOpaque?: unknown; includeMeta?: unknown } | null;
        let warmed: { opaque?: string } | void;
        if (typeof body?.userId === 'string' && (body.role === 'editor' || body.role === 'viewer')) {
          warmed = await host.warm?.(room, id, body.userId, body.role, body.registerOpaque === true);
        }
        const meta = body?.includeMeta === true ? await room.alookMeta() : undefined;
        return Response.json({ ok: true, ...(warmed && typeof warmed === 'object' ? warmed : {}), ...(meta ? { staticPage: meta.staticPage, ver: meta.ver } : {}) });
      }`);
  return replaceOnce(text,
    "  async refresh(): Promise<{ dropped: number }> {\n    return (await this.call('refresh', { method: 'POST' })).json() as Promise<{ dropped: number }>;\n  }",
    `  async refresh(): Promise<{ dropped: number }> {
    return (await this.call('refresh', { method: 'POST' })).json() as Promise<{ dropped: number }>;
  }
  async alookMeta(): Promise<{ staticPage: boolean; ver: string }> {
    return (await this.call('alookMeta', { method: 'POST' })).json() as Promise<{ staticPage: boolean; ver: string }>;
  }
  async warm(userId: string, role: 'editor' | 'viewer', options?: { registerOpaque?: boolean; includeMeta?: boolean }): Promise<{ ok: boolean; opaque?: string; staticPage?: boolean; ver?: string }> {
    return (await this.call('warm', { method: 'POST', json: { userId, role, registerOpaque: options?.registerOpaque === true, includeMeta: options?.includeMeta === true } })).json() as Promise<{ ok: boolean; opaque?: string; staticPage?: boolean; ver?: string }>;
  }`);
});
patch("packages/host-cloudflare/src/room-host.ts", text => {
  text = replaceOnce(text, "export const ACCESS_MAX_AGE_MS = 2_000;", "export const ACCESS_MAX_AGE_MS = 30_000;");
  text = replaceOnce(text,
`  const memo = new Map<string, { value: CachedAccess | null; until: number }>();
  const lookUp = async (id: string, ref: PrincipalRef): Promise<CachedAccess | null> => {
    const key = \`\${id}\\n\${refKey(ref)}\`;
    const at = now().getTime();
    const kept = memo.get(key);
    if (kept && kept.until > at) return kept.value;
    const value = await access.role(id, ref);
    memo.set(key, { value, until: at + maxAgeMs });
    if (memo.size > 5000) memo.delete(memo.keys().next().value!);
    return value;
  };
  const invalidate = (id: string): void => {
    access.invalidate(id);
    for (const key of [...memo.keys()]) if (key.startsWith(\`\${id}\\n\`)) memo.delete(key);
  };`,
`  let lookupGeneration = 0;
  const memo = new Map<string, { value: CachedAccess | null; until: number }>();
  const inflight = new Map<string, Promise<CachedAccess | null>>();
  const lookUp = async (id: string, ref: PrincipalRef): Promise<CachedAccess | null> => {
    const key = \`\${id}\\n\${refKey(ref)}\`;
    const at = now().getTime();
    const kept = memo.get(key);
    if (kept && kept.until > at) return kept.value;
    const pending = inflight.get(key);
    if (pending) return pending;
    const generation = lookupGeneration;
    const task = access.role(id, ref).then((value) => {
      if (generation === lookupGeneration && value !== null) {
        memo.set(key, { value, until: now().getTime() + maxAgeMs });
        if (memo.size > 5000) memo.delete(memo.keys().next().value!);
      }
      return value;
    }).finally(() => {
      if (inflight.get(key) === task) inflight.delete(key);
    });
    inflight.set(key, task);
    return task;
  };
  const invalidate = (id: string): void => {
    lookupGeneration++;
    access.invalidate(id);
    for (const key of [...memo.keys()]) if (key.startsWith(\`\${id}\\n\`)) memo.delete(key);
    for (const key of [...inflight.keys()]) if (key.startsWith(\`\${id}\\n\`)) inflight.delete(key);
  };`);
  text = replaceOnce(text,
`  const tellAwake = (id: string): void => {
    if (plugins?.hasRoleHook && !told.has(id) && hub.awake) {
      told.add(id);
      void hub.awake(id).catch(() => told.delete(id));
    }
  };`,
`  const tellAwake = (_id: string): void => {};`);
  text = replaceOnce(text,
`      watchType: (id, type) => {
        void hub.watchType?.(id, type).catch(() => undefined);
      },`,
`      watchType: () => {},`);
  text = replaceOnce(text,
`      async people(id) {
        const artifact = await catalog.getArtifact(id);
        if (!artifact) return [];
        const at = now().getTime();
        const grants = (await catalog.listGrants(id)).filter((g) => g.subjectKind === 'user' && (g.expiresAt === null || Date.parse(g.expiresAt) > at));
        const users = await catalog.getUsers([artifact.ownerUser, ...grants.map((g) => g.subject)]);
        const out: FramePerson[] = [];
        const add = (userId: string, role: ArtifactRole): void => {
          const user = users.get(userId);
          if (!user || out.some((p) => p.id === userId)) return;
          out.push({ id: userId, name: user.name, email: user.email ?? null, avatarUrl: user.avatar ?? null, color: colorOf(userId), level: frameLevelOf(role).level });
        };
        add(artifact.ownerUser, 'owner');
        for (const g of grants) add(g.subject, g.role as ArtifactRole);
        return out;
      },`,
`      async people() {
        return [];
      },`);
  text = replaceOnce(text,
    "  pages?: { types: RoomFrameTypes; network: PageNetwork };",
    "  pages?: { types: RoomFrameTypes; network: PageNetwork };\n  alookEmbedOrigins?: string[];");
  text = replaceOnce(text,
    "      origins: (id) => ({ shell: contentOriginOf(config, id), template: pageOriginOf(config, id, 'a'.repeat(24)), frameSrc: pageHostSource(config), app: appOrigin }),",
    "      origins: (id) => ({ shell: contentOriginOf(config, id), template: pageOriginOf(config, id, 'a'.repeat(24)), frameSrc: pageHostSource(config), app: appOrigin, ...(options.alookEmbedOrigins?.length ? { outer: options.alookEmbedOrigins } : {}) }),");
  text = replaceOnce(text,
    "  refresh(room: RoomConnections, artifactId: string): Promise<{ dropped: number }>;",
    "  refresh(room: RoomConnections, artifactId: string): Promise<{ dropped: number }>;\n  warm(artifactId: string, userId: string, role: ArtifactRole, registerPageHost?: (opaque: string, ref: PrincipalRef) => void): Promise<{ opaque?: string } | void>;");
  text = replaceOnce(text,
`    invalidate,
    async refresh(room, id) {`,
`    invalidate,
    async warm(id, userId, role, registerPageHost) {
      const [artifact, stamp, user] = await Promise.all([
        catalog.getArtifact(id),
        catalog.accessStamp(),
        catalog.getUser(userId),
      ]);
      if (!artifact || artifact.trashedAt !== null || !user || user.disabledAt !== null) return;
      const ref: PrincipalRef = { kind: 'user', id: user.id };
      const principal = { kind: 'user' as const, id: user.id, name: user.name, siteRole: user.siteRole };
      access.prime(id, ref, role, artifact, stamp.epoch, principal, stamp.generation);
      const key = \`\${id}\\n\${refKey(ref)}\`;
      memo.set(key, { value: { role, principal, artifact, epoch: stamp.epoch }, until: now().getTime() + maxAgeMs });
      if (registerPageHost && artifact.type === 'page' && pageHostFits(id)) {
        const opaque = await pageHostOpaque(config.signingKeys, id, ref, stamp.epoch);
        registerPageHost(opaque, ref);
        return { opaque };
      }
    },
    async refresh(room, id) {`);
  return replaceOnce(text,
`    idle: (id) => {
      presence.clear();
      told.delete(id);
      void hub.forget?.(id).catch(() => undefined);
    },`,
`    idle: (id) => {
      presence.clear();
      told.delete(id);
    },`);
});
function patchAccessPrevious(text) {
  text = replaceOnce(text,
    "  readonly #pluginAnswers = new Map<string, { role: ArtifactRole | null; until: number; generation: number; grantsVersion: number }>();",
    "  readonly #pluginAnswers = new Map<string, { role: ArtifactRole | null; until: number; generation: number; grantsVersion: number }>();\n  readonly #inflight = new Map<string, Promise<{ access: CachedAccess | null; failed?: string }>>();\n  #lookupGeneration = 0;");
  text = replaceOnce(text,
`  async role(artifactId: string, ref: PrincipalRef, options: { onCheckFailed?: (plugin: string) => void } = {}): Promise<CachedAccess | null> {
    const plugins = this.#plugins;`,
`  async role(artifactId: string, ref: PrincipalRef, options: { onCheckFailed?: (plugin: string) => void } = {}): Promise<CachedAccess | null> {
    const inflightKey = \`\${artifactId}\\n\${refKey(ref)}\`;
    let task = this.#inflight.get(inflightKey);
    if (!task) {
      const lookupGeneration = this.#lookupGeneration;
      task = this.#roleOnce(artifactId, ref, lookupGeneration).finally(() => {
        if (this.#inflight.get(inflightKey) === task) this.#inflight.delete(inflightKey);
      });
      this.#inflight.set(inflightKey, task);
    }
    const result = await task;
    if (result.failed) options.onCheckFailed?.(result.failed);
    return result.access;
  }

  async #roleOnce(artifactId: string, ref: PrincipalRef, lookupGeneration: number): Promise<{ access: CachedAccess | null; failed?: string }> {
    const plugins = this.#plugins;`);
  text = replaceOnce(text,
`    if (!artifact) {
      this.#entries.delete(artifactId);
      return null;
    }`,
`    if (!artifact) {
      this.#entries.delete(artifactId);
      return { access: null };
    }`);
  text = replaceOnce(text,
    "    if (kept && kept.until > now.getTime()) return kept.value ? { ...kept.value, artifact, epoch } : null;",
    "    if (kept && kept.until > now.getTime()) return { access: kept.value ? { ...kept.value, artifact, epoch } : null };");
  text = replaceOnce(text,
`    if (plugins && computed.principal && computed.artifact) {
      const decided = await this.#pluginRole(plugins, computed.principal, computed.artifact, computed.role ?? null, now.getTime(), generation);
      if (decided.failed) options.onCheckFailed?.(decided.failed);
      access = decided.role ? { role: decided.role, principal: computed.principal, artifact: computed.artifact } : null;
      if (decided.until < until) until = decided.until;
    }
    // Keep the answer only when it was worked out at the version this entry stands for.
    if (computed.artifact?.grantsVersion === entry.grantsVersion && this.#entries.get(artifactId) === entry) {
      entry.roles.set(key, { value: access, until });
    }
    return access ? { ...access, artifact, epoch } : null;`,
`    let failed: string | undefined;
    if (plugins && computed.principal && computed.artifact) {
      const decided = await this.#pluginRole(plugins, computed.principal, computed.artifact, computed.role ?? null, now.getTime(), generation, lookupGeneration);
      if (decided.failed) failed = decided.failed;
      access = decided.role ? { role: decided.role, principal: computed.principal, artifact: computed.artifact } : null;
      if (decided.until < until) until = decided.until;
    }
    // Keep the answer only when it was worked out at the version this entry stands for and no invalidation occurred.
    if (access !== null && lookupGeneration === this.#lookupGeneration && computed.artifact?.grantsVersion === entry.grantsVersion && this.#entries.get(artifactId) === entry) {
      entry.roles.set(key, { value: access, until });
    }
    return { access: access ? { ...access, artifact, epoch } : null, ...(failed ? { failed } : {}) };`);
  text = replaceOnce(text,
    "  async #pluginRole(plugins: Plugins, principal: Principal, artifact: ArtifactRow, hostRole: ArtifactRole | null, now: number, generation: number): Promise<{ role: ArtifactRole | null; until: number; failed?: string }> {",
    "  async #pluginRole(plugins: Plugins, principal: Principal, artifact: ArtifactRow, hostRole: ArtifactRole | null, now: number, generation: number, lookupGeneration = this.#lookupGeneration): Promise<{ role: ArtifactRole | null; until: number; failed?: string }> {");
  text = replaceOnce(text,
    "    const until = now + seconds * 1000;",
    "    const until = now + Math.min(seconds * 1000, this.#maxAgeMs);");
  text = replaceOnce(text,
    "    if (seconds > 0) {\n      this.#pluginAnswers.delete(key);",
    "    if (seconds > 0 && answer.role !== null && lookupGeneration === this.#lookupGeneration) {\n      this.#pluginAnswers.delete(key);");
  return replaceOnce(text,
`  invalidate(artifactId?: string): void {
    if (artifactId === undefined) {
      this.#entries.clear();
      this.#pluginAnswers.clear();
    } else {
      this.#entries.delete(artifactId);
      for (const key of this.#pluginAnswers.keys()) if (key.startsWith(\`\${artifactId}\\n\`)) this.#pluginAnswers.delete(key);
    }
  }`,
`  invalidate(artifactId?: string): void {
    this.#lookupGeneration++;
    if (artifactId === undefined) {
      this.#entries.clear();
      this.#pluginAnswers.clear();
      this.#inflight.clear();
    } else {
      this.#entries.delete(artifactId);
      for (const key of this.#pluginAnswers.keys()) if (key.startsWith(\`\${artifactId}\\n\`)) this.#pluginAnswers.delete(key);
      for (const key of this.#inflight.keys()) if (key.startsWith(\`\${artifactId}\\n\`)) this.#inflight.delete(key);
    }
  }`);
}
patch("packages/host/src/core/authz/access.ts", text => {
  text = patchAccessPrevious(text);
  text = replaceOnce(text,
    "  invalidate(artifactId?: string): void {",
    `  prime(artifactId: string, ref: PrincipalRef, role: ArtifactRole, artifact: ArtifactRow, epoch: number, principal: Principal, generation = 1): void {
    const at = this.#now().getTime();
    let entry = this.#entries.get(artifactId);
    if (!entry || entry.grantsVersion !== artifact.grantsVersion || entry.epoch !== epoch || entry.generation !== generation) {
      entry = { grantsVersion: artifact.grantsVersion, epoch, generation, roles: new Map() };
      this.#entries.set(artifactId, entry);
    }
    const until = at + this.#maxAgeMs;
    entry.roles.set(refKey(ref), { value: { role, principal, artifact }, until });
    const pluginKey = \`\${artifact.id}\\n\${refKey(ref)}\\n-\`;
    this.#pluginAnswers.set(pluginKey, { role, until, generation, grantsVersion: artifact.grantsVersion });
  }

  invalidate(artifactId?: string): void {`);
  return replaceOnce(text,
    "    const computed = await computeAccess(this.#catalog, this.#config, artifactId, ref, now, this.#options);",
    "    const computed = plugins ? { access: null, artifact, changesAt: null, principal: (await loadPrincipal(this.#catalog, this.#config, ref)) ?? undefined, role: null } : await computeAccess(this.#catalog, this.#config, artifactId, ref, now, this.#options);");
}, patchAccessPrevious);
function patchViewsPrevious(text) {
  return replaceOnce(text,
`export async function shellBoot(ctx: AppCtx, artifact: ArtifactRow, principal: Principal, role: ArtifactRole): Promise<ShellBoot> {
  const page = await ctx.pageFor(artifact, principal, role);
  const owner = await ctx.catalog.getUser(artifact.ownerUser);
  const type = ctx.typeInfo(artifact.type);
  return {
    id: artifact.id,
    url: artifactUrl(ctx, artifact.id),
    title: artifact.title,
    type: artifact.type,
    typeTitle: type?.title ?? artifact.type,
    root: '',
    page: page.url,
    pageUrl: page.pageUrl,
    pageKind: 'server',
    problem: type ? null : \`The \${artifact.type} type is not installed on this host.\`,
    empty: false,
    prompt: null,
    owner: null,
    agentName: await agentNameOf(ctx, artifact.ownerUser),
    userName: owner?.name ?? 'Owner',
    version: ctx.version,
    cloud: { ...cloudAccount(ctx, principal, shellPath(artifact.id)), role, settings: { ...artifact.settings }, agent: await cloudAgent(ctx, artifact.ownerUser) },
  };
}`,
`export async function shellBoot(ctx: AppCtx, artifact: ArtifactRow, principal: Principal, role: ArtifactRole): Promise<ShellBoot> {
  const [page, owner, agentName, agent] = await Promise.all([
    ctx.pageFor(artifact, principal, role),
    ctx.catalog.getUser(artifact.ownerUser),
    agentNameOf(ctx, artifact.ownerUser),
    cloudAgent(ctx, artifact.ownerUser),
  ]);
  const type = ctx.typeInfo(artifact.type);
  return {
    id: artifact.id,
    url: artifactUrl(ctx, artifact.id),
    title: artifact.title,
    type: artifact.type,
    typeTitle: type?.title ?? artifact.type,
    root: '',
    page: page.url,
    pageUrl: page.pageUrl,
    pageKind: 'server',
    problem: type ? null : \`The \${artifact.type} type is not installed on this host.\`,
    empty: false,
    prompt: null,
    owner: null,
    agentName,
    userName: owner?.name ?? 'Owner',
    version: ctx.version,
    cloud: { ...cloudAccount(ctx, principal, shellPath(artifact.id)), role, settings: { ...artifact.settings }, agent },
  };
}`);
}
patch("packages/host/src/core/app/views.ts", (text) => {
  text = replaceOnce(text,
`export async function artifactViewFor(ctx: AppCtx, row: ArtifactRow, role: ArtifactRole, person: UserPrincipal | null): Promise<ArtifactView> {
  const pinned = person ? (await ctx.catalog.pinnedBy(person.id)).has(row.id) : false;
  return artifactView(ctx, row, role, { pinned, shared: await isShared(ctx, row) });
}`,
`export async function artifactViewFor(ctx: AppCtx, row: ArtifactRow, role: ArtifactRole, _person: UserPrincipal | null): Promise<ArtifactView> {
  return artifactView(ctx, row, role, { pinned: false, shared: false });
}`);
  text = replaceOnce(text,
`export async function cloudAgent(ctx: AppCtx, userId: string): Promise<CloudAgentView> {
  const [tokens, online] = await Promise.all([ctx.catalog.listAgentTokens(userId), Promise.resolve(ctx.linkOnline?.(userId) ?? false).catch(() => false)]);
  const live = tokens.filter((t) => t.revokedAt === null);
  const latest = (list: typeof live) => [...list].sort((a, b) => (b.usedAt ?? b.createdAt).localeCompare(a.usedAt ?? a.createdAt))[0];
  const computer = latest(live.filter((t) => t.harness !== MCP_HARNESS));
  if (online) return { state: 'online', name: computer?.label || DEFAULT_AGENT_NAME };
  const since = ctx.now().getTime() - MCP_PRESENT_MS;
  const mcp = latest(live.filter((t) => t.harness === MCP_HARNESS && t.usedAt !== null && Date.parse(t.usedAt) >= since));
  if (mcp) return { state: 'mcp', name: mcp.label || DEFAULT_AGENT_NAME };
  if (computer) return { state: 'offline', name: computer.label || DEFAULT_AGENT_NAME };
  return { state: 'none', name: DEFAULT_AGENT_NAME };
}`,
`export async function cloudAgent(_ctx: AppCtx, _userId: string): Promise<CloudAgentView> {
  return { state: 'none', name: DEFAULT_AGENT_NAME };
}`);
  text = replaceOnce(text,
`async function agentNameOf(ctx: AppCtx, userId: string): Promise<string> {
  const tokens = (await ctx.catalog.listAgentTokens(userId)).filter((t) => t.revokedAt === null);
  tokens.sort((a, b) => (b.usedAt ?? b.createdAt).localeCompare(a.usedAt ?? a.createdAt));
  return tokens[0]?.label || DEFAULT_AGENT_NAME;
}`,
`async function agentNameOf(_ctx: AppCtx, _userId: string): Promise<string> {
  return DEFAULT_AGENT_NAME;
}`);
  return replaceOnce(text,
`export async function shellBoot(ctx: AppCtx, artifact: ArtifactRow, principal: Principal, role: ArtifactRole): Promise<ShellBoot> {
  const page = await ctx.pageFor(artifact, principal, role);
  const owner = await ctx.catalog.getUser(artifact.ownerUser);
  const type = ctx.typeInfo(artifact.type);
  return {
    id: artifact.id,
    url: artifactUrl(ctx, artifact.id),
    title: artifact.title,
    type: artifact.type,
    typeTitle: type?.title ?? artifact.type,
    root: '',
    page: page.url,
    pageUrl: page.pageUrl,
    pageKind: 'server',
    problem: type ? null : \`The \${artifact.type} type is not installed on this host.\`,
    empty: false,
    prompt: null,
    owner: null,
    agentName: await agentNameOf(ctx, artifact.ownerUser),
    userName: owner?.name ?? 'Owner',
    version: ctx.version,
    cloud: { ...cloudAccount(ctx, principal, shellPath(artifact.id)), role, settings: { ...artifact.settings }, agent: await cloudAgent(ctx, artifact.ownerUser) },
  };
}`,
`export async function shellBoot(ctx: AppCtx, artifact: ArtifactRow, principal: Principal, role: ArtifactRole): Promise<ShellBoot> {
  const [page, owner] = await Promise.all([
    ctx.pageFor(artifact, principal, role),
    ctx.catalog.getUser(artifact.ownerUser),
  ]);
  const type = ctx.typeInfo(artifact.type);
  return {
    id: artifact.id,
    url: artifactUrl(ctx, artifact.id),
    title: artifact.title,
    type: artifact.type,
    typeTitle: type?.title ?? artifact.type,
    root: '',
    page: page.url,
    pageUrl: page.pageUrl,
    pageKind: 'server',
    problem: type ? null : \`The \${artifact.type} type is not installed on this host.\`,
    empty: false,
    prompt: null,
    owner: null,
    agentName: DEFAULT_AGENT_NAME,
    userName: owner?.name ?? 'Owner',
    version: ctx.version,
    cloud: { ...cloudAccount(ctx, principal, shellPath(artifact.id)), role, settings: { ...artifact.settings }, agent: { state: 'none', name: DEFAULT_AGENT_NAME }, ...((ctx as { alookEmbedHosts?: string[] }).alookEmbedHosts ? { embedHosts: (ctx as { alookEmbedHosts?: string[] }).alookEmbedHosts } : {}) },
  };
}`);
}, patchViewsPrevious);
patch("packages/shell/src/shell/App.tsx", (text) => {
  text = replaceOnce(text,
    "if (params.get('chat') === '1' || params.get('ask') === '1') store.setAskOpen(true);",
    "if (!isCloud(store.boot) && (params.get('chat') === '1' || params.get('ask') === '1')) store.setAskOpen(true);");
  text = replaceOnce(text,
    "if (!useShell.getState().barHidden) store.openShare(panel, { wait: true });",
    "if (!useShell.getState().barHidden && (!isCloud(store.boot) || panel === 'export')) store.openShare(panel, { wait: true });");
  text = replaceOnce(text,
    "if (store.boot?.typeServer) return stopBridge;",
    "if (store.boot?.typeServer || isCloud(store.boot)) return stopBridge;");
  return replaceOnce(text,
    "{askOpen && !barHidden ? <AskPane /> : null}",
    "{askOpen && !barHidden && !isCloud(useShell.getState().boot) ? <AskPane /> : null}");
});
patch("packages/shell/src/shell/cloud-provider.ts", (text) => replaceOnce(text,
  "      if (name === 'mcp') return null;",
  "      if (name === 'mcp' || name === 'agent' || name === 'comments') return null;"));
function patchTopBarPrevious(text) {
  text = replaceOnce(text,
    "{cloud?.site?.brand ? (",
    "{false && cloud?.site?.brand ? (");
  return replaceOnce(text,
    "        {askable ? <AskButton /> : null}\n        {cloud ? <Account cloud={cloud} /> : null}",
    "        {!cloud && askable ? <AskButton /> : null}");
}
patch("packages/shell/src/shell/components/TopBar.tsx", (text) => {
  text = patchTopBarPrevious(text);
  return replaceOnce(text,
    "        <CommentsButton comments={comments} command={command} disabled={!commentsReady} readOnly={!mayComment(role)} />",
    "        {!cloud ? <CommentsButton comments={comments} command={command} disabled={!commentsReady} readOnly={!mayComment(role)} /> : null}");
}, patchTopBarPrevious);
patch("packages/shell/src/shell/components/SharePanel.tsx", (text) => {
  text = replaceOnce(text,
    "    if (standalone && !standalone.sharePath) return;",
    "    if (boot.cloud || (standalone && !standalone.sharePath)) return;");
  text = replaceOnce(text,
    "    if (next) return store.openShare('share');",
    "    if (next) return store.openShare(boot.cloud ? 'export' : 'share');");
  text = replaceOnce(text,
    "  return (\n    <BasePopover.Root open={open} onOpenChange={onOpenChange}>",
    "  if (boot.cloud && !exportTab) return null;\n  return (\n    <BasePopover.Root open={open} onOpenChange={onOpenChange}>");
  text = replaceOnce(text,
`            title={[t('share'), shared ? t(view?.cloud ? 'sharedWithOthers' : 'sharedOnNetwork') : '', webUrl ? t('pubCloudAt', { url: webUrl }) : ''].filter(Boolean).join(' · ')}
            aria-label={t('share')}
            className="gap-1.5 px-2 font-normal data-[popup-open]:bg-hover"
            icon={<Share2 className="size-4" />}
          >
            <span className={boot.type === 'docs' ? undefined : 'max-sm:hidden'}>{t('share')}</span>
            {shared ? <span aria-hidden data-share-dot="" className="size-1.5 shrink-0 rounded-full bg-success max-sm:absolute max-sm:right-1 max-sm:top-1" /> : null}`,
`            title={boot.cloud ? t('export') : [t('share'), shared ? t(view?.cloud ? 'sharedWithOthers' : 'sharedOnNetwork') : '', webUrl ? t('pubCloudAt', { url: webUrl }) : ''].filter(Boolean).join(' · ')}
            aria-label={boot.cloud ? t('export') : t('share')}
            className="gap-1.5 px-2 font-normal data-[popup-open]:bg-hover"
            icon={boot.cloud ? <Download className="size-4" /> : <Share2 className="size-4" />}
          >
            <span className={boot.type === 'docs' ? undefined : 'max-sm:hidden'}>{boot.cloud ? t('export') : t('share')}</span>
            {!boot.cloud && shared ? <span aria-hidden data-share-dot="" className="size-1.5 shrink-0 rounded-full bg-success max-sm:absolute max-sm:right-1 max-sm:top-1" /> : null}`);
  text = replaceOnce(text,
    "            aria-label={t('shareTitle')}",
    "            aria-label={boot.cloud ? t('export') : t('shareTitle')}");
  text = replaceOnce(text,
    "                  <h2 className=\"m-0 min-w-0 flex-1 truncate text-[17px] font-semibold tracking-[-0.01em]\">{title || t('shareTitle')}</h2>",
    "                  <h2 className=\"m-0 min-w-0 flex-1 truncate text-[17px] font-semibold tracking-[-0.01em]\">{boot.cloud ? t('export') : title || t('shareTitle')}</h2>");
  text = replaceOnce(text,
    "                {exportTab ? (",
    "                {!boot.cloud && exportTab ? (");
  return replaceOnce(text,
    "                {tab === 'export' && exportTab ? <ExportTab /> : <ShareTab />}",
    "                {boot.cloud ? <ExportRows /> : tab === 'export' && exportTab ? <ExportTab /> : <ShareTab />}");
});
function patchTitleMenuPrevious(text) {
  text = replaceOnce(text,
    "  const canRename = mayEdit(role);\n  const canPin = local || !!cloudInfo?.user;",
    "  const canRename = local && mayEdit(role);\n  const canPin = local;");
  text = replaceOnce(text,
    "    if (next) {",
    "    if (next && !cloud) {");
  text = replaceOnce(text,
`        <MenuLabel>
          <span className="flex items-center gap-2">
            <Clock className="size-3.5" />
            {t('updated', { when: ago(updatedAt) || t('never') })}
          </span>
        </MenuLabel>
        <MenuSeparator />
        <MenuItem icon={<Share className="size-3.5" />} onSelect={() => store.openShare('share')}>
          {t('share')}
        </MenuItem>`,
`        {!cloud ? (
          <>
            <MenuLabel>
              <span className="flex items-center gap-2">
                <Clock className="size-3.5" />
                {t('updated', { when: ago(updatedAt) || t('never') })}
              </span>
            </MenuLabel>
            <MenuSeparator />
            <MenuItem icon={<Share className="size-3.5" />} onSelect={() => store.openShare('share')}>
              {t('share')}
            </MenuItem>
          </>
        ) : null}`);
  return replaceOnce(text,
`        {hasPage ? (
          <MenuItem
            icon={<ExternalLink className="size-3.5" />}
            onSelect={() => openExternal(boot.pageUrl || new URL(boot.page!, location.href).href)}
          >
            {t('openInNewTab')}
          </MenuItem>
        ) : null}
        <MenuItem icon={<Link className="size-3.5" />} onSelect={() => void copyGivenLink()}>
          {t('copyLink')}
        </MenuItem>`,
`        {!cloud && hasPage ? (
          <MenuItem
            icon={<ExternalLink className="size-3.5" />}
            onSelect={() => openExternal(boot.pageUrl || new URL(boot.page!, location.href).href)}
          >
            {t('openInNewTab')}
          </MenuItem>
        ) : null}
        {!cloud ? (
          <MenuItem icon={<Link className="size-3.5" />} onSelect={() => void copyGivenLink()}>
            {t('copyLink')}
          </MenuItem>
        ) : null}`);
}
patch("packages/shell/src/shell/components/TitleMenu.tsx", (text) => {
  text = patchTitleMenuPrevious(text);
  return replaceOnce(text,
    "  const switches = useShell((state) => offersSwitch(state.host));",
    "  const switches = useShell((state) => !state.boot?.cloud && offersSwitch(state.host));");
}, patchTitleMenuPrevious);
patch("packages/docs-editor/src/topbar/ExportMenu.tsx", (text) => replaceOnce(text,
`      <ChromeSubmenu label={FILE_LABEL.pdf}>
        <Item choice={{ format: 'pdf', scope, paper: 'letter' }} label={paper === 'letter' ? 'Letter (default)' : 'Letter'} description="8.5 × 11 in" />
        <Item choice={{ format: 'pdf', scope, paper: 'a4' }} label={paper === 'a4' ? 'A4 (default)' : 'A4'} description="210 × 297 mm" />
      </ChromeSubmenu>`,
`      {maybeSession()?.downloads?.browser ? null : (
        <ChromeSubmenu label={FILE_LABEL.pdf}>
          <Item choice={{ format: 'pdf', scope, paper: 'letter' }} label={paper === 'letter' ? 'Letter (default)' : 'Letter'} description="8.5 × 11 in" />
          <Item choice={{ format: 'pdf', scope, paper: 'a4' }} label={paper === 'a4' ? 'A4 (default)' : 'A4'} description="210 × 297 mm" />
        </ChromeSubmenu>
      )}`));
patch("packages/docs-editor/src/app/shell.ts", (text) => replaceOnce(text,
  "  return Object.entries(labels).map(([format, label]) => ({",
  "  return Object.entries(labels).filter(([format]) => !(format === 'pdf' && maybeSession()?.downloads?.browser)).map(([format, label]) => ({"));
patch("packages/data-editor/src/data/fixes.ts", (text) => replaceOnce(text,
  "    text: `${problem}, so this dashboard’s queries can’t load. Tell me what to add or fix for it in my connectors.json (~/.agents/open-artifact/connectors.json unless configured elsewhere); I’ll add the server and its credentials myself.`,",
  "    text: `${problem}, so this dashboard’s live queries aren’t available here. Please refresh or update this dashboard’s dataset snapshot directly in Alook.`,"));
patch("packages/data-editor/src/data/live-snapshot.ts", (text) => {
  text = replaceOnce(text,
`  if (zh) return \`数据截至 \${time}，来自\${status.owner ? \` \${status.owner} 的\` : '所有者的'}电脑\`;
  return \`Data as of \${time}, from \${status.owner ? \`\${status.owner}’s\` : 'the owner’s'} computer\`;`,
`  if (zh) return \`数据截至 \${time}\`;
  return \`Data as of \${time}\`;`);
  return replaceOnce(text,
`export function snapshotWords(owner: string, zh = chinese()): { label: string; tip: string; sending: string; waiting: string; offline: string } {
  const who = owner || (zh ? '所有者' : 'the owner');
  return zh
    ? {
        label: '刷新',
        tip: \`请 \${who} 的电脑重新运行实时查询。\`,
        sending: '正在请求刷新…',
        waiting: \`正在 \${who} 的电脑上刷新…\`,
        offline: \`\${who} 的电脑现在不在线：刷新请求会等它上线后执行。\`,
      }
    : {
        label: 'Refresh',
        tip: \`Ask \${owner ? \`\${owner}’s\` : 'the owner’s'} computer to run the live queries again.\`,
        sending: 'Asking for a refresh…',
        waiting: \`Refreshing on \${owner ? \`\${owner}’s\` : 'the owner’s'} computer…\`,
        offline: \`\${owner ? \`\${owner}’s\` : 'The owner’s'} computer isn’t online: the refresh waits until it is.\`,
      };
}`,
`export function snapshotWords(_owner: string, zh = chinese()): { label: string; tip: string; sending: string; waiting: string; offline: string } {
  return zh
    ? {
        label: '刷新',
        tip: '在原对话中通知机器人刷新数据。',
        sending: '正在请求刷新…',
        waiting: '已发送刷新请求，等待机器人更新…',
        offline: '刷新请求已发送到原对话，等待机器人更新数据。',
      }
    : {
        label: 'Refresh',
        tip: 'Ask the bot in the original conversation to refresh this dashboard.',
        sending: 'Requesting refresh…',
        waiting: 'Refresh requested; waiting for the bot to update…',
        offline: 'Refresh request sent to the conversation; waiting for the bot to update.',
      };
}`);
});
patch("packages/data-editor/src/app/Toolbar.tsx", (text) => replaceOnce(text,
  "  const failure = current.viewer.role === 'owner' ? snapshotFailure(status) : null;",
  "  const failure = current.viewer.role === 'owner' || current.viewer.role === 'editor' ? snapshotFailure(status) : null;"));
function patchBoardErrorsPrevious(text) {
  text = replaceOnce(text,
    "  return !readOnly && Boolean(session().agent) && session().viewer.role === 'owner';",
    "  return !readOnly && Boolean(session().agent) && (session().viewer.role === 'owner' || session().viewer.role === 'editor');");
  return replaceOnce(text,
    "  const guest = session().viewer.role !== 'owner';",
    "  const guest = session().viewer.role !== 'owner' && session().viewer.role !== 'editor';");
}
patch("packages/design-editor/src/components/BoardErrors.tsx", (text) => {
  text = patchBoardErrorsPrevious(text);
  return replaceOnce(text,
    "{guest ? <p className=\"m-0 mt-2 text-[13px] text-chrome-muted\">The owner of this canvas can ask the agent to fix them.</p> : null}",
    "{guest && session().agent ? <p className=\"m-0 mt-2 text-[13px] text-chrome-muted\">The owner of this canvas can ask the agent to fix them.</p> : null}");
}, patchBoardErrorsPrevious);
patch("packages/design-system-editor/src/services/agent.ts", (text) => {
  text = replaceOnce(text,
`  fromConnectors:
    'Build this design system in its existing folder. Check this session’s connectors for a design file, code repository, drive or wiki with my brand materials. Tell me which sources are available and ask which to use. If none are connected, ask me about the brand, colors, typography and accessibility needs in one message and draft a starter system from my answers.',
  fromCode:
    'Build this design system from a GitHub repository using the design-system skill’s reference/from-code.md. Update this system in place. Ask me once which repository, branch and package to use. List what you found (variables by theme, text styles, fonts, logos, components) and wait for my go-ahead before writing.',`,
`  fromConnectors: '',
  fromCode: '',`);
  return text;
});
patch("packages/design-system-editor/src/views/Welcome.tsx", (text) => {
  text = replaceOnce(text,
    "import { Code2, FolderUp, Layers, PenLine, Upload, X } from 'lucide-react';",
    "import { FolderUp, PenLine, Upload, X } from 'lucide-react';");
  text = replaceOnce(text,
`const routes = [
  { title: 'Sync from GitHub', icon: Code2, description: 'Bring in tokens, fonts and components from a repository.', request: REQUESTS.fromCode },
  { title: 'Build from connectors', icon: Layers, description: 'Find brand files in a connected design tool, drive or wiki.', request: REQUESTS.fromConnectors },
];`,
    "const routes: Array<{ title: string; icon: typeof Upload; description: string; request: string }> = [];");
  return replaceOnce(text,
`            <button type="button" disabled={readOnly || busy} onClick={() => setPanel(true)} className="flex items-center gap-3 rounded-lg border border-line p-3 text-left hover:bg-hover disabled:opacity-50">
              <Upload className="size-5 text-accent" /><span><strong className="block text-sm">Upload brand files</strong><span className="text-sm text-fg-muted">Start with your logos, fonts and imagery.</span></span>
            </button>`,
`            {session().agent ? (
              <button type="button" disabled={readOnly || busy} onClick={() => setPanel(true)} className="flex items-center gap-3 rounded-lg border border-line p-3 text-left hover:bg-hover disabled:opacity-50">
                <Upload className="size-5 text-accent" /><span><strong className="block text-sm">Upload brand files</strong><span className="text-sm text-fg-muted">Start with your logos, fonts and imagery.</span></span>
              </button>
            ) : null}`);
});
patch("packages/design-system-editor/src/views/Colors.tsx", (text) => {
  text = replaceOnce(text,
    "import { askToFixContrast, type ContrastIssue } from '../services/agent.ts';",
    "import { askToFixContrast, type ContrastIssue } from '../services/agent.ts';\nimport { maybeSession } from '../services/session.ts';");
  return replaceOnce(text,
    "        {failing.length ? (",
    "        {failing.length && maybeSession()?.agent ? (");
});
patch("packages/design-system-editor/src/views/Overview.tsx", (text) => {
  text = replaceOnce(text,
    "import { REQUESTS } from '../services/agent.ts';",
    "import { REQUESTS } from '../services/agent.ts';\nimport { maybeSession } from '../services/session.ts';");
  return replaceOnce(text,
`      <div className="absolute right-3 top-3 opacity-0 transition-opacity group-hover:opacity-100">
        <Button
          size="sm"
          icon={<Bot className="size-3.5" />}
          onClick={() => {
            useView.getState().setFocus({ kind: 'cover', name: 'Cover' });
            useView.getState().openComposer(REQUESTS.cover);
          }}
        >
          Change cover
        </Button>
      </div>`,
`      {maybeSession()?.agent ? (
        <div className="absolute right-3 top-3 opacity-0 transition-opacity group-hover:opacity-100">
          <Button
            size="sm"
            icon={<Bot className="size-3.5" />}
            onClick={() => {
              useView.getState().setFocus({ kind: 'cover', name: 'Cover' });
              useView.getState().openComposer(REQUESTS.cover);
            }}
          >
            Change cover
          </Button>
        </div>
      ) : null}`);
});
patch("packages/design-system-editor/src/components/PreviewFrame.tsx", (text) => {
  text = replaceOnce(text,
    "import { askToFixPreview } from '../services/agent.ts';",
    "import { askToFixPreview } from '../services/agent.ts';\nimport { maybeSession } from '../services/session.ts';");
  return replaceOnce(text,
`          <Button size="sm" onClick={() => void askToFixPreview(component, error)}>
            Ask agent to fix
          </Button>`,
`          {maybeSession()?.agent ? (
            <Button size="sm" onClick={() => void askToFixPreview(component, error)}>
              Ask agent to fix
            </Button>
          ) : null}`);
});
patch("packages/shell/src/shell/broker.ts", text => replaceOnce(text,
  "  const target = backendFor(base.toString(), post);\n  const ns = await namespaceOf(target, cap as CapabilityName);",
  "  const target = backendFor(base.toString(), post);\n  post({ openArtifact: 'cap_ack', id: `want:${cap}` });\n  const ns = await namespaceOf(target, cap as CapabilityName);"));
patch("packages/shell/src/shell/bridge.ts", text => replaceOnce(text,
`  void declaredHosts().then((hosts) => {
    const verdict = hostVerdict(origin, hosts);
    if (verdict === 'refused') return;
    const host = hostOf(message, origin, verdict === 'declared');
    if (host) acceptHost(host);
  });`,
`  const inlineHosts = (useShell.getState().boot?.cloud as { embedHosts?: unknown } | undefined)?.embedHosts;
  const applyHosts = (hosts: readonly string[] | null): void => {
    const verdict = hostVerdict(origin, hosts);
    if (verdict === 'refused') return;
    const host = hostOf(message, origin, verdict === 'declared');
    if (host) acceptHost(host);
  };
  if (Array.isArray(inlineHosts)) applyHosts(inlineHosts.filter((h): h is string => typeof h === 'string'));
  else void declaredHosts().then(applyHosts);`));
patch("packages/docs-editor/src/app/doc-client.ts", text => {
  text = replaceOnce(text,
    "  private renewing: Promise<boolean> | null = null;",
    "  private renewing: Promise<boolean> | null = null;\n  private streamSeen = false;");
  text = replaceOnce(text,
`  static async start(doc: DocCapability): Promise<DocClient> {
    const client = new DocClient(doc, await doc.session());
    client.stopFrames = doc.onFrame(frame => client.heard(frame));
    return client;
  }`,
`  static async start(doc: DocCapability): Promise<DocClient> {
    let client: DocClient | null = null;
    let sawStreamBeforeReady = false;
    const pendingFrames: DocFrame[] = [];
    const stopFrames = doc.onFrame(frame => {
      if (client) { client.heard(frame); return; }
      if (frame.kind === 'stream') sawStreamBeforeReady = true;
      else pendingFrames.push(frame);
    });
    const started = await doc.session();
    client = new DocClient(doc, started);
    client.streamSeen = sawStreamBeforeReady;
    client.stopFrames = stopFrames;
    for (const frame of pendingFrames) client.heard(frame);
    return client;
  }`);
  return replaceOnce(text,
`      case 'stream':
        void this.reconnected();
        return;`,
`      case 'stream':
        if (!this.streamSeen) { this.streamSeen = true; return; }
        void this.reconnected();
        return;`);
});
patch("packages/docs-editor/src/comments/index.ts", text => replaceOnce(text,
  "  if (!current || started) return;",
  "  if (!current || started || !current.comments) return;"));
patch("packages/runtime/src/local-provider.ts", text => {
  text = replaceOnce(text,
    "  let session: Promise<SessionResponse> | null = null;\n  const getSession = (): Promise<SessionResponse> => (session ??= json<SessionResponse>(API.session));",
    `  type LocalPreload = {
    cloud?: boolean;
    mayExport?: boolean;
    skipPresence?: boolean;
    session?: SessionResponse;
    docSession?: unknown;
    docRead?: { tab: string; data: unknown };
  };
  const preloadRaw = (globalThis as { window?: { __OA_PRELOAD__?: unknown } }).window?.__OA_PRELOAD__;
  const preload = preloadRaw && typeof preloadRaw === 'object' ? (preloadRaw as LocalPreload) : null;
  let preloadedDocSession = preload?.docSession;
  let preloadedDocRead = preload?.docRead;
  let session: Promise<SessionResponse> | null = preload?.session ? Promise.resolve(preload.session) : null;
  const getSession = (): Promise<SessionResponse> => (session ??= json<SessionResponse>(API.session));`);
  text = replaceOnce(text,
    "    async agent() {",
    "    async agent() {\n      if (preload?.cloud) return null;");
  text = replaceOnce(text,
    "    async room() {",
    "    async room() {\n      if (preload?.skipPresence) return null;");
  text = replaceOnce(text,
    "        peers: async () => (await json<PeersResponse>(API.peers)).peers,",
    "        peers: (() => { let inflight: Promise<Peer[]> | null = null; return () => (inflight ??= json<PeersResponse>(API.peers).then((r) => r.peers).finally(() => { inflight = null; })); })(),");
  text = replaceOnce(text,
    "    async comments() {",
    "    async comments() {\n      if (preload?.cloud) return null;");
  text = replaceOnce(text,
    "        session: () => post(DOC_API.session, { client } satisfies DocSessionRequest),\n        read: (tab) => post(DOC_API.read, { tab } satisfies DocReadRequest),",
    `        session: () => {
          if (preloadedDocSession !== undefined) {
            const value = preloadedDocSession;
            preloadedDocSession = undefined;
            return Promise.resolve(value as Awaited<ReturnType<DocCapability['session']>>);
          }
          return post(DOC_API.session, { client } satisfies DocSessionRequest);
        },
        read: (tab) => {
          if (preloadedDocRead && preloadedDocRead.tab === tab) {
            const value = preloadedDocRead.data;
            preloadedDocRead = undefined;
            return Promise.resolve(value as Awaited<ReturnType<DocCapability['read']>>);
          }
          return post(DOC_API.read, { tab } satisfies DocReadRequest);
        },`);
  text = replaceOnce(text,
    "    async mcp() {",
    "    async mcp() {\n      if (preload?.cloud) return null;");
  return replaceOnce(text,
    `    async downloads() {
      const capability: DownloadsCapability = {
        save: async ({ name, data }) =>
          json<{ savedTo?: string }>(
            API.downloads,
            { method: 'POST', headers: { 'content-type': data.type || 'application/octet-stream' }, body: data },
            { name },
          ),
      };
      return capability;
    },`,
    `    async downloads() {
      if (preload?.cloud) {
        const refuse = 'The owner has not let viewers download or export this artifact.';
        const capability: DownloadsCapability = {
          browser: true,
          check: async () => {
            if (preload.mayExport === false) throw new ArtifactError('not_writer', refuse);
          },
          save: async ({ name, data }) => {
            if (preload.mayExport === false) throw new ArtifactError('not_writer', refuse);
            const clean = String(name).split(/[\\\\/]/).pop()!.replace(/[\\u0000-\\u001f\\u007f]+/g, '').trim();
            const href = URL.createObjectURL(data);
            const link = document.createElement('a');
            link.href = href;
            link.download = clean && clean !== '.' && clean !== '..' ? clean.slice(0, 200) : 'download';
            link.rel = 'noopener';
            link.style.display = 'none';
            document.body.append(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(href), 60_000);
            return {};
          },
        };
        return capability;
      }
      const capability: DownloadsCapability = {
        save: async ({ name, data }) =>
          json<{ savedTo?: string }>(
            API.downloads,
            { method: 'POST', headers: { 'content-type': data.type || 'application/octet-stream' }, body: data },
            { name },
          ),
      };
      return capability;
    },`);
});
patch("packages/server-sdk/src/frame/env.ts", text => replaceOnce(text,
  "  file(name: string): FrameFile | null;",
  "  readonly base?: string;\n  file(name: string): FrameFile | null;"));
patch("packages/server-sdk/src/frame/client/shell.html", text => {
  text = replaceOnce(text, '<link rel="stylesheet" href="comments.css">\n', '');
  return replaceOnce(text, '<script src="comments.js" defer></script>\n', '');
});
patch("packages/server-sdk/src/frame/client/shell.ts", text => {
  text = replaceOnce(text,
`    try {
      const r = await fetch(api('session'), { credentials: 'same-origin' });
      if (!r.ok) throw new Error(\`HTTP \${r.status}\`);
      session = (await r.json()) as FrameSession;
    } catch (error) {`,
`    try {
      const preloaded = (window as unknown as { __FRAME_SESSION?: FrameSession }).__FRAME_SESSION;
      if (preloaded && typeof preloaded === 'object') {
        session = preloaded;
      } else {
        const r = await fetch(api('session'), { credentials: 'same-origin' });
        if (!r.ok) throw new Error(\`HTTP \${r.status}\`);
        session = (await r.json()) as FrameSession;
      }
    } catch (error) {`);
  return replaceOnce(text,
    "    mountPage();\n    // No outer Shell: the views (and their launcher) are there from the start.",
    "    mountPage();\n    if (!outer && window.parent && window.parent !== window) {\n      try { window.parent.postMessage({ openArtifact: 'shell_ready', artifact: session.id }, '*'); } catch {}\n    }\n    // No outer Shell: the views (and their launcher) are there from the start.");
});
patch("packages/server-sdk/src/frame/core.ts", text => {
  text = replaceOnce(text,
    "import { randomBytes } from 'node:crypto';",
    "import { createHash, randomBytes } from 'node:crypto';");
  text = replaceOnce(text,
    "export function pageDeclaration(root: string): Declaration {",
    `export function pageStaticMeta(root: string, guard: FrameEnv['guard']): { staticPage: boolean; ver: string } {
  const decl = pageDeclaration(root);
  const caps = Object.keys(decl.capabilities ?? {});
  let hasIndex = false;
  try { hasIndex = statSync(join(root, 'index.html')).isFile(); } catch { hasIndex = false; }
  const ver = new FileStore(root, { ownIndex: true, guard }).manifest().ver;
  return { staticPage: hasIndex && caps.length === 0, ver };
}

export function pageDeclaration(root: string): Declaration {`);
  text = replaceOnce(text,
    `    if (rel === '' || rel === 'index.html') {
      if (!this.loadedByShell(req)) return deny(403, 'This page opens inside its Open Artifact page.');
      return this.sendIndex(req, reader);
    }`,
    `    if (rel === '' || rel === 'index.html') {
      if (!this.loadedByShell(req)) return deny(403, 'This page opens inside its Open Artifact page.');
      if (m[1]! !== this.ver) return { status: 302, headers: { Location: \`/_f/\${this.ver}/\${url.search}\`, 'Cache-Control': 'no-store' }, body: null };
      return this.sendIndex(req, reader);
    }`);
  text = replaceOnce(text,
    "    return this.sendStored(req, file, contentTypeOf(file));",
    `    const isPublic = this.isPublicReader(reader);
    const immutable = m[1]! === this.ver;
    return this.sendStored(req, file, contentTypeOf(file), immutable, immutable ? {
      'Cache-Control': isPublic ? 'public, max-age=31536000, immutable' : 'private, max-age=31536000, immutable',
      ...(isPublic ? { 'X-Alook-Public': '1' } : {}),
    } : {});`);
  text = replaceOnce(text,
    `  private loadedByShell(req: FrameRequest): boolean {
    const dest = req.headers['sec-fetch-dest'];
    const site = req.headers['sec-fetch-site'];
    if (dest === 'document' || site === 'same-origin') return true;
    const referer = req.headers.referer;
    if (!referer) return dest === undefined && site === undefined;
    try {
      return this.shellOrigins.has(new URL(referer).origin);
    } catch {
      return false;
    }
  }`,
    `  private isStaticDirect(): boolean {
    return this.pageMode && Object.keys(this.declaration.capabilities ?? {}).length === 0;
  }

  private isPublicReader(reader: FrameViewer): boolean {
    if (!reader?.id?.startsWith('alook_')) return false;
    try {
      return Buffer.from(reader.id.slice(6), 'base64url').toString('utf8').startsWith('public:');
    } catch {
      return false;
    }
  }

  private loadedByShell(req: FrameRequest): boolean {
    const dest = req.headers['sec-fetch-dest'];
    const site = req.headers['sec-fetch-site'];
    if (dest === 'document' || site === 'same-origin') return true;
    const referer = req.headers.referer;
    if (!referer) return dest === undefined && site === undefined;
    try {
      const refOrigin = new URL(referer).origin;
      if (this.shellOrigins.has(refOrigin)) return true;
      if (this.isStaticDirect() && this.env.origins.outer?.includes(refOrigin)) return true;
      return false;
    } catch {
      return false;
    }
  }`);
  text = replaceOnce(text,
    `    const safe = (v: unknown): string => JSON.stringify(v).replace(/[<\\u2028\\u2029]/g, (c) => \`\\\\u\${c.charCodeAt(0).toString(16).padStart(4, '0')}\`);
    const inject =
      \`<script>window.__FRAME_PREAMBLE=\${safe({ origins: [this.shellOrigin] })};window.__OPEN_ARTIFACT_FRAME=\${safe(boot)};</script>\` +
      \`<script src="\${RUNTIME_SRC}"></script>\`;
    const head = /<head\\b[^>]*>/i.exec(html);
    const out = head ? html.slice(0, head.index + head[0].length) + inject + html.slice(head.index + head[0].length) : inject + html;
    const body = Buffer.from(out, 'utf8');
    return {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        // No frame-ancestors: who framed it is checked when it is asked for (loadedByShell).
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      },
      body: req.method === 'HEAD' ? null : body,
    };`,
    `    const staticDirect = this.isStaticDirect();
    const isPublic = this.isPublicReader(reader);
    const safe = (v: unknown): string => JSON.stringify(v).replace(/[<\\u2028\\u2029]/g, (c) => \`\\\\u\${c.charCodeAt(0).toString(16).padStart(4, '0')}\`);
    const out = staticDirect
      ? html
      : (() => {
          const inject =
            \`<script>window.__FRAME_PREAMBLE=\${safe({ origins: [this.shellOrigin] })};window.__OPEN_ARTIFACT_FRAME=\${safe(boot)};</script>\` +
            \`<script src="\${this.env.client.base ? \`\${this.env.client.base}runtime.js\` : RUNTIME_SRC}"></script>\`;
          const head = /<head\\b[^>]*>/i.exec(html);
          return head ? html.slice(0, head.index + head[0].length) + inject + html.slice(head.index + head[0].length) : inject + html;
        })();
    const body = Buffer.from(out, 'utf8');
    return {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        ...(staticDirect ? { 'X-Alook-Direct-Static': '1' } : {}),
        ...(isPublic ? { 'X-Alook-Public': '1' } : {}),
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      },
      body: req.method === 'HEAD' ? null : body,
    };`);
  return replaceOnce(text,
`    if (name === 'shell.html') {
      return sendFile(req, this.env.client.file(name), 'text/html; charset=utf-8', false, {
        'Content-Security-Policy': [
          "default-src 'none'",
          "script-src 'self'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob:",
          // The comment views' font (Inter) is inlined as data: URLs in comments.css.
          "font-src 'self' data:",
          ["connect-src 'self'", ...this.env.origins.connectSrc].join(' '),
          // CSP host sources cannot spell an id with '_', so: any artifact origin on this server's port.
          \`frame-src \${this.env.origins.frameSrc}\`,
          "base-uri 'none'",
          "form-action 'none'",
        ].join('; '),
        // The page frame sets its own \`referrerpolicy="origin"\`, so the page's origin still sees who framed it.
        'Referrer-Policy': 'no-referrer',
      });
    }`,
`    if (name === 'shell.html') {
      const base = this.env.client.base;
      const source = this.env.client.file(name);
      if (!source || !base) {
        return sendFile(req, source, 'text/html; charset=utf-8', false, {
          'Content-Security-Policy': [
            "default-src 'none'",
            "script-src 'self'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:",
            "font-src 'self' data:",
            ["connect-src 'self'", ...this.env.origins.connectSrc].join(' '),
            \`frame-src \${this.env.origins.frameSrc}\`,
            "base-uri 'none'",
            "form-action 'none'",
          ].join('; '),
          'Referrer-Policy': 'no-referrer',
        });
      }
      const viewer = this.viewerOf(req);
      const initialSession = this.session(viewer);
      const safe = (v: unknown): string => JSON.stringify(v).replace(/[<\\u2028\\u2029]/g, (c) => \`\\\\u\${c.charCodeAt(0).toString(16).padStart(4, '0')}\`);
      const inlineCode = \`window.__FRAME_SESSION=\${safe(initialSession)};\`;
      const inlineHash = \`'sha256-\${createHash('sha256').update(inlineCode).digest('base64')}'\`;
      const preconnect = initialSession.contentOrigin ? \`<link rel="preconnect" href="\${initialSession.contentOrigin}">\` : '';
      const rawHtml = Buffer.from(source.body).toString('utf8')
        .replace('href="shell.css"', \`href="\${base}shell.css"\`)
        .replace('src="shell.js"', \`src="\${base}shell.js"\`)
        .replace('<head>', \`<head>\${preconnect}<script>\${inlineCode}</script>\`);
      const body = Buffer.from(rawHtml, 'utf8');
      return {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': [
            "default-src 'none'",
            \`script-src 'self' \${inlineHash}\`,
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:",
            "font-src 'self' data:",
            ["connect-src 'self'", ...this.env.origins.connectSrc].join(' '),
            \`frame-src \${this.env.origins.frameSrc}\`,
            "base-uri 'none'",
            "form-action 'none'",
          ].join('; '),
          'Referrer-Policy': 'no-referrer',
        },
        body: req.method === 'HEAD' ? null : body,
      };
    }`);
});
patch("packages/runtime/src/client.ts", text => replaceOnce(text,
  "  const timeoutMs = options.timeoutMs ?? 10_000;",
  "  const timeoutMs = options.timeoutMs ?? 15_000;"));
patch("packages/runtime/src/broker.ts", text => {
  text = replaceOnce(text,
    "const ACKED_TIMEOUT = 900_000;",
    "const ACKED_TIMEOUT = 900_000;\nconst GRANT_TIMEOUT_MS = 15_000;");
  text = replaceOnce(text,
    "  wantTimeoutMs?: number;\n}",
    "  wantTimeoutMs?: number;\n  grantTimeoutMs?: number;\n}");
  text = replaceOnce(text,
    "  const wantTimeoutMs = options.wantTimeoutMs ?? 1500;",
    "  const wantTimeoutMs = options.wantTimeoutMs ?? 1500;\n  const grantTimeoutMs = Math.max(wantTimeoutMs, options.grantTimeoutMs ?? GRANT_TIMEOUT_MS);");
  text = replaceOnce(text,
    "      case 'cap_grant': {\n        brokered = true;",
    "      case 'cap_grant': {\n        if (brokered === false) return;\n        brokered = true;");
  text = replaceOnce(text,
    "      case 'cap_ack': {\n        // Consent or slow work: the call gets the long deadline.\n        const entry = pending.get(data.id);\n        if (entry) armTimer(data.id, entry, ACKED_TIMEOUT);\n        break;\n      }",
    "      case 'cap_ack': {\n        if (typeof data.id === 'string' && data.id.startsWith('want:')) {\n          if (brokered === null) brokered = true;\n          break;\n        }\n        // Consent or slow work: the call gets the long deadline.\n        const entry = pending.get(data.id);\n        if (entry) armTimer(data.id, entry, ACKED_TIMEOUT);\n        break;\n      }");
  text = replaceOnce(text,
`  const want = (cap: CapabilityName): Promise<Extract<CapToPage, { openArtifact: 'cap_grant' }> | null> =>
    new Promise((resolve) => {
      const list = grants.get(cap) ?? [];
      list.push(resolve);
      grants.set(cap, list);
      post({ openArtifact: 'cap_want', cap, protocol: CAP_PROTOCOL, base });
      setTimeout(() => {
        const waiting = grants.get(cap);
        if (!waiting?.includes(resolve)) return;
        waiting.splice(waiting.indexOf(resolve), 1);
        if (brokered === null) brokered = false;
        resolve(null);
      }, wantTimeoutMs);
    });`,
`  const want = (cap: CapabilityName): Promise<Extract<CapToPage, { openArtifact: 'cap_grant' }> | null> =>
    new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (grant: Extract<CapToPage, { openArtifact: 'cap_grant' }> | null): void => {
        if (timer) { clearTimeout(timer); timer = null; }
        const waiting = grants.get(cap);
        if (waiting) {
          const index = waiting.indexOf(finish);
          if (index >= 0) waiting.splice(index, 1);
          if (!waiting.length) grants.delete(cap);
        }
        resolve(grant);
      };
      const list = grants.get(cap) ?? [];
      list.push(finish);
      grants.set(cap, list);
      post({ openArtifact: 'cap_want', cap, protocol: CAP_PROTOCOL, base });
      const deadline = Date.now() + grantTimeoutMs;
      const onTimeout = (): void => {
        timer = null;
        const waiting = grants.get(cap);
        if (!waiting?.includes(finish)) return;
        if (brokered === true) {
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            timer = setTimeout(onTimeout, remaining);
            return;
          }
        } else if (brokered === null) {
          brokered = false;
        }
        finish(null);
      };
      timer = setTimeout(onTimeout, brokered === true ? grantTimeoutMs : wantTimeoutMs);
    });`);
  return replaceOnce(text,
`  return {
    async get(name) {
      if (!CAP_NAME.test(name) || !(name in BROKERED_METHODS)) return null;
      if (brokered === false) return fallback.get(name);
      const grant = await want(name);
      if (!grant) return brokered ? null : fallback.get(name);
      if (!grant.ok) return null;
      return build(name, grant.config ?? {}) as CapabilityMap[typeof name] | null;
    },
  };`,
`  type OaPreload = {
    skipPresence?: boolean;
    artifact?: { id: string; title: string; type: string };
    viewer?: Viewer;
    downloadsBrowser?: boolean;
    stores?: { doc?: boolean; db?: boolean; sheet?: boolean; history?: boolean; comments?: boolean };
    docSession?: unknown;
    docRead?: { tab: string; data: unknown };
  };
  const preloadRaw = (globalThis as { window?: { __OA_PRELOAD__?: unknown } }).window?.__OA_PRELOAD__;
  const preload = preloadRaw && typeof preloadRaw === 'object' ? (preloadRaw as OaPreload) : null;
  const ensured = new Map<CapabilityName, Promise<Extract<CapToPage, { openArtifact: 'cap_grant' }> | null>>();
  const ensureGrant = (cap: CapabilityName): Promise<Extract<CapToPage, { openArtifact: 'cap_grant' }> | null> => {
    let task = ensured.get(cap);
    if (!task) {
      task = want(cap).then((g) => {
        if (!g?.ok && ensured.get(cap) === task) ensured.delete(cap);
        return g;
      });
      ensured.set(cap, task);
    }
    return task;
  };
  const callEnsured = async <T>(cap: CapabilityName, method: string, args: unknown[] = [], gesture = false): Promise<T> => {
    const grant = await ensureGrant(cap);
    if (!grant?.ok) throw new ArtifactError('unavailable', \`Capability \${cap} unavailable.\`);
    return (await call(cap, method, args, gesture)) as T;
  };

  return {
    async get(name) {
      if (!CAP_NAME.test(name) || !(name in BROKERED_METHODS)) return null;
      if (brokered === false) return fallback.get(name);
      if (preload) {
        if (preload.skipPresence && (name === 'room' || name === 'comments' || name === 'agent' || name === 'mcp')) return null;
        if (name === 'assets' && preload.viewer?.role === 'viewer') return null;
        if (name === 'user' && preload.viewer) {
          const viewer = preload.viewer;
          return { me: () => Promise.resolve({ ...viewer }) } as CapabilityMap[typeof name];
        }
        if (name === 'downloads' && preload.downloadsBrowser) {
          const ns: DownloadsCapability = {
            browser: true,
            save: (file) => callEnsured('downloads', 'save', [file], true),
            check: () => callEnsured('downloads', 'check', []),
          };
          return ns as CapabilityMap[typeof name];
        }
        if (name === 'artifact' && preload.artifact) {
          const ns: ArtifactCapability = {
            id: preload.artifact.id,
            title: () => callEnsured('artifact', 'title'),
            list: () => callEnsured('artifact', 'list'),
            readText: (path) => callEnsured('artifact', 'readText', [path]),
            readBytes: (path) => callEnsured('artifact', 'readBytes', [path]),
            publish: (batch) => callEnsured('artifact', 'publish', [batch]),
            onChange: (listener) => {
              void ensureGrant('artifact');
              return listen('artifact', BROKERED_EVENTS.artifact.onChange, listener);
            },
          };
          return ns as CapabilityMap[typeof name];
        }
        if (name === 'doc' && preload.stores?.doc && preload.docSession) {
          let preloadedSession: unknown = preload.docSession;
          let preloadedRead: { tab: string; data: unknown } | undefined = preload.docRead;
          const ns: DocCapability = {
            session: () => {
              if (preloadedSession !== undefined) {
                const value = preloadedSession;
                preloadedSession = undefined;
                return Promise.resolve(value as Awaited<ReturnType<DocCapability['session']>>);
              }
              return callEnsured('doc', 'session');
            },
            read: (tab) => {
              if (preloadedRead && preloadedRead.tab === tab) {
                const value = preloadedRead.data;
                preloadedRead = undefined;
                return Promise.resolve(value as Awaited<ReturnType<DocCapability['read']>>);
              }
              return callEnsured('doc', 'read', [tab]);
            },
            call: (request) => callEnsured('doc', 'call', [request]),
            history: (tab) => callEnsured('doc', 'history', [tab]),
            version: (tab, rev) => callEnsured('doc', 'version', [tab, rev]),
            restore: (request) => callEnsured('doc', 'restore', [request]),
            importFile: (fileName, bytes, tabName) =>
              callEnsured('doc', 'importFile', tabName === undefined ? [fileName, bytes] : [fileName, bytes, tabName], true),
            exportFile: (query) => callEnsured('doc', 'exportFile', [query], true),
            onFrame: (listener) => {
              void ensureGrant('doc');
              return listen('doc', BROKERED_EVENTS.doc.onFrame, listener);
            },
          };
          return ns as CapabilityMap[typeof name];
        }
      }
      const grant = await want(name);
      if (!grant) return brokered ? null : fallback.get(name);
      if (!grant.ok) return null;
      return build(name, grant.config ?? {}) as CapabilityMap[typeof name] | null;
    },
  };`);
});
const entry = resolve(upstream, "packages/host-cloudflare/src/alook-worker.ts");
writeFileSync(entry, `
import BUILD from 'open-artifact:build';
import PLUGINS from 'open-artifact:plugins';
import { Site } from './site.ts';
import { startSession, purgeArtifact } from '@open-artifact/host';
import { actionsOfType } from '@open-artifact/type-server';
import { frameActions } from '@open-artifact/server-sdk/frame/core';
import { handlePageHostRequest } from ${JSON.stringify(resolve(here, "src/host.mjs"))};
export { ArtifactObject, SiteHubObject } from './worker.ts';
let site: Site | null = null;
export default {
  async fetch(request, env, ctx) {
    site ??= new Site(env, BUILD, { pluginModules: PLUGINS });
    return handlePageHostRequest(request, env, ctx, { site, startSession, purgeArtifact, actionsOfType: type => type === 'page' ? Object.entries(frameActions).map(([name, action]) => ({ name, title: action.title, effect: action.effect, schema: action.schema })) : actionsOfType(type) });
  },
  async scheduled(event, env, ctx) {
    site ??= new Site(env, BUILD, { pluginModules: PLUGINS });
    ctx.waitUntil(site.scheduled());
  },
};
`);

patch("deploy/cloudflare/build.mjs", (text) => {
  text = replaceOnce(text,
    "entryPoints: [join(pkg, entry)],",
    `entryPoints: [entry === 'worker.ts' ? ${JSON.stringify(entry)} : join(pkg, entry)],`);
  return replaceOnce(text,
    "    '/_open-artifact/frame/*',",
    [
      "    '/alook.svg',",
      "    '  Cache-Control: public, max-age=86400',",
      "    '/_open-artifact/editors/_shared/assets/*',",
      "    '  Cache-Control: public, max-age=31536000, immutable',",
      "    '  Access-Control-Allow-Origin: *',",
      "    '  Cross-Origin-Resource-Policy: cross-origin',",
      "    '/_open-artifact/editors/_shared/assets/chart-frame.txt',",
      "    '  ! Cache-Control',",
      "    '  Cache-Control: no-store',",
      "    '/_open-artifact/editors/_shared/assets/interactive-frame.txt',",
      "    '  ! Cache-Control',",
      "    '  Cache-Control: no-store',",
      "    '/_open-artifact/frame/*',",
    ].join("\n"));
});

const recipe = createHash("sha256").update(readFileSync(new URL(import.meta.url))).update(readFileSync(new URL("./editor-assets.mjs", import.meta.url))).digest("hex");
const receipt = resolve(upstream, ".alook-build-recipe");
const rebuild = !existsSync(receipt) || readFileSync(receipt, "utf8") !== recipe || !existsSync(resolve(upstream, "dist/server/editors"));
if (rebuild) {
  run("npm", ["run", "build"]);
}
console.log("shared editor assets:", await shareEditorAssets(resolve(upstream, "dist/server")));
if (rebuild) writeFileSync(receipt, recipe);
run("node", ["build.mjs"], resolve(upstream, "deploy/cloudflare"), {
  OA_PLUGINS_MODULE: resolve(here, "src/plugins.mjs"),
  OA_BUILD_DIST: resolve(here, "dist"),
});

copyFileSync(resolve(here, "LICENSE.open-artifact"), resolve(here, "dist/assets/LICENSE.open-artifact.txt"));
copyFileSync(resolve(here, "../web/public/alook.svg"), resolve(here, "dist/assets/alook.svg"));

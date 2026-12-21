import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { PiiPluginSchema, PiiPreviewTextSchema, PiiErrorCodeSchema, PII_MAX_PLUGINS, PII_SOURCE_MAX_BYTES, type PiiLocalRequest, type PiiOperation, type PiiResult, type PiiSnapshot } from "@alook/shared";
import { LEGACY_BUILTIN_SOURCE_SHA256, PII_DEFAULTS } from "./defaults.js";
import { compilePiiSource, PiiError, PiiRunner, type PiiBatchOptions } from "./evaluator.js";
import { isTrustedNativeBuiltinSource } from "./native-builtins.js";

export const WORK_THREADS_PII_ID = "work_threads";
const BOT_ID_SEGMENT_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const storedPlugin = PiiPluginSchema.extend({ source: z.string().min(1).max(PII_SOURCE_MAX_BYTES) });
const storedPipeline = z.strictObject({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  plugins: z.array(storedPlugin).max(PII_MAX_PLUGINS),
  remoteSynced: z.literal(true).optional(),
});
type StoredPlugin = z.infer<typeof storedPlugin>;
type Pipeline = z.infer<typeof storedPipeline>;

interface RuntimePlugin extends StoredPlugin {
  sourceBotId?: string;
}

interface RuntimePipeline {
  version: 1;
  revision: number;
  plugins: RuntimePlugin[];
  remoteSynced?: true;
}

const syncedBuiltinPlugin = z.strictObject({
  builtin: z.literal(true),
  id: z.string().min(1).max(128),
  enabled: z.boolean(),
});

const SyncedPiiPipelineSchema = z.strictObject({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  plugins: z.array(z.union([syncedBuiltinPlugin, storedPlugin])).max(PII_MAX_PLUGINS),
});
export type SyncedPiiPipeline = z.infer<typeof SyncedPiiPipelineSchema>;

const DEFAULTS_BY_ID = new Map<string, (typeof PII_DEFAULTS)[number]>(PII_DEFAULTS.map((plugin) => [plugin.id, plugin]));
const REGISTRATION_PROBE_TEXTS = ["", "Hello world", "Hello world\nSecond line 123"] as const;

function isUnmodifiedBuiltin(plugin: Pick<StoredPlugin, "id" | "source">): boolean {
  const builtin = DEFAULTS_BY_ID.get(plugin.id);
  return Boolean(builtin && builtin.source === plugin.source);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function upgradeLegacyBuiltins(pipeline: Pipeline): { pipeline: Pipeline; upgraded: boolean } {
  let upgraded = false;
  const plugins = pipeline.plugins.map((plugin) => {
    const builtin = DEFAULTS_BY_ID.get(plugin.id);
    if (!builtin || plugin.source === builtin.source) return plugin;
    if (!LEGACY_BUILTIN_SOURCE_SHA256.get(plugin.id)?.has(sha256Hex(plugin.source))) return plugin;
    upgraded = true;
    return { ...plugin, source: builtin.source, description: builtin.description };
  });
  return upgraded ? { pipeline: { ...pipeline, plugins }, upgraded: true } : { pipeline, upgraded: false };
}

function annotatePluginError(pipeline: RuntimePipeline, error: unknown): never {
  if (error instanceof PiiError && (error.code === "PII_PLUGIN_FAILED" || error.code === "PII_PLUGIN_TIMEOUT" || error.code === "PII_INVALID_RESULT")) {
    const plugin = error.pluginId ? pipeline.plugins.find((candidate) => candidate.id === error.pluginId) : undefined;
    const pluginName = error.pluginName ?? plugin?.name;
    const sourceBotId = error.sourceBotId ?? plugin?.sourceBotId;
    const baseLabel = pluginName && error.pluginId
      ? `"${pluginName}" (${error.pluginId})`
      : pluginName ? `"${pluginName}"` : error.pluginId ?? "a privacy filter";
    const label = sourceBotId ? `${baseLabel} (inherited from bot ${sourceBotId})` : baseLabel;
    const hint = error.hint ?? (
      error.code === "PII_INVALID_RESULT"
        ? `Privacy filter ${label} returned a non-boolean value. Disable or update it in Home -> Privacy to return a boolean ((text: string) => boolean).`
        : error.code === "PII_PLUGIN_TIMEOUT"
          ? `Privacy filter ${label} timed out. Disable or simplify it in Home -> Privacy (filters must be fast sync (text: string) => boolean functions).`
          : `Privacy filter ${label} failed during execution. Disable or fix it in Home -> Privacy (filters must be pure sync (text: string) => boolean functions).`
    );
    throw new PiiError(error.code, error.pluginId, {
      message: error.message,
      hint,
      ...(pluginName ? { pluginName } : {}),
      ...(sourceBotId ? { sourceBotId } : {}),
    });
  }
  throw error;
}

export interface PiiStoreOptions {
  getActiveBotIds?: () => readonly string[] | undefined;
}

export class PiiStore {
  private readonly runner = new PiiRunner();
  private readonly pipelines = new Map<string, Pipeline>();
  private readonly fileStamps = new Map<string, string>();
  private readonly compiled = new WeakMap<RuntimePipeline, readonly { id: string; code: string }[]>();
  private mutationVersion = 0;
  private workThreadsCache: { fingerprint: string; pipeline: RuntimePipeline } | null = null;
  constructor(
    private readonly directory: string,
    private readonly options?: PiiStoreOptions,
  ) {}

  close(): Promise<void> { return this.runner.close(); }

  private directoryFor(botId: string): string {
    if (!BOT_ID_SEGMENT_RE.test(botId)) throw new PiiError("PII_INVALID_REQUEST");
    return join(this.directory, botId, "pii");
  }

  private readOwn(botId: string, persist = true): Pipeline {
    const directory = this.directoryFor(botId);
    const cached = this.pipelines.get(botId);
    if (cached) return cached;
    if (!existsSync(directory)) {
      const created: Pipeline = { version: 1, revision: 0, plugins: PII_DEFAULTS.map((plugin) => ({ ...plugin, enabled: true })) };
      if (persist) this.save(botId, created);
      return created;
    }
    let parsed: Pipeline;
    let stamp = "";
    try {
      const file = join(directory, "pipelines.json");
      const stat = statSync(file);
      if (stat.size > 16 * 1024 * 1024) throw 0;
      stamp = `${stat.mtimeMs}:${stat.size}`;
      parsed = storedPipeline.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      throw new PiiError("PII_CONFIG_UNAVAILABLE");
    }
    const { pipeline, upgraded } = upgradeLegacyBuiltins(parsed);
    if (upgraded) {
      try { this.save(botId, pipeline); }
      catch {
        this.pipelines.set(botId, pipeline);
        this.fileStamps.set(botId, stamp);
      }
    } else {
      this.pipelines.set(botId, pipeline);
      this.fileStamps.set(botId, stamp);
    }
    return pipeline;
  }

  private readWorkThreads(persist = true): RuntimePipeline {
    const base = this.readOwn(WORK_THREADS_PII_ID, persist);
    const ownedBotDirs: Array<{ botId: string; stamp: string }> = [];
    const activeBotIds = this.options?.getActiveBotIds?.();
    let botIds: string[] = [];
    if (activeBotIds !== undefined) {
      botIds = [...new Set(activeBotIds)]
        .filter((id) => id !== WORK_THREADS_PII_ID && BOT_ID_SEGMENT_RE.test(id))
        .sort();
    } else if (existsSync(this.directory)) {
      let entries;
      try {
        entries = readdirSync(this.directory, { withFileTypes: true });
      } catch {
        throw new PiiError("PII_CONFIG_UNAVAILABLE");
      }
      botIds = entries
        .filter((entry) => entry.isDirectory() && entry.name !== WORK_THREADS_PII_ID && BOT_ID_SEGMENT_RE.test(entry.name))
        .map((entry) => entry.name)
        .sort();
    }
    for (const candidateId of botIds) {
      const piiDir = join(this.directory, candidateId, "pii");
      if (!existsSync(piiDir)) continue;
      const file = join(piiDir, "pipelines.json");
      let stamp: string;
      try {
        const stat = statSync(file);
        stamp = `${stat.mtimeMs}:${stat.size}`;
      } catch {
        throw new PiiError("PII_CONFIG_UNAVAILABLE");
      }
      if (this.pipelines.has(candidateId) && this.fileStamps.get(candidateId) !== stamp) {
        this.pipelines.delete(candidateId);
        this.fileStamps.delete(candidateId);
      }
      ownedBotDirs.push({ botId: candidateId, stamp });
    }
    const fingerprint = `${this.mutationVersion}|${base.revision}|${ownedBotDirs.map((b) => `${b.botId}=${b.stamp}`).join(",")}`;
    if (this.workThreadsCache?.fingerprint === fingerprint) {
      return this.workThreadsCache.pipeline;
    }
    const mergedPlugins: RuntimePlugin[] = base.plugins.map((plugin) => ({ ...plugin }));
    const usedIds = new Set(mergedPlugins.map((plugin) => plugin.id));
    const seenCustomSources = new Set(
      mergedPlugins
        .filter((plugin) => plugin.enabled && !isUnmodifiedBuiltin(plugin))
        .map((plugin) => plugin.source),
    );
    for (const { botId } of ownedBotDirs) {
      const botPipeline = this.readOwn(botId, false);
      if (botPipeline.remoteSynced === true) continue;
      for (const plugin of botPipeline.plugins) {
        if (!plugin.enabled || isUnmodifiedBuiltin(plugin) || seenCustomSources.has(plugin.source)) continue;
        seenCustomSources.add(plugin.source);
        let mergedId = plugin.id;
        if (usedIds.has(mergedId)) {
          mergedId = `${botId}:${plugin.id}`;
          let suffix = 1;
          while (usedIds.has(mergedId)) {
            mergedId = `${botId}:${plugin.id}:${suffix}`;
            suffix += 1;
          }
        }
        usedIds.add(mergedId);
        mergedPlugins.push({ ...plugin, id: mergedId, sourceBotId: botId });
      }
    }
    const merged: RuntimePipeline = { version: 1, revision: base.revision, plugins: mergedPlugins };
    this.workThreadsCache = { fingerprint, pipeline: merged };
    return merged;
  }

  private read(botId: string, persist = true): RuntimePipeline {
    return botId === WORK_THREADS_PII_ID ? this.readWorkThreads(persist) : this.readOwn(botId, persist);
  }

  private save(botId: string, pipeline: Pipeline): void {
    const directory = this.directoryFor(botId);
    const temporary = join(directory, `.${randomUUID()}.tmp`);
    const targetFile = join(directory, "pipelines.json");
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      chmodSync(directory, 0o700);
      writeFileSync(temporary, JSON.stringify(pipeline), { mode: 0o600, flag: "wx" });
      renameSync(temporary, targetFile);
      this.pipelines.set(botId, pipeline);
      try {
        const stat = statSync(targetFile);
        this.fileStamps.set(botId, `${stat.mtimeMs}:${stat.size}`);
      } catch {
        this.fileStamps.delete(botId);
      }
      this.mutationVersion += 1;
      this.workThreadsCache = null;
    } catch {
      throw new PiiError("PII_CONFIG_UNAVAILABLE");
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  private snapshot(pipeline: RuntimePipeline): PiiSnapshot {
    return {
      revision: pipeline.revision,
      plugins: pipeline.plugins.map(({ id, name, description, enabled }) => ({ id, name, description, enabled })),
    };
  }

  list(botId: string): PiiSnapshot {
    return this.snapshot(this.read(botId));
  }

  hasEnabledFilters(botId: string): boolean {
    return this.read(botId).plugins.some((plugin) => plugin.enabled);
  }

  getSyncRevision(botId: string): number {
    return this.readOwn(botId, false).revision;
  }

  exportForSync(botId: string): SyncedPiiPipeline {
    const pipeline = this.readOwn(botId, false);
    const plugins = pipeline.plugins.map((plugin) =>
      isUnmodifiedBuiltin(plugin)
        ? { builtin: true as const, id: plugin.id, enabled: plugin.enabled }
        : {
            id: plugin.id,
            name: plugin.name,
            description: plugin.description,
            enabled: plugin.enabled,
            source: plugin.source,
          },
    );
    return { version: 1, revision: pipeline.revision, plugins };
  }

  applySyncedPipeline(botId: string, synced: SyncedPiiPipeline): void {
    if (botId === WORK_THREADS_PII_ID) throw new PiiError("PII_INVALID_REQUEST");
    const directory = this.directoryFor(botId);
    const parsed = SyncedPiiPipelineSchema.safeParse(synced);
    if (!parsed.success) throw new PiiError("PII_INVALID_REQUEST");
    let existing = this.pipelines.get(botId);
    if (!existing && existsSync(directory)) {
      existing = this.readOwn(botId, false);
    }
    if (existing && existing.remoteSynced !== true) {
      throw new PiiError("PII_INVALID_REQUEST", undefined, {
        message: "Refusing to overwrite local bot PII configuration with remote sync.",
      });
    }
    if (existing && parsed.data.revision < existing.revision) {
      return;
    }
    const plugins: StoredPlugin[] = [];
    for (const item of parsed.data.plugins) {
      if ("builtin" in item) {
        const builtin = DEFAULTS_BY_ID.get(item.id);
        if (!builtin) throw new PiiError("PII_INVALID_REQUEST");
        plugins.push({ ...builtin, enabled: item.enabled });
      } else {
        if (!isTrustedNativeBuiltinSource(item.id, item.source)) {
          compilePiiSource(item.source);
        }
        plugins.push({
          id: item.id,
          name: item.name,
          description: item.description,
          enabled: item.enabled,
          source: item.source,
        });
      }
    }
    const next: Pipeline = {
      version: 1,
      revision: parsed.data.revision,
      plugins,
      remoteSynced: true,
    };
    if (existing && JSON.stringify(existing) === JSON.stringify(next)) return;
    this.save(botId, next);
  }

  getSyncedRevision(botId: string): number | null {
    const directory = this.directoryFor(botId);
    const cached = this.pipelines.get(botId);
    if (cached) return cached.remoteSynced === true ? cached.revision : null;
    if (!existsSync(directory)) return null;
    const loaded = this.readOwn(botId, false);
    return loaded.remoteSynced === true ? loaded.revision : null;
  }

  hasSyncedPipeline(botId: string): boolean {
    return this.getSyncedRevision(botId) !== null;
  }

  clearSyncedPipeline(botId: string): void {
    const directory = this.directoryFor(botId);
    let isRemoteSynced = this.pipelines.get(botId)?.remoteSynced === true;
    if (!isRemoteSynced && existsSync(directory)) {
      try {
        isRemoteSynced = this.readOwn(botId, false).remoteSynced === true;
      } catch {
        isRemoteSynced = false;
      }
    }
    if (!isRemoteSynced) return;
    this.pipelines.delete(botId);
    this.fileStamps.delete(botId);
    this.mutationVersion += 1;
    this.workThreadsCache = null;
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {}
  }

  async local(botId: string, input: PiiLocalRequest): Promise<PiiSnapshot> {
    if (input.action === "list") return this.list(botId);
    const code = compilePiiSource(input.source);
    try {
      await this.runner.evaluateBatchWithResult([{ id: "new-plugin", code }], REGISTRATION_PROBE_TEXTS, { strictBoolean: true });
    } catch (error) {
      if (error instanceof PiiError && error.code === "PII_INVALID_RESULT") {
        throw new PiiError("PII_INVALID_RESULT", undefined, {
          message: "PII filters must return a boolean (true to block, false to allow).",
          hint: "Export a sync function (text: string) => boolean, e.g. export default (text: string) => /secret/i.test(text);",
        });
      }
      throw error;
    }
    const current = this.readOwn(botId, false);
    const pipeline = { ...current, plugins: [...current.plugins] };
    if (pipeline.plugins.length >= PII_MAX_PLUGINS) throw new PiiError("PII_PLUGIN_LIMIT");
    pipeline.plugins.push({ id: randomUUID(), name: input.name, description: input.description, enabled: true, source: input.source });
    pipeline.revision++;
    this.save(botId, pipeline);
    return this.snapshot(pipeline);
  }

  async manage(botId: string, operation: PiiOperation): Promise<PiiResult> {
    try {
      const pipeline = this.readOwn(botId, operation.action === "list");
      if (operation.action === "list") return { status: "complete", snapshot: this.snapshot(pipeline) };
      if (operation.expectedRevision !== pipeline.revision) return { status: "error", code: "PII_CONFLICT", snapshot: this.snapshot(pipeline) };
      if (operation.action === "preview") {
        if (!PiiPreviewTextSchema.safeParse(operation.text).success) throw new PiiError("PII_INVALID_REQUEST");
        const { triggeredFilters } = await this.filterPipelineWithResult(pipeline, operation.text);
        return { status: "complete", snapshot: this.snapshot(pipeline), output: operation.text, triggeredFilters };
      }
      const index = pipeline.plugins.findIndex((plugin) => plugin.id === operation.pluginId);
      if (index === -1) return operation.action === "remove"
        ? { status: "complete", snapshot: this.snapshot(pipeline) }
        : { status: "error", code: "PII_PLUGIN_NOT_FOUND" };
      const plugins = [...pipeline.plugins];
      if (operation.action === "remove") plugins.splice(index, 1);
      else plugins[index] = { ...plugins[index]!, enabled: operation.enabled };
      const updated = { ...pipeline, revision: pipeline.revision + 1, plugins };
      this.save(botId, updated);
      return { status: "complete", snapshot: this.snapshot(updated) };
    } catch (error) {
      const code = error instanceof PiiError ? PiiErrorCodeSchema.safeParse(error.code) : undefined;
      if (operation.action === "preview" && code?.success) return {
        status: "error", code: code.data, ...(error instanceof PiiError && error.pluginId ? { pluginId: error.pluginId } : {}),
      };
      return { status: "error", code: "PII_UNAVAILABLE" };
    }
  }

  async filter(botId: string, text: string): Promise<boolean> {
    return (await this.filterWithResult(botId, text)).triggeredFilters.length > 0;
  }

  async filterWithResult(botId: string, text: string): Promise<{ text: string; triggeredFilters: { id: string; name: string }[] }> {
    const pipeline = this.read(botId);
    return this.filterPipelineWithResult(pipeline, text);
  }

  async filterBatchWithResult(
    botId: string,
    texts: readonly string[],
    options?: PiiBatchOptions,
  ): Promise<{ texts: string[]; triggeredFilters: { id: string; name: string }[] }> {
    const pipeline = this.read(botId);
    const plugins = this.compiledPlugins(pipeline);
    let evaluations;
    try {
      evaluations = await this.runner.evaluateBatchWithResult(plugins, texts, options);
    } catch (error) {
      annotatePluginError(pipeline, error);
    }
    const pluginById = new Map(pipeline.plugins.map((plugin) => [plugin.id, plugin]));
    const triggeredById = new Map<string, { id: string; name: string }>();
    for (const evaluation of evaluations) {
      for (const trigger of evaluation.triggers) {
        if (!trigger.triggered || triggeredById.has(trigger.pluginId)) continue;
        const plugin = pluginById.get(trigger.pluginId)!;
        triggeredById.set(plugin.id, { id: plugin.id, name: plugin.name });
      }
    }
    return { texts: [...texts], triggeredFilters: [...triggeredById.values()] };
  }

  private async filterPipelineWithResult(pipeline: RuntimePipeline, text: string) {
    let result;
    try {
      result = await this.runner.evaluateWithResult(this.compiledPlugins(pipeline), text);
    } catch (error) {
      annotatePluginError(pipeline, error);
    }
    const pluginById = new Map(pipeline.plugins.map((plugin) => [plugin.id, plugin]));
    const triggeredFilters = result.triggers
      .filter((trigger) => trigger.triggered)
      .map((trigger) => {
        const plugin = pluginById.get(trigger.pluginId)!;
        return { id: plugin.id, name: plugin.name };
      });
    return { text, triggeredFilters };
  }

  private compiledPlugins(pipeline: RuntimePipeline): readonly { id: string; code: string }[] {
    let plugins = this.compiled.get(pipeline);
    if (!plugins) {
      plugins = pipeline.plugins.filter((plugin) => plugin.enabled).map((plugin) => {
        if (isTrustedNativeBuiltinSource(plugin.id, plugin.source)) {
          return { id: plugin.id, code: plugin.source };
        }
        try { return { id: plugin.id, code: compilePiiSource(plugin.source) }; }
        catch { throw new PiiError("PII_INVALID_SOURCE", plugin.id); }
      });
      this.compiled.set(pipeline, plugins);
    }
    return plugins;
  }
}

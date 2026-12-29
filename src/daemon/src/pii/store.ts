import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { PiiPluginSchema, PiiPreviewTextSchema, PiiErrorCodeSchema, PII_MAX_PLUGINS, PII_SOURCE_MAX_BYTES, type PiiLocalRequest, type PiiOperation, type PiiResult, type PiiSnapshot } from "@alook/shared";
import { LEGACY_BUILTIN_SOURCE_SHA256, PII_DEFAULTS } from "./defaults.js";
import { compilePiiSource, PiiError, PiiRunner, type PiiBatchOptions, type PiiRunnerOptions } from "./evaluator.js";
import { isTrustedNativeBuiltinSource } from "./native-builtins.js";

export const MACHINE_INHERITED_PII_ID = "machine";
const LEGACY_MACHINE_PII_ID = "work_threads";
const BOT_ID_SEGMENT_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export const isReservedMachinePiiId = (id: string): boolean => {
  const lower = id.toLowerCase();
  return lower === MACHINE_INHERITED_PII_ID || lower === LEGACY_MACHINE_PII_ID;
};

export const isValidBotPiiId = (id: string): boolean =>
  BOT_ID_SEGMENT_RE.test(id) && !isReservedMachinePiiId(id);

const storedPlugin = PiiPluginSchema.extend({ source: z.string().min(1).max(PII_SOURCE_MAX_BYTES) });
const storedPipeline = z.strictObject({ version: z.literal(1), revision: z.number().int().nonnegative(), plugins: z.array(storedPlugin).max(PII_MAX_PLUGINS) });
type Pipeline = z.infer<typeof storedPipeline>;

const DEFAULTS_BY_ID = new Map<string, (typeof PII_DEFAULTS)[number]>(PII_DEFAULTS.map((plugin) => [plugin.id, plugin]));
const DEFAULT_PIPELINE: Pipeline = Object.freeze({
  version: 1 as const,
  revision: 0,
  plugins: Object.freeze(
    PII_DEFAULTS.map((plugin) => Object.freeze({ ...plugin, enabled: true })),
  ) as Pipeline["plugins"],
});
const REGISTRATION_PROBE_TEXTS = ["", "Hello world", "Hello world\nSecond line 123"] as const;

const isUnmodifiedBuiltin = (plugin: Pick<Pipeline["plugins"][number], "id" | "source">): boolean =>
  DEFAULTS_BY_ID.get(plugin.id)?.source === plugin.source;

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

function annotatePluginError(pipeline: Pipeline, error: unknown): never {
  if (error instanceof PiiError && (error.code === "PII_PLUGIN_FAILED" || error.code === "PII_PLUGIN_TIMEOUT" || error.code === "PII_INVALID_RESULT")) {
    const plugin = error.pluginId ? pipeline.plugins.find((candidate) => candidate.id === error.pluginId) : undefined;
    const pluginName = error.pluginName ?? plugin?.name;
    const label = pluginName && error.pluginId
      ? `"${pluginName}" (${error.pluginId})`
      : pluginName ? `"${pluginName}"` : error.pluginId ?? "a privacy filter";
    const hint = error.hint ?? (
      error.code === "PII_INVALID_RESULT"
        ? `Privacy filter ${label} returned a non-boolean value. Disable or update it in Home -> Privacy to return a boolean ((text: string) => boolean).`
        : error.code === "PII_PLUGIN_TIMEOUT"
          ? `Privacy filter ${label} timed out. Disable or simplify it in Home -> Privacy (filters must be fast sync (text: string) => boolean functions).`
          : `Privacy filter ${label} failed during execution. Disable or fix it in Home -> Privacy (filters must be pure sync (text: string) => boolean functions).`
    );
    throw new PiiError(error.code, error.pluginId, { message: error.message, hint, ...(pluginName ? { pluginName } : {}) });
  }
  throw error;
}

interface PiiStoreLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface PiiStoreOptions {
  getActiveBotIds?: () => readonly string[] | undefined;
  onTelemetry?: (event: { outcome: "blocked" | "timeout" | "error"; code?: string }) => void;
  log?: PiiStoreLogger;
  runnerOptions?: PiiRunnerOptions;
}

export class PiiStore {
  private readonly runner: PiiRunner;
  private readonly pipelines = new Map<string, Pipeline>();
  private readonly persisted = new Set<string>();
  private readonly compiled = new WeakMap<Pipeline, readonly { id: string; code: string }[]>();
  private mutationVersion = 0;
  private inheritedCache: { key: string; pipeline: Pipeline } | null = null;
  constructor(private readonly directory: string, private readonly options?: PiiStoreOptions) {
    this.runner = new PiiRunner({
      ...options?.runnerOptions,
      log: options?.runnerOptions?.log ?? options?.log,
    });
  }

  close(): Promise<void> { return this.runner.close(); }

  private directoryFor(botId: string): string {
    if (!BOT_ID_SEGMENT_RE.test(botId)) throw new PiiError("PII_INVALID_REQUEST");
    return join(this.directory, botId, "pii");
  }

  private readPipelineFile(directory: string): Pipeline {
    try {
      const file = join(directory, "pipelines.json");
      if (statSync(file).size > 16 * 1024 * 1024) throw 0;
      return storedPipeline.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      throw new PiiError("PII_CONFIG_UNAVAILABLE", undefined, {
        hint: "Local privacy filter config is missing or unreadable (pipelines.json). "
          + "Inspect or restore it in Home -> Privacy -> Privacy filters.",
      });
    }
  }

  private readOwn(botId: string, persist = true): Pipeline {
    const directory = this.directoryFor(botId);
    const cached = this.pipelines.get(botId);
    if (cached) {
      if (persist && !this.persisted.has(botId)) this.save(botId, cached);
      return cached;
    }
    if (!existsSync(directory)) {
      if (botId === MACHINE_INHERITED_PII_ID) {
        const legacyDir = this.directoryFor(LEGACY_MACHINE_PII_ID);
        if (existsSync(legacyDir)) {
          const { pipeline } = upgradeLegacyBuiltins(this.readPipelineFile(legacyDir));
          if (persist) {
            this.save(botId, pipeline);
          } else {
            this.pipelines.set(botId, pipeline);
          }
          return pipeline;
        }
      }
      if (!persist) return DEFAULT_PIPELINE;
      const created: Pipeline = { version: 1, revision: 0, plugins: PII_DEFAULTS.map((plugin) => ({ ...plugin, enabled: true })) };
      this.save(botId, created);
      return created;
    }
    const { pipeline, upgraded } = upgradeLegacyBuiltins(this.readPipelineFile(directory));
    if (upgraded) {
      try {
        this.save(botId, pipeline);
      } catch {
        this.pipelines.set(botId, pipeline);
        this.persisted.add(botId);
      }
    } else {
      this.pipelines.set(botId, pipeline);
      this.persisted.add(botId);
    }
    return pipeline;
  }

  private scanOnDiskBotIds(): string[] {
    if (!existsSync(this.directory)) return [];
    return readdirSync(this.directory, { withFileTypes: true })
      .filter((e) => e.isDirectory() && isValidBotPiiId(e.name))
      .map((e) => e.name)
      .sort();
  }

  private resolveInheritedBotIds(): { ready: boolean; botIds: string[] } {
    if (this.options?.getActiveBotIds) {
      const active = this.options.getActiveBotIds();
      if (active !== undefined) {
        return {
          ready: true,
          botIds: [...new Set(active)]
            .filter((id) => isValidBotPiiId(id))
            .sort(),
        };
      }
      return { ready: false, botIds: this.scanOnDiskBotIds() };
    }
    return { ready: true, botIds: this.scanOnDiskBotIds() };
  }

  private readMachineInherited(persist = true): Pipeline {
    const base = this.readOwn(MACHINE_INHERITED_PII_ID, persist);
    const { ready, botIds } = this.resolveInheritedBotIds();
    const key = `${this.mutationVersion}|${base.revision}|${ready ? 1 : 0}|${botIds.join(",")}`;
    if (this.inheritedCache?.key === key) return this.inheritedCache.pipeline;
    const plugins = base.plugins.map((p) => ({ ...p }));
    const usedIds = new Set(plugins.map((p) => p.id));
    const seenSources = new Set(plugins.filter((p) => p.enabled && !isUnmodifiedBuiltin(p)).map((p) => p.source));
    for (const botId of botIds) {
      if (!existsSync(join(this.directory, botId, "pii"))) continue;
      let botPipeline: Pipeline;
      try {
        botPipeline = this.readOwn(botId, false);
      } catch (err) {
        this.options?.log?.warn("pii_inherited_bot_config_unavailable", {
          botId,
          code: err instanceof PiiError ? err.code : "PII_CONFIG_UNAVAILABLE",
        });
        throw err;
      }
      for (const p of botPipeline.plugins) {
        if (!p.enabled || isUnmodifiedBuiltin(p) || seenSources.has(p.source)) continue;
        seenSources.add(p.source);
        let id = p.id;
        for (let suffix = 1; usedIds.has(id); suffix += 1) id = suffix === 1 ? `${botId}:${p.id}` : `${botId}:${p.id}:${suffix}`;
        usedIds.add(id);
        plugins.push({ ...p, id });
      }
    }
    const pipeline: Pipeline = { version: 1, revision: base.revision, plugins };
    this.inheritedCache = { key, pipeline };
    return pipeline;
  }

  private read(botId: string, persist = true): Pipeline {
    return botId === MACHINE_INHERITED_PII_ID ? this.readMachineInherited(persist) : this.readOwn(botId, persist);
  }

  private save(botId: string, pipeline: Pipeline): void {
    const directory = this.directoryFor(botId);
    const serialized = JSON.stringify(pipeline);
    const markSaved = () => {
      this.pipelines.set(botId, pipeline);
      this.persisted.add(botId);
      this.mutationVersion += 1;
      this.inheritedCache = null;
    };
    const saveFailedError = () => new PiiError("PII_CONFIG_UNAVAILABLE", undefined, {
      hint: "Local privacy filter config could not be saved; "
        + "check disk space and permissions for the daemon state directory.",
    });
    if (!existsSync(directory)) {
      const botDir = join(this.directory, botId);
      const initDir = join(botDir, `.pii-init-${randomUUID()}`);
      let moved = false;
      try {
        mkdirSync(botDir, { recursive: true, mode: 0o700 });
        mkdirSync(initDir, { mode: 0o700 });
        if (process.platform !== "win32") chmodSync(initDir, 0o700);
        writeFileSync(join(initDir, "pipelines.json"), serialized, { mode: 0o600, flag: "wx" });
        try {
          renameSync(initDir, directory);
          moved = true;
        } catch {
          if (!existsSync(directory)) throw 0;
        }
        if (moved) {
          markSaved();
          return;
        }
      } catch {
        throw saveFailedError();
      } finally {
        if (!moved) {
          try { rmSync(initDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }); } catch {}
        }
      }
    }
    const temporary = join(directory, `.${randomUUID()}.tmp`);
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") chmodSync(directory, 0o700);
      writeFileSync(temporary, serialized, { mode: 0o600, flag: "wx" });
      renameSync(temporary, join(directory, "pipelines.json"));
      markSaved();
    } catch {
      throw saveFailedError();
    } finally {
      try { rmSync(temporary, { force: true, maxRetries: 3, retryDelay: 25 }); } catch {}
    }
  }

  private snapshot(pipeline: Pipeline): PiiSnapshot {
    return {
      revision: pipeline.revision,
      plugins: pipeline.plugins.map(({ id, name, description, enabled }) => ({ id, name, description, enabled })),
    };
  }

  list(botId: string): PiiSnapshot {
    return this.snapshot(this.read(botId));
  }

  hasEnabledFilters(botId: string): boolean {
    return this.read(botId, botId !== MACHINE_INHERITED_PII_ID).plugins.some((plugin) => plugin.enabled);
  }

  hasConfiguredPipeline(botId: string): boolean {
    if (!BOT_ID_SEGMENT_RE.test(botId)) return false;
    if (this.pipelines.has(botId) || existsSync(join(this.directory, botId, "pii"))) return true;
    return botId === MACHINE_INHERITED_PII_ID
      && existsSync(join(this.directory, LEGACY_MACHINE_PII_ID, "pii"));
  }

  policyRevision(botId: string): string {
    if (botId === MACHINE_INHERITED_PII_ID) {
      const base = this.readOwn(MACHINE_INHERITED_PII_ID, false);
      const { ready, botIds } = this.resolveInheritedBotIds();
      return `${this.mutationVersion}|${base.revision}|${ready ? 1 : 0}|${botIds.join(",")}`;
    }
    return String(this.readOwn(botId, false).revision);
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
    if (!isValidBotPiiId(botId)) {
      return { status: "error", code: "PII_INVALID_REQUEST" };
    }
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

  async filterWithResult(
    botId: string,
    text: string,
    options?: { excludePluginIds?: ReadonlySet<string> },
  ): Promise<{ text: string; triggeredFilters: { id: string; name: string }[] }> {
    const pipeline = this.read(botId, botId !== MACHINE_INHERITED_PII_ID);
    return this.filterPipelineWithResult(pipeline, text, options?.excludePluginIds);
  }

  async filterBatchWithResult(
    botId: string,
    texts: readonly string[],
    options?: PiiBatchOptions,
  ): Promise<{ texts: string[]; triggeredFilters: { id: string; name: string }[] }> {
    const pipeline = this.read(botId, botId !== MACHINE_INHERITED_PII_ID);
    const plugins = this.selectCompiledPlugins(pipeline, options?.excludePluginIds);
    let evaluations;
    try {
      evaluations = await this.runner.evaluateBatchWithResult(plugins, texts, options);
    } catch (error) {
      this.reportTelemetryError(error);
      annotatePluginError(pipeline, error);
    }
    const pluginById = new Map(pipeline.plugins.map((plugin) => [plugin.id, plugin]));
    const triggeredById = new Map<string, { id: string; name: string }>();
    for (const evaluation of evaluations) {
      for (const trigger of evaluation.triggers) {
        if (!trigger.triggered || triggeredById.has(trigger.pluginId)) continue;
        const plugin = pluginById.get(trigger.pluginId);
        triggeredById.set(trigger.pluginId, { id: trigger.pluginId, name: plugin?.name ?? trigger.pluginId });
      }
    }
    if (triggeredById.size > 0) this.emitTelemetry({ outcome: "blocked" });
    return { texts: [...texts], triggeredFilters: [...triggeredById.values()] };
  }

  private emitTelemetry(event: { outcome: "blocked" | "timeout" | "error"; code?: string }): void {
    try {
      this.options?.onTelemetry?.(event);
    } catch {}
  }

  private reportTelemetryError(error: unknown): void {
    if (!(error instanceof PiiError)) return;
    if (error.code === "PII_PLUGIN_TIMEOUT") {
      this.emitTelemetry({ outcome: "timeout", code: error.code });
    } else if (error.code === "PII_PLUGIN_FAILED" || error.code === "PII_INVALID_RESULT") {
      this.emitTelemetry({ outcome: "error", code: error.code });
    }
  }

  private async filterPipelineWithResult(
    pipeline: Pipeline,
    text: string,
    excludePluginIds?: ReadonlySet<string>,
  ) {
    let result;
    try {
      result = await this.runner.evaluateWithResult(this.selectCompiledPlugins(pipeline, excludePluginIds), text);
    } catch (error) {
      this.reportTelemetryError(error);
      annotatePluginError(pipeline, error);
    }
    const pluginById = new Map(pipeline.plugins.map((plugin) => [plugin.id, plugin]));
    const triggeredFilters = result.triggers
      .filter((trigger) => trigger.triggered)
      .map((trigger) => {
        const plugin = pluginById.get(trigger.pluginId);
        return { id: trigger.pluginId, name: plugin?.name ?? trigger.pluginId };
      });
    if (triggeredFilters.length > 0) this.emitTelemetry({ outcome: "blocked" });
    return { text, triggeredFilters };
  }

  private selectCompiledPlugins(
    pipeline: Pipeline,
    excludePluginIds?: ReadonlySet<string>,
  ): readonly { id: string; code: string }[] {
    const plugins = this.compiledPlugins(pipeline);
    if (!excludePluginIds || excludePluginIds.size === 0) return plugins;
    return plugins.filter((plugin) => !excludePluginIds.has(plugin.id));
  }

  private compiledPlugins(pipeline: Pipeline): readonly { id: string; code: string }[] {
    let plugins = this.compiled.get(pipeline);
    if (!plugins) {
      plugins = pipeline.plugins.filter((plugin) => plugin.enabled).map((plugin) => {
        if (isTrustedNativeBuiltinSource(plugin.id, plugin.source)) {
          return { id: plugin.id, code: plugin.source };
        }
        try { return { id: plugin.id, code: compilePiiSource(plugin.source) }; }
        catch {
          throw new PiiError("PII_INVALID_SOURCE", plugin.id, {
            pluginName: plugin.name,
            hint: `Privacy filter "${plugin.name}" (${plugin.id}) has invalid TypeScript source. `
              + "Disable or fix it in Home -> Privacy -> Privacy filters.",
          });
        }
      });
      this.compiled.set(pipeline, plugins);
    }
    return plugins;
  }
}

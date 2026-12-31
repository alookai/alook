export interface SecretsStoreBinding {
  get(): Promise<string>;
}

export type SecretResolutionFailureReason =
  | "read_failed"
  | "empty_value"
  | "binding_missing";

export interface WorkerSecretFallbackEnv {
  NODE_ENV?: string;
  ENVIRONMENT?: string;
}

export interface WorkerSecretSpec<E extends object> {
  readonly key: keyof E & string;
  readonly storeKey: keyof E & string;
}

export class SecretResolutionError extends Error {
  readonly binding: string;
  readonly reason: SecretResolutionFailureReason;

  constructor(binding: string, reason: SecretResolutionFailureReason) {
    super(`Failed to resolve secret binding "${binding}"`);
    this.name = "SecretResolutionError";
    this.binding = binding;
    this.reason = reason;
  }
}

function isDeployedEnvironment(env: WorkerSecretFallbackEnv): boolean {
  const environment = env.ENVIRONMENT?.trim().toLowerCase();
  return environment === "production" || environment === "staging";
}

export function isLocalSecretFallbackAllowed(env: WorkerSecretFallbackEnv): boolean {
  if (isDeployedEnvironment(env)) return false;
  return env.NODE_ENV === "development";
}

function isSecretsStoreBinding(value: unknown): value is SecretsStoreBinding {
  return (
    typeof value === "object"
    && value !== null
    && typeof (value as { get?: unknown }).get === "function"
  );
}

function readPlainSecret(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

async function resolveSingleSecret<E extends object>(
  env: E,
  spec: WorkerSecretSpec<E>,
): Promise<readonly [string, string | undefined]> {
  const record = env as Record<string, unknown>;
  const fallbackEnv = env as WorkerSecretFallbackEnv;
  const store = record[spec.storeKey];
  const plain = readPlainSecret(record[spec.key]);

  if (isSecretsStoreBinding(store)) {
    let raw: unknown;
    let readFailed = false;
    try {
      raw = await store.get();
    } catch {
      readFailed = true;
    }

    if (!readFailed && typeof raw === "string" && raw.trim().length > 0) {
      return [spec.key, raw];
    }

    if (isLocalSecretFallbackAllowed(fallbackEnv)) {
      return [spec.key, plain];
    }

    throw new SecretResolutionError(
      spec.storeKey,
      readFailed ? "read_failed" : "empty_value",
    );
  }

  if (store !== undefined) {
    if (isLocalSecretFallbackAllowed(fallbackEnv)) {
      return [spec.key, plain];
    }
    throw new SecretResolutionError(spec.storeKey, "binding_missing");
  }

  if (isDeployedEnvironment(fallbackEnv)) {
    throw new SecretResolutionError(spec.storeKey, "binding_missing");
  }

  return [spec.key, plain];
}

export async function resolveWorkerSecrets<E extends object>(
  env: E,
  specs: readonly WorkerSecretSpec<E>[],
): Promise<E> {
  if (specs.length === 0) return env;
  const entries = await Promise.all(
    specs.map((spec) => resolveSingleSecret(env, spec)),
  );
  const resolved: Record<string, unknown> = { ...(env as Record<string, unknown>) };
  for (const [key, value] of entries) {
    if (value !== undefined) {
      resolved[key] = value;
    } else {
      delete resolved[key];
    }
  }
  return resolved as E;
}

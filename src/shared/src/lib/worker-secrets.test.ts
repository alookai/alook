import { describe, expect, it, vi } from "vitest";
import {
  isLocalSecretFallbackAllowed,
  resolveWorkerSecrets,
  SecretResolutionError,
  type SecretsStoreBinding,
} from "./worker-secrets";

interface TestEnv {
  MEDIA_SIGNING_SECRET?: string;
  MEDIA_SIGNING_SECRET_STORE?: SecretsStoreBinding;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_SECRET_STORE?: SecretsStoreBinding;
  ENCRYPTION_KEY?: string;
  ENCRYPTION_KEY_STORE?: SecretsStoreBinding;
  NODE_ENV?: string;
  ENVIRONMENT?: string;
  ALOOK_SELF_HOSTED?: string;
}

function makeStore(impl: () => Promise<string>): SecretsStoreBinding {
  return { get: vi.fn(impl) };
}

describe("worker-secrets resolver", () => {
  it("resolves Secrets Store bindings via Promise.all and overrides legacy plaintext secrets", async () => {
    const mediaStore = makeStore(async () => "store-media-secret");
    const authStore = makeStore(async () => "store-auth-secret");
    const env: TestEnv = {
      MEDIA_SIGNING_SECRET: "legacy-media-secret",
      MEDIA_SIGNING_SECRET_STORE: mediaStore,
      BETTER_AUTH_SECRET: "legacy-auth-secret",
      BETTER_AUTH_SECRET_STORE: authStore,
    };

    const resolved = await resolveWorkerSecrets(env, [
      { key: "MEDIA_SIGNING_SECRET", storeKey: "MEDIA_SIGNING_SECRET_STORE" },
      { key: "BETTER_AUTH_SECRET", storeKey: "BETTER_AUTH_SECRET_STORE" },
    ]);

    expect(resolved.MEDIA_SIGNING_SECRET).toBe("store-media-secret");
    expect(resolved.BETTER_AUTH_SECRET).toBe("store-auth-secret");
    expect(env.MEDIA_SIGNING_SECRET).toBe("legacy-media-secret");
    expect(mediaStore.get).toHaveBeenCalledTimes(1);
    expect(authStore.get).toHaveBeenCalledTimes(1);
  });

  it("reads per request with zero isolate caching so live secret rotations take effect immediately", async () => {
    let current = "rotated-v1";
    const authStore = makeStore(async () => current);
    const env: TestEnv = { BETTER_AUTH_SECRET_STORE: authStore };

    const first = await resolveWorkerSecrets(env, [
      { key: "BETTER_AUTH_SECRET", storeKey: "BETTER_AUTH_SECRET_STORE" },
    ]);
    current = "rotated-v2";
    const second = await resolveWorkerSecrets(env, [
      { key: "BETTER_AUTH_SECRET", storeKey: "BETTER_AUTH_SECRET_STORE" },
    ]);

    expect(first.BETTER_AUTH_SECRET).toBe("rotated-v1");
    expect(second.BETTER_AUTH_SECRET).toBe("rotated-v2");
    expect(authStore.get).toHaveBeenCalledTimes(2);
  });

  it("returns env untouched when specs array is empty", async () => {
    const env: TestEnv = { BETTER_AUTH_SECRET: "unchanged" };
    await expect(resolveWorkerSecrets(env, [])).resolves.toBe(env);
  });

  it("fails closed with sanitized SecretResolutionError when store throws or returns blank outside local dev", async () => {
    const rawProviderSecret = "super-sensitive-secret-value-999";
    const rawStoreId = "2058cd966d2745b99f5473c12b4b587b";
    const failingStore = makeStore(async () => {
      throw new Error(`store ${rawStoreId} failed for ${rawProviderSecret}`);
    });
    const emptyStore = makeStore(async () => "   ");

    for (const mode of [
      {},
      { NODE_ENV: "production" },
      { NODE_ENV: "test" },
      { NODE_ENV: "development", ENVIRONMENT: "production" },
      { NODE_ENV: "development", ENVIRONMENT: " STAGING " },
    ]) {
      const failEnv: TestEnv = {
        ...mode,
        ENCRYPTION_KEY: "legacy-plaintext-must-not-be-used",
        ENCRYPTION_KEY_STORE: failingStore,
      };
      let caught: unknown;
      try {
        await resolveWorkerSecrets(failEnv, [
          { key: "ENCRYPTION_KEY", storeKey: "ENCRYPTION_KEY_STORE" },
        ]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SecretResolutionError);
      const err = caught as SecretResolutionError;
      expect(err.name).toBe("SecretResolutionError");
      expect(err.binding).toBe("ENCRYPTION_KEY_STORE");
      expect(err.reason).toBe("read_failed");
      expect(err.message).toBe('Failed to resolve secret binding "ENCRYPTION_KEY_STORE"');
      expect(err.message).not.toContain(rawProviderSecret);
      expect(err.message).not.toContain(rawStoreId);
      expect(err.cause).toBeUndefined();

      const emptyEnv: TestEnv = {
        ...mode,
        MEDIA_SIGNING_SECRET: "legacy-plaintext-must-not-be-used",
        MEDIA_SIGNING_SECRET_STORE: emptyStore,
      };
      await expect(
        resolveWorkerSecrets(emptyEnv, [
          { key: "MEDIA_SIGNING_SECRET", storeKey: "MEDIA_SIGNING_SECRET_STORE" },
        ]),
      ).rejects.toMatchObject({
        name: "SecretResolutionError",
        binding: "MEDIA_SIGNING_SECRET_STORE",
        reason: "empty_value",
      });
    }
  });

  it("falls back to .dev.vars plaintext strictly when NODE_ENV=development and ENVIRONMENT is not prod/staging", async () => {
    expect(isLocalSecretFallbackAllowed({ NODE_ENV: "development" })).toBe(true);
    expect(isLocalSecretFallbackAllowed({ NODE_ENV: "development", ENVIRONMENT: "local" })).toBe(true);
    expect(isLocalSecretFallbackAllowed({ NODE_ENV: "development", ENVIRONMENT: "production" })).toBe(false);
    expect(isLocalSecretFallbackAllowed({ NODE_ENV: "development", ENVIRONMENT: "staging" })).toBe(false);
    expect(isLocalSecretFallbackAllowed({ NODE_ENV: "test" })).toBe(false);
    expect(isLocalSecretFallbackAllowed({})).toBe(false);

    const unseededStore = makeStore(async () => {
      throw new Error('Secret "PROD_BETTER_AUTH_SECRET" not found');
    });
    const resolved = await resolveWorkerSecrets(
      {
        NODE_ENV: "development",
        BETTER_AUTH_SECRET: "local-dev-auth-secret",
        BETTER_AUTH_SECRET_STORE: unseededStore,
        MEDIA_SIGNING_SECRET: "   ",
        MEDIA_SIGNING_SECRET_STORE: makeStore(async () => ""),
      } satisfies TestEnv,
      [
        { key: "BETTER_AUTH_SECRET", storeKey: "BETTER_AUTH_SECRET_STORE" },
        { key: "MEDIA_SIGNING_SECRET", storeKey: "MEDIA_SIGNING_SECRET_STORE" },
      ],
    );

    expect(resolved.BETTER_AUTH_SECRET).toBe("local-dev-auth-secret");
    expect(resolved.MEDIA_SIGNING_SECRET).toBeUndefined();
    expect("MEDIA_SIGNING_SECRET" in resolved).toBe(false);
  });

  it("handles absent or malformed store bindings cleanly while failing closed in deployed environments", async () => {
    const unitEnv: TestEnv = { BETTER_AUTH_SECRET: "unit-plain-secret" };
    const resolvedUnit = await resolveWorkerSecrets(unitEnv, [
      { key: "BETTER_AUTH_SECRET", storeKey: "BETTER_AUTH_SECRET_STORE" },
    ]);
    expect(resolvedUnit.BETTER_AUTH_SECRET).toBe("unit-plain-secret");

    const prodMissingStore: TestEnv = {
      ENVIRONMENT: "production",
      BETTER_AUTH_SECRET: "plain-ignored",
    };
    await expect(
      resolveWorkerSecrets(prodMissingStore, [
        { key: "BETTER_AUTH_SECRET", storeKey: "BETTER_AUTH_SECRET_STORE" },
      ]),
    ).rejects.toMatchObject({
      binding: "BETTER_AUTH_SECRET_STORE",
      reason: "binding_missing",
    });

    const malformedProd = {
      BETTER_AUTH_SECRET: "plain-ignored",
      BETTER_AUTH_SECRET_STORE: "not-a-binding",
    } as unknown as TestEnv;
    await expect(
      resolveWorkerSecrets(malformedProd, [
        { key: "BETTER_AUTH_SECRET", storeKey: "BETTER_AUTH_SECRET_STORE" },
      ]),
    ).rejects.toMatchObject({
      binding: "BETTER_AUTH_SECRET_STORE",
      reason: "binding_missing",
    });

    const malformedDev = {
      NODE_ENV: "development",
      BETTER_AUTH_SECRET: "dev-plain-ok",
      BETTER_AUTH_SECRET_STORE: null,
    } as unknown as TestEnv;
    const resolvedDev = await resolveWorkerSecrets(malformedDev, [
      { key: "BETTER_AUTH_SECRET", storeKey: "BETTER_AUTH_SECRET_STORE" },
    ]);
    expect(resolvedDev.BETTER_AUTH_SECRET).toBe("dev-plain-ok");
  });
});

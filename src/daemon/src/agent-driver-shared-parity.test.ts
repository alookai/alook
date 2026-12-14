import { describe, expect, it } from "vitest";
import type {
  BackendInstallMethod as DriverBackendInstallMethod,
  BackendUpdateCapability as DriverBackendUpdateCapability,
  ProviderQuotaObservation as DriverProviderQuotaObservation,
  QuotaLimit as DriverQuotaLimit,
  QuotaModelIdentity as DriverQuotaModelIdentity,
  QuotaProductIdentity as DriverQuotaProductIdentity,
  QuotaWindowIdentity as DriverQuotaWindowIdentity,
  ReasoningEffort as DriverReasoningEffort,
  RuntimeReasoningCatalog as DriverRuntimeReasoningCatalog,
} from "@alook/agent-driver";
import type { AdapterRuntimeContext } from "@alook/agent-driver/adapter-author";
import type {
  ProviderQuotaObservation as SharedProviderQuotaObservation,
  RuntimeInstallMethod as SharedRuntimeInstallMethod,
  RuntimeUpdateCapability as SharedRuntimeUpdateCapability,
  QuotaLimit as SharedQuotaLimit,
  QuotaModelIdentity as SharedQuotaModelIdentity,
  QuotaProductIdentity as SharedQuotaProductIdentity,
  QuotaWindowIdentity as SharedQuotaWindowIdentity,
  ReasoningEffort as SharedReasoningEffort,
  RuntimeReasoningCatalog as SharedRuntimeReasoningCatalog,
} from "@alook/shared";
import type { RuntimeContext } from "./manager/host-context.js";

type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? readonly DeepReadonly<U>[]
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

type AssertBidirectional<A, B> = [DeepReadonly<A>] extends [DeepReadonly<B>]
  ? [DeepReadonly<B>] extends [DeepReadonly<A>]
    ? true
    : never
  : never;

const quotaProductParity: AssertBidirectional<
  DriverQuotaProductIdentity,
  SharedQuotaProductIdentity
> = true;
const quotaModelParity: AssertBidirectional<
  DriverQuotaModelIdentity,
  SharedQuotaModelIdentity
> = true;
const quotaWindowParity: AssertBidirectional<
  DriverQuotaWindowIdentity,
  SharedQuotaWindowIdentity
> = true;
const quotaLimitParity: AssertBidirectional<
  DriverQuotaLimit,
  SharedQuotaLimit
> = true;
const providerQuotaParity: AssertBidirectional<
  DriverProviderQuotaObservation,
  SharedProviderQuotaObservation
> = true;
const reasoningEffortParity: AssertBidirectional<
  DriverReasoningEffort,
  SharedReasoningEffort
> = true;
const runtimeReasoningCatalogParity: AssertBidirectional<
  DriverRuntimeReasoningCatalog,
  SharedRuntimeReasoningCatalog
> = true;
const runtimeContextParity: AssertBidirectional<
  AdapterRuntimeContext,
  RuntimeContext
> = true;
const runtimeInstallMethodParity: AssertBidirectional<
  DriverBackendInstallMethod,
  SharedRuntimeInstallMethod
> = true;
const runtimeUpdateCapabilityParity: AssertBidirectional<
  DriverBackendUpdateCapability,
  SharedRuntimeUpdateCapability
> = true;

describe("agent-driver and shared standalone type mirror parity", () => {
  it("keeps all standalone mirrored contract types bidirectionally assignable", () => {
    expect([
      quotaProductParity,
      quotaModelParity,
      quotaWindowParity,
      quotaLimitParity,
      providerQuotaParity,
      reasoningEffortParity,
      runtimeReasoningCatalogParity,
      runtimeContextParity,
      runtimeInstallMethodParity,
      runtimeUpdateCapabilityParity,
    ]).toEqual([true, true, true, true, true, true, true, true, true, true]);
  });
});

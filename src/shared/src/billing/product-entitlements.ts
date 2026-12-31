import { z } from "zod";
import { OwnerAuthEnvelopeSchema } from "../contracts/owner-auth-contract";

export type EntitlementValue =
  | null
  | boolean
  | number
  | string
  | EntitlementValue[]
  | { [key: string]: EntitlementValue };

export const EntitlementValueSchema: z.ZodType<EntitlementValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(EntitlementValueSchema),
    z.record(z.string(), EntitlementValueSchema),
  ]),
);

export const NonNegativeIntegerEntitlementSchema = z.number().int().nonnegative();

export const BOTS_MAX_ENTITLEMENT_KEY = "bots.max";
export const MACHINES_MAX_ENTITLEMENT_KEY = "machines.max";
export const PAGES_MAX_ENTITLEMENT_KEY = "pages.max";
export const SELF_HOSTED_PLAN_ID = "self_hosted";

export const CommunityBotActivationRequestSchema = z.strictObject({
  active: z.boolean(),
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
  remoteTeardownOwnerAuth: OwnerAuthEnvelopeSchema.optional(),
});

export type ResolvedProductPlan = {
  id: string;
  displayName: string;
};

export function isSelfHostedPlan(
  plan: Pick<ResolvedProductPlan, "id"> | null | undefined,
): boolean {
  return plan?.id === SELF_HOSTED_PLAN_ID;
}

export type BotCapacitySummary = {
  isFounder: boolean;
  plan: ResolvedProductPlan;
  limit: number;
  ownedCount: number;
  activeCount: number;
};


export type MachineCapacitySummary = {
  isFounder: boolean;
  plan: ResolvedProductPlan;
  limit: number;
  ownedCount: number;
  onlineCount: number;
};

export type PageCapacitySummary = {
  isFounder: boolean;
  plan: ResolvedProductPlan;
  limit: number;
  ownedCount: number;
};

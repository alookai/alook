import type { HostCommand } from "@alook/shared";
import {
  OWNER_AUTH_CLOCK_SKEW_MS,
  OWNER_AUTH_CTRL_DOMAIN,
  OWNER_AUTH_EPHEMERAL_MAX_TTL_MS,
  OwnerAuthEnvelopeSchema,
  buildBotAddedPayloadCandidates,
  buildBotUpdatedPayloadCandidates,
  buildOwnerSigningInput,
  type OwnerAuthEnvelope,
  type OwnerAuthErrorCode,
} from "@alook/shared/owner-auth";
import {
  computeOwnerKeyIdSync,
  computeOwnerPayloadHashSync,
  importEd25519PubKey,
} from "./owner-crypto-journal.js";
import type { OwnerTrustStore } from "./owner-trust-store.js";

type BotUpdatedCommand = Extract<HostCommand, { type: "bot:updated" }>;

export type LiveBotUpdatedVerifyResult =
  | { ok: true; command: BotUpdatedCommand; coversDescription: boolean; profileSignedAt: number }
  | { ok: false; code: OwnerAuthErrorCode; error: string };

export type DurableBotProfileSyncOutcome =
  | { kind: "unpinned" }
  | { kind: "unchanged" }
  | {
    kind: "applied";
    mode: "bot:added" | "bot:updated";
    coversDescription: boolean;
    profileSignedAt: number;
    name: string;
    description?: string;
  }
  | { kind: "unsigned_drift" }
  | { kind: "rejected"; code: OwnerAuthErrorCode; error: string };

const keyIdMatchesPubKey = (pubKey: string, keyId: string): boolean => {
  const imp = importEd25519PubKey(pubKey);
  return Boolean(imp && computeOwnerKeyIdSync(imp.raw) === keyId);
};

export function verifyLiveBotUpdatedCommand(
  store: OwnerTrustStore,
  command: BotUpdatedCommand,
  nowMs: number,
): LiveBotUpdatedVerifyResult {
  const prev = store.getAuthorizedBotProfile(command.botId);
  const parsed = OwnerAuthEnvelopeSchema.safeParse(command.ownerAuth);
  if (parsed.success && prev?.profileSignedAt !== undefined) {
    if (parsed.data.iat < prev.profileSignedAt) {
      return {
        ok: false,
        code: "OWNER_SIG_REPLAYED",
        error: "Stale bot:updated proof older than pinned profileSignedAt.",
      };
    }
    const incomingName = (command.name ?? "").trim();
    const sameName = incomingName === prev.name;
    const sameDesc =
      command.description === undefined
      || command.description.trim() === (prev.description ?? "").trim();
    if (parsed.data.iat === prev.profileSignedAt && (!sameName || !sameDesc)) {
      return { ok: false, code: "OWNER_SIG_REPLAYED", error: "Stale bot:updated proof reuses pinned profileSignedAt." };
    }
  }

  const candidates = buildBotUpdatedPayloadCandidates({
    botId: command.botId,
    name: command.name ?? "",
    description: command.description,
    includeDescription: command.description !== undefined,
  });
  const envHash = parsed.success ? parsed.data.payloadHash : undefined;
  const matched = envHash
    ? candidates.find((c) => computeOwnerPayloadHashSync(c.payload) === envHash)
    : undefined;
  const expectedPayload = matched?.payload ?? candidates[0]!.payload;
  const verdict = store.verifyCommand({
    envelope: command.ownerAuth,
    expectedScope: "bot:bind",
    expectedPayload,
    requireMachineId: true,
    now: nowMs,
  });
  if (!verdict.ok) return { ok: false, code: verdict.code, error: verdict.error };

  const coversDescription = matched?.coversDescription ?? false;
  const nextCommand: BotUpdatedCommand = {
    ...command,
    ...(coversDescription ? {} : { description: prev?.description }),
    ...(prev?.discriminator !== undefined ? { discriminator: prev.discriminator } : {}),
  };
  return {
    ok: true,
    command: nextCommand,
    coversDescription,
    profileSignedAt: parsed.success ? parsed.data.iat : nowMs,
  };
}

function buildCtrlSigningInput(env: OwnerAuthEnvelope): string {
  return buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, {
    v: env.v,
    keyId: env.keyId,
    ownerUserId: env.ownerUserId,
    machineId: env.machineId || undefined,
    scope: env.scope,
    nonce: env.nonce,
    iat: env.iat,
    exp: env.exp,
    payloadHash: env.payloadHash,
    minRevocationRev: env.minRevocationRev,
  });
}

export function verifyDurableBotProfileProof(
  store: OwnerTrustStore,
  bot: {
    id: string;
    name: string;
    discriminator?: string;
    description?: string;
    seedMemoryMd?: string;
    profileOwnerAuth?: unknown;
  },
  nowMs: number,
): DurableBotProfileSyncOutcome {
  const status = store.getStatus();
  if (!status.pinned) return { kind: "unpinned" };
  if (!status.trust) {
    return { kind: "rejected", code: "OWNER_TRUST_CORRUPT", error: "Owner trust store is corrupt." };
  }
  const { trust } = status;
  const isAuthorized = store.isBotAuthorized(bot.id);
  const prev = store.getAuthorizedBotProfile(bot.id);
  const incomingName = bot.name.trim();
  const incomingDesc = bot.description ?? "";
  const nameMatches = Boolean(prev && prev.name === incomingName);
  const descMatches = Boolean(prev && (prev.description ?? "").trim() === incomingDesc.trim());

  if (bot.profileOwnerAuth === undefined || bot.profileOwnerAuth === null) {
    if (isAuthorized && prev && (!nameMatches || !descMatches)) {
      return { kind: "unsigned_drift" };
    }
    return { kind: "unchanged" };
  }

  const parsed = OwnerAuthEnvelopeSchema.safeParse(bot.profileOwnerAuth);
  if (!parsed.success || !parsed.data.pubKey || parsed.data.exp === undefined) {
    return isAuthorized && prev && nameMatches && descMatches
      ? { kind: "unchanged" }
      : { kind: "rejected", code: "OWNER_SIG_MALFORMED", error: "Malformed durable profileOwnerAuth envelope." };
  }
  const env = parsed.data;
  const envPubKey = env.pubKey!;
  const envExp = env.exp!;
  const prevSignedAt = prev?.profileSignedAt ?? 0;

  const deletedAt = store.getDeletedBotTombstone(bot.id);
  if (deletedAt !== undefined && env.iat <= deletedAt) {
    return {
      kind: "rejected",
      code: "OWNER_SIG_REPLAYED",
      error: "Durable profileOwnerAuth predates verified bot:delete tombstone.",
    };
  }

  if (isAuthorized && prev && nameMatches && descMatches && prevSignedAt > 0 && env.iat <= prevSignedAt) {
    return { kind: "unchanged" };
  }
  if (isAuthorized && prev && prevSignedAt > 0) {
    if (env.iat < prevSignedAt) {
      return {
        kind: "rejected",
        code: "OWNER_SIG_REPLAYED",
        error: "Durable profileOwnerAuth is older than pinned profileSignedAt.",
      };
    }
    if (env.iat === prevSignedAt) {
      return nameMatches
        ? { kind: "unsigned_drift" }
        : {
            kind: "rejected",
            code: "OWNER_SIG_REPLAYED",
            error: "Durable profileOwnerAuth reuses pinned profileSignedAt with modified name.",
          };
    }
  }

  if (env.machineId !== store.machineId) {
    return { kind: "rejected", code: "OWNER_MACHINE_MISMATCH", error: "Durable proof machineId mismatch." };
  }
  if (env.scope !== "bot:bind") {
    return { kind: "rejected", code: "OWNER_SCOPE_MISMATCH", error: "Durable proof scope must be bot:bind." };
  }
  if (env.ownerUserId !== trust.ownerUserId) {
    return { kind: "rejected", code: "OWNER_USER_MISMATCH", error: "Durable proof ownerUserId mismatch." };
  }
  if (envExp < env.iat || envExp - env.iat > OWNER_AUTH_EPHEMERAL_MAX_TTL_MS) {
    return { kind: "rejected", code: "OWNER_TTL_EXCEEDED", error: "Durable proof TTL bounds invalid." };
  }
  if (env.iat > nowMs + OWNER_AUTH_CLOCK_SKEW_MS) {
    return { kind: "rejected", code: "OWNER_CLOCK_SKEW", error: "Durable proof iat exceeds clock skew." };
  }
  if (!keyIdMatchesPubKey(envPubKey, env.keyId)) {
    return { kind: "rejected", code: "OWNER_KEY_ID_MISMATCH", error: "Durable proof keyId mismatch." };
  }

  let matched: { mode: "bot:added" | "bot:updated"; coversDescription: boolean } | null = null;
  if (isAuthorized) {
    for (const c of buildBotUpdatedPayloadCandidates({
      botId: bot.id,
      name: incomingName,
      description: incomingDesc,
    })) {
      if (computeOwnerPayloadHashSync(c.payload) === env.payloadHash) {
        matched = { mode: "bot:updated", coversDescription: c.coversDescription };
        break;
      }
    }
  }
  if (!matched) {
    for (const payload of buildBotAddedPayloadCandidates({
      botId: bot.id,
      name: incomingName,
      description: incomingDesc,
      ...(typeof bot.seedMemoryMd === "string" ? { seedMemoryMd: bot.seedMemoryMd } : {}),
    })) {
      if (computeOwnerPayloadHashSync(payload) === env.payloadHash) {
        matched = { mode: "bot:added", coversDescription: true };
        break;
      }
    }
  }
  if (!matched) {
    return { kind: "rejected", code: "OWNER_PAYLOAD_HASH_MISMATCH", error: "Durable proof payloadHash mismatch." };
  }

  const sigVerdict = store.verifyEnvelopeSignature(
    env,
    trust,
    "bot:bind",
    buildCtrlSigningInput(env),
    nowMs,
    { certCheckTimeMs: env.iat },
  );
  if (!sigVerdict.ok) {
    return { kind: "rejected", code: sigVerdict.code, error: sigVerdict.error };
  }

  const effectiveDesc = matched.coversDescription ? incomingDesc.trim() : prev?.description;
  store.recordAuthorizedBot(bot.id, {
    name: incomingName,
    ...(matched.coversDescription ? { description: effectiveDesc ?? "" } : {}),
    ...(bot.discriminator ? { discriminator: bot.discriminator } : {}),
    profileSignedAt: env.iat,
  });

  return {
    kind: "applied",
    mode: matched.mode,
    coversDescription: matched.coversDescription,
    profileSignedAt: env.iat,
    name: incomingName,
    description: effectiveDesc,
  };
}

import { z } from "zod";

export const PII_REDACTIONS_EMBED_KIND = "pii_redactions" as const;
export const PII_REDACTIONS_MAX_SPANS = 32;
export const PII_REDACTIONS_MAX_FILTER_ID_LENGTH = 128;
export const PII_REDACTIONS_MAX_FILTER_NAME_LENGTH = 64;
export const PII_ATTACHMENT_MAX_BYTES = 64 * 1024;
export const PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES = 64 * 1024;
export const PII_ATTACHMENT_MAX_FILTERS = 32;
export const PII_ATTACHMENT_FILTERS_HEADER = "x-alook-pii-filters" as const;
export const PII_ATTACHMENT_FILTERED_HEADER = "x-alook-pii-filtered" as const;
const PII_ATTACHMENT_FILTERS_HEADER_MAX_BYTES = 16 * 1024;

const filterIdSchema = z.string().trim().min(1).max(PII_REDACTIONS_MAX_FILTER_ID_LENGTH);
const filterNameSchema = z.string().trim().min(1).max(PII_REDACTIONS_MAX_FILTER_NAME_LENGTH);

export const PiiAttachmentFilterSchema = z.strictObject({
  filterId: filterIdSchema,
  filterName: filterNameSchema,
});
export type PiiAttachmentFilter = z.infer<typeof PiiAttachmentFilterSchema>;

export const PiiAttachmentFiltersSchema = z
  .array(PiiAttachmentFilterSchema)
  .min(1)
  .max(PII_ATTACHMENT_MAX_FILTERS)
  .transform((filters) => {
    const seen = new Set<string>();
    const deduped: PiiAttachmentFilter[] = [];
    for (const filter of filters) {
      if (seen.has(filter.filterId)) continue;
      seen.add(filter.filterId);
      deduped.push(filter);
    }
    return deduped;
  });

export const PiiRedactionSpanSchema = z
  .strictObject({
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    filterId: filterIdSchema.optional(),
    filterName: filterNameSchema.optional(),
  })
  .refine((span) => span.start < span.end, {
    error: "PII redaction span start must be less than end",
  });
export type PiiRedactionSpan = z.infer<typeof PiiRedactionSpanSchema>;

export const PiiRedactionInputSpanSchema = z
  .strictObject({
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    filterId: filterIdSchema,
    filterName: filterNameSchema,
  })
  .refine((span) => span.start < span.end, {
    error: "PII redaction span start must be less than end",
  });
export type PiiRedactionInputSpan = z.infer<typeof PiiRedactionInputSpanSchema>;

function addOrderIssues(
  spans: readonly Pick<PiiRedactionSpan, "start" | "end">[],
  ctx: z.RefinementCtx,
  pathPrefix: (string | number)[],
): void {
  for (let i = 1; i < spans.length; i += 1) {
    if (spans[i]!.start < spans[i - 1]!.end) {
      ctx.addIssue({
        code: "custom",
        path: [...pathPrefix, i],
        message: "PII redaction spans must be sorted and non-overlapping",
      });
      break;
    }
  }
}

export const PiiRedactionSpansInputSchema = z
  .array(PiiRedactionInputSpanSchema)
  .min(1)
  .max(PII_REDACTIONS_MAX_SPANS)
  .superRefine((spans, ctx) => addOrderIssues(spans, ctx, []));

export const PiiRedactionsEmbedSchema = z
  .strictObject({
    kind: z.literal(PII_REDACTIONS_EMBED_KIND),
    spans: z.array(PiiRedactionSpanSchema).min(1).max(PII_REDACTIONS_MAX_SPANS),
  })
  .superRefine((embed, ctx) => addOrderIssues(embed.spans, ctx, ["spans"]));
export type PiiRedactionsEmbed = z.infer<typeof PiiRedactionsEmbedSchema>;

export function validatePiiRedactionSpansForContent(
  spans: readonly Pick<PiiRedactionSpan, "start" | "end">[],
  contentLength: number,
): boolean {
  if (spans.length === 0 || spans.length > PII_REDACTIONS_MAX_SPANS) return false;
  let prevEnd = 0;
  for (const span of spans) {
    if (
      !Number.isInteger(span.start)
      || !Number.isInteger(span.end)
      || span.start < prevEnd
      || span.start >= span.end
      || span.end > contentLength
    ) {
      return false;
    }
    prevEnd = span.end;
  }
  return true;
}

export function buildPiiRedactionsEmbed(
  spans: readonly PiiRedactionInputSpan[],
  contentLength: number,
): PiiRedactionsEmbed {
  const parsed = PiiRedactionSpansInputSchema.parse(spans);
  if (!validatePiiRedactionSpansForContent(parsed, contentLength)) {
    throw new Error("PII redaction spans out of content bounds");
  }
  return PiiRedactionsEmbedSchema.parse({
    kind: PII_REDACTIONS_EMBED_KIND,
    spans: parsed,
  });
}

function isPiiRedactionsCandidate(item: unknown): item is Record<string, unknown> {
  return (
    Boolean(item)
    && typeof item === "object"
    && !Array.isArray(item)
    && (item as { kind?: unknown }).kind === PII_REDACTIONS_EMBED_KIND
  );
}

export function hasPiiRedactionsEmbed(embeds: readonly unknown[] | undefined): boolean {
  if (!embeds || embeds.length === 0) return false;
  return embeds.some(isPiiRedactionsCandidate);
}

export function extractPiiRedactionsFromEmbeds(
  embeds: readonly unknown[] | undefined,
): { redactions: PiiRedactionsEmbed | undefined; otherEmbeds: unknown[] } {
  if (!embeds || embeds.length === 0) {
    return { redactions: undefined, otherEmbeds: [] };
  }
  let redactions: PiiRedactionsEmbed | undefined;
  const otherEmbeds: unknown[] = [];
  for (const item of embeds) {
    if (!redactions && isPiiRedactionsCandidate(item)) {
      const parsed = PiiRedactionsEmbedSchema.safeParse(item);
      if (parsed.success) {
        redactions = parsed.data;
        continue;
      }
    }
    otherEmbeds.push(item);
  }
  return { redactions, otherEmbeds };
}

export function stripPiiRedactionFilterMetadataFromEmbeds(
  embeds: readonly unknown[] | undefined,
): unknown[] | undefined {
  if (!embeds || embeds.length === 0 || !hasPiiRedactionsEmbed(embeds)) {
    return embeds as unknown[] | undefined;
  }
  const next: unknown[] = [];
  for (const item of embeds) {
    if (!isPiiRedactionsCandidate(item)) {
      next.push(item);
      continue;
    }
    const parsed = PiiRedactionsEmbedSchema.safeParse(item);
    if (!parsed.success) {
      continue;
    }
    next.push({
      kind: PII_REDACTIONS_EMBED_KIND,
      spans: parsed.data.spans.map(({ start, end }) => ({ start, end })),
    });
  }
  return next;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

function base64UrlToBytes(raw: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(raw)) return null;
  const padded = raw.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (raw.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function encodePiiAttachmentFiltersHeader(filters: readonly PiiAttachmentFilter[]): string {
  const parsed = PiiAttachmentFiltersSchema.parse(filters);
  const encoded = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(parsed)));
  if (encoded.length > PII_ATTACHMENT_FILTERS_HEADER_MAX_BYTES) {
    throw new Error("PII attachment filters header exceeds size limit");
  }
  return encoded;
}

export function decodePiiAttachmentFiltersHeader(
  rawHeader: string | null | undefined,
): { ok: true; filters: PiiAttachmentFilter[] } | { ok: false } {
  if (typeof rawHeader !== "string") return { ok: false };
  const trimmed = rawHeader.trim();
  if (trimmed.length === 0 || trimmed.length > PII_ATTACHMENT_FILTERS_HEADER_MAX_BYTES) {
    return { ok: false };
  }
  const bytes = base64UrlToBytes(trimmed);
  if (!bytes) return { ok: false };
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return { ok: false };
  }
  const parsed = PiiAttachmentFiltersSchema.safeParse(decoded);
  if (!parsed.success) return { ok: false };
  return { ok: true, filters: parsed.data };
}

export function serializePiiAttachmentFilters(filters: readonly PiiAttachmentFilter[]): string {
  return JSON.stringify(PiiAttachmentFiltersSchema.parse(filters));
}

export function parsePiiAttachmentFiltersJson(
  raw: string | null | undefined,
): PiiAttachmentFilter[] | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const parsed = PiiAttachmentFiltersSchema.safeParse(parsedJson);
  return parsed.success ? parsed.data : undefined;
}

export function hasPiiAttachmentMetadata(
  attachments: readonly { piiFilters?: unknown; piiBotId?: unknown }[] | undefined,
): boolean {
  if (!attachments || attachments.length === 0) return false;
  return attachments.some((attachment) => (
    (attachment.piiFilters !== undefined && (!Array.isArray(attachment.piiFilters) || attachment.piiFilters.length > 0))
    || attachment.piiBotId !== undefined
  ));
}

export function stripPiiFilterMetadataFromAttachment<
  T extends { piiFiltered?: true; piiFilters?: unknown; piiBotId?: unknown },
>(attachment: T): T {
  if (attachment.piiFilters === undefined && attachment.piiBotId === undefined) {
    return attachment;
  }
  const { piiFilters: _filters, piiBotId: _botId, ...rest } = attachment;
  return rest as T;
}

export function stripPiiFilterMetadataFromAttachments<
  T extends { piiFiltered?: true; piiFilters?: unknown; piiBotId?: unknown },
>(attachments: readonly T[] | undefined): T[] | undefined {
  if (!attachments || attachments.length === 0 || !hasPiiAttachmentMetadata(attachments)) {
    return attachments as T[] | undefined;
  }
  return attachments.map(stripPiiFilterMetadataFromAttachment);
}

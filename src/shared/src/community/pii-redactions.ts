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

export const PiiRedactionSpansInputSchema = z
  .array(PiiRedactionInputSpanSchema)
  .min(1)
  .max(PII_REDACTIONS_MAX_SPANS)
  .superRefine((spans, ctx) => {
    for (let i = 1; i < spans.length; i += 1) {
      if (spans[i]!.start < spans[i - 1]!.end) {
        ctx.addIssue({
          code: "custom",
          path: [i],
          message: "PII redaction spans must be sorted and non-overlapping",
        });
        break;
      }
    }
  });

export function validatePiiRedactionSpansForContent(
  spans: readonly { start: number; end: number }[],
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

export function stripPiiRedactionEmbeds(
  embeds: readonly unknown[] | undefined,
): unknown[] | undefined {
  if (!embeds || embeds.length === 0 || !hasPiiRedactionsEmbed(embeds)) {
    return embeds as unknown[] | undefined;
  }
  const next = embeds.filter((item) => !isPiiRedactionsCandidate(item));
  return next.length > 0 ? next : undefined;
}

export function stripAllPiiFlagsFromAttachment<
  T extends { piiFiltered?: true; piiFilters?: unknown; piiBotId?: unknown },
>(attachment: T): T {
  if (
    attachment.piiFiltered === undefined
    && attachment.piiFilters === undefined
    && attachment.piiBotId === undefined
  ) {
    return attachment;
  }
  const { piiFiltered: _filtered, piiFilters: _filters, piiBotId: _botId, ...rest } = attachment;
  return rest as T;
}

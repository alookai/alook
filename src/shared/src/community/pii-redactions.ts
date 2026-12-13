import { z } from "zod";

export const PII_REDACTIONS_EMBED_KIND = "pii_redactions" as const;
export const PII_REDACTIONS_MAX_SPANS = 32;
export const PII_REDACTIONS_MAX_FILTER_ID_LENGTH = 128;
export const PII_REDACTIONS_MAX_FILTER_NAME_LENGTH = 64;

const filterIdSchema = z.string().trim().min(1).max(PII_REDACTIONS_MAX_FILTER_ID_LENGTH);
const filterNameSchema = z.string().trim().min(1).max(PII_REDACTIONS_MAX_FILTER_NAME_LENGTH);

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

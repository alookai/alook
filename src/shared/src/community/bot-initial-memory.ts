import { z } from "zod";

export const BOT_INITIAL_MEMORY_MAX_BYTES = 16_384;

let utf8Encoder: { encode(input?: string): Uint8Array } | undefined;

function utf8ByteLength(value: string): number {
  utf8Encoder ??= new TextEncoder();
  return utf8Encoder.encode(value).byteLength;
}

export const BotInitialMemorySchema = z
  .string()
  .refine((value) => value.trim().length > 0, {
    error: "memoryMd must not be blank",
  })
  .refine((value) => !value.includes("\0"), {
    error: "memoryMd must not contain NUL bytes",
  })
  .refine(
    (value) => utf8ByteLength(value) <= BOT_INITIAL_MEMORY_MAX_BYTES,
    {
      error: `memoryMd must be <= ${BOT_INITIAL_MEMORY_MAX_BYTES} UTF-8 bytes`,
    },
  );

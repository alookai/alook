import { z } from "zod";
import { utf8ByteLength } from "../lib/utf8";

export const BOT_INITIAL_MEMORY_MAX_BYTES = 16_384;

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

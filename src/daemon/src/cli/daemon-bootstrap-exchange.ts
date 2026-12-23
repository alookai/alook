export const MAX_CREDENTIAL_STDIN_BYTES = 16 * 1024;

export type StdinCredentialPayload = {
  type: "machine-key";
  machineKey: string;
};

export function parseStdinCredentialPayload(raw: string): StdinCredentialPayload {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("empty credential payload on stdin");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("invalid JSON credential payload on stdin");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("credential payload on stdin must be a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  if (record.type === "machine-key") {
    const machineKey = typeof record.machineKey === "string" ? record.machineKey.trim() : "";
    if (!machineKey.startsWith("cmk_") && !machineKey.startsWith("cmt_")) {
      throw new Error("stdin machine-key payload must provide a valid cmk_ or cmt_ key");
    }
    return { type: "machine-key", machineKey };
  }
  throw new Error("unsupported stdin credential payload type");
}

export async function readCredentialFromStdin(
  input: NodeJS.ReadableStream = process.stdin,
  maxBytes: number = MAX_CREDENTIAL_STDIN_BYTES,
): Promise<StdinCredentialPayload> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of input) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new Error(`stdin credential payload exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return parseStdinCredentialPayload(Buffer.concat(chunks).toString("utf8"));
}

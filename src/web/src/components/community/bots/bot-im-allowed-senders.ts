import { BOT_IM_MAX_ALLOWED_SENDERS, BOT_IM_SENDER_ID_MAX_LENGTH } from "@ameyateams/shared"

export function parseAllowedSendersInput(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[\n,]+/)
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  ]
}

export const countAllowedSenders = (raw: string) => parseAllowedSendersInput(raw).length

export function overlongAllowedSender(raw: string): string | undefined {
  return parseAllowedSendersInput(raw).find((entry) => entry.length > BOT_IM_SENDER_ID_MAX_LENGTH)
}

export function allowedSendersInputInvalid(raw: string): boolean {
  return countAllowedSenders(raw) > BOT_IM_MAX_ALLOWED_SENDERS || overlongAllowedSender(raw) !== undefined
}

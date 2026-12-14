import { Resend } from "resend"
import {
  subscribeResendNewsletterWithClient,
  syncResendSignupContactWithClient,
  type NewsletterSubscribeOutcome,
  type ResendContactsClient,
} from "@alook/shared/resend-contacts"

const createResendClient = (apiKey: string): ResendContactsClient =>
  new Resend(apiKey) as unknown as ResendContactsClient

export async function syncResendSignupContact(
  env: { RESEND_API_KEY?: string },
  user: { email: string; name: string },
): Promise<void> {
  return syncResendSignupContactWithClient(env, user, createResendClient)
}

export async function subscribeResendNewsletter(
  env: { RESEND_API_KEY?: string },
  email: string,
): Promise<NewsletterSubscribeOutcome> {
  return subscribeResendNewsletterWithClient(env, email, createResendClient)
}

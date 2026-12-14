import { Resend } from "resend"
import {
  BLOG_NEWSLETTER_SEGMENT_ID,
  subscribeResendNewsletterWithClient,
  syncResendSignupContactWithClient,
  unsubscribeResendContactWithClient,
  type NewsletterSubscribeOutcome,
  type ResendContactsClient,
} from "@alook/shared/resend-contacts"

export { BLOG_NEWSLETTER_SEGMENT_ID, type NewsletterSubscribeOutcome }

const createResendClient = (apiKey: string): ResendContactsClient =>
  new Resend(apiKey) as unknown as ResendContactsClient

export async function syncResendSignupContact(
  env: Env,
  user: { email: string; name: string },
): Promise<void> {
  return syncResendSignupContactWithClient(env, user, createResendClient)
}

export async function unsubscribeResendContact(env: Env, email: string): Promise<void> {
  return unsubscribeResendContactWithClient(env, email, createResendClient)
}

export async function subscribeResendNewsletter(
  env: Env,
  email: string,
): Promise<NewsletterSubscribeOutcome> {
  return subscribeResendNewsletterWithClient(env, email, createResendClient)
}

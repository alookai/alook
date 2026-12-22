import type { z } from "zod";
import type {
  BotEmailProvider,
  EmailConnectRequestSchema,
  EmailConnectResultSchema,
  EmailMessageDetail,
  MailAccountsResponseSchema,
  MailDraftCreateRequestSchema,
  MailDraftCreateResponse,
  MailMessagesQuery,
  MailMessagesResponse,
  MailSendRequestSchema,
  MailSendResponse,
} from "../contracts/email-trigger-contract";
import type { ExternalSendResponse } from "../contracts/im-contract";

export type EmailConnectRequest = z.input<typeof EmailConnectRequestSchema>;
export type EmailConnectResult = z.infer<typeof EmailConnectResultSchema>;
export type MailAccountsResponse = z.infer<typeof MailAccountsResponseSchema>;
export type MailDraftCreateRequest = z.input<typeof MailDraftCreateRequestSchema>;
export type MailSendRequest = z.input<typeof MailSendRequestSchema>;

export type ExternalReplySendResponse =
  | ExternalSendResponse
  | (Extract<MailSendResponse, { state: "sent" }> & {
      externalRef?: string;
      platform?: BotEmailProvider;
      attachmentCount?: number;
      pii?: ExternalSendResponse["pii"];
    })
  | (Extract<MailSendResponse, { state: "approval_pending" }> & {
      externalRef?: string;
      platform?: BotEmailProvider;
      pii?: ExternalSendResponse["pii"];
    });

export interface MailServerApi {
  mailAccounts?(): Promise<MailAccountsResponse>;
  mailList?(req: MailMessagesQuery): Promise<MailMessagesResponse>;
  mailRead?(req: { mailRef: string }): Promise<EmailMessageDetail>;
  mailDraft?(req: MailDraftCreateRequest): Promise<MailDraftCreateResponse>;
  mailSend?(req: MailSendRequest): Promise<MailSendResponse>;
}

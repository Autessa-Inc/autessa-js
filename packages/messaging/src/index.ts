import {
  type AutessaClient,
  type ClientLike,
  type InvokeAgentToolOptions,
  invokeAgentTool,
  resolveClient,
  type SendEmailInput,
  type SendSmsInput,
} from '@autessa/core';

export type { SendSmsInput, SendEmailInput } from '@autessa/core';

/** What the message tools return. The exact fields depend on your company's message tools. */
export type SendResult = Record<string, unknown>;

/**
 * Send SMS and email through your company's message tools (the numbers and senders you
 * already set up in Autessa).
 *
 *   const messaging = new Messaging();
 *   await messaging.sendSms({ to: '+15555550123', body: 'Your order shipped.' });
 */
export class Messaging {
  readonly client: AutessaClient;

  constructor(client?: ClientLike) {
    this.client = resolveClient(client, 'messaging');
  }

  /** Sends a text message. `from` defaults to your company's default number. */
  sendSms(req: SendSmsInput, options: InvokeAgentToolOptions = {}): Promise<SendResult> {
    return invokeAgentTool<SendResult>(this.client, 'send_sms', { ...req }, options);
  }

  /** Sends an email. Set `html: true` when `body` is HTML. */
  sendEmail(req: SendEmailInput, options: InvokeAgentToolOptions = {}): Promise<SendResult> {
    return invokeAgentTool<SendResult>(this.client, 'send_email', { ...req }, options);
  }
}

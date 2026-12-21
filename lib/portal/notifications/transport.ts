/**
 * Email transport for portal notifications (Generalized Email Notifications).
 *
 * The portal had no outbound email transport before this module: invite and password links are
 * handed to users out of band, and the public contact form opens mailto:. This defines a small
 * typed transport interface plus:
 *   - ResendTransport: Resend HTTP API, used when RESEND_API_KEY and EMAIL_FROM are both set.
 *   - UnconfiguredTransport: graceful no-op that logs once per send and never throws.
 * Tests inject a mock transport with setEmailTransportOverride.
 */

export type EmailMessage = {
  to: string;
  subject: string;
  text: string;
  html: string;
};

export type EmailSendResult =
  | { ok: true; id: string | null }
  | { ok: false; skipped: boolean; error: string };

export interface EmailTransport {
  readonly name: string;
  /** True when the transport can actually deliver mail. */
  readonly configured: boolean;
  send(message: EmailMessage): Promise<EmailSendResult>;
}

export type EmailTransportEnv = {
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  EMAIL_REPLY_TO?: string;
};

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export const RESEND_ENDPOINT = "https://api.resend.com/emails";

export class ResendTransport implements EmailTransport {
  readonly name = "resend";
  readonly configured = true;

  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly replyTo: string | null = null,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init)
  ) {}

  async send(message: EmailMessage): Promise<EmailSendResult> {
    try {
      const body: Record<string, unknown> = {
        from: this.from,
        to: [message.to],
        subject: message.subject,
        text: message.text,
        html: message.html,
      };
      if (this.replyTo) body.reply_to = this.replyTo;
      const response = await this.fetchImpl(RESEND_ENDPOINT, {
        method: "POST",
        headers: {
          authorization: "Bearer " + this.apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        return { ok: false, skipped: false, error: "resend_http_" + response.status };
      }
      let id: string | null = null;
      try {
        const parsed = (await response.json()) as { id?: unknown };
        if (typeof parsed?.id === "string") id = parsed.id;
      } catch {
        id = null;
      }
      return { ok: true, id };
    } catch (error) {
      return { ok: false, skipped: false, error: error instanceof Error ? error.name : "resend_error" };
    }
  }
}

export class UnconfiguredTransport implements EmailTransport {
  readonly name = "unconfigured";
  readonly configured = false;

  constructor(private readonly reason: string = "email_not_configured") {}

  async send(_message: EmailMessage): Promise<EmailSendResult> {
    return { ok: false, skipped: true, error: this.reason };
  }
}

let override: EmailTransport | null = null;

/** Test hook: force a transport (e.g. a mock). Pass null to restore env-based selection. */
export function setEmailTransportOverride(transport: EmailTransport | null): void {
  override = transport;
}

export function resolveEmailTransport(env: EmailTransportEnv | null | undefined): EmailTransport {
  if (override) return override;
  const apiKey = env?.RESEND_API_KEY?.trim() ?? "";
  const from = env?.EMAIL_FROM?.trim() ?? "";
  if (!apiKey) return new UnconfiguredTransport("email_not_configured");
  if (!from) return new UnconfiguredTransport("email_from_missing");
  const replyTo = env?.EMAIL_REPLY_TO?.trim() || null;
  return new ResendTransport(apiKey, from, replyTo);
}

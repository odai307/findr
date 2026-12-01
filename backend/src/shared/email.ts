import type { FastifyBaseLogger } from 'fastify';

/**
 * Sending email (verification, password reset, invites). With RESEND_API_KEY set, mail goes out
 * through Resend (free tier: 100 emails a day). Without it, the email is written to the server
 * log instead, which is enough to try everything locally: copy the link from the terminal.
 */

export interface Email {
  to: string;
  subject: string;
  text: string;
}

export type SendEmail = (email: Email) => Promise<void>;

export function createEmailSender(opts: {
  resendApiKey?: string;
  from: string;
  log: FastifyBaseLogger;
  fetchImpl?: typeof fetch;
}): SendEmail {
  if (!opts.resendApiKey) {
    return async (email) => {
      opts.log.info(
        { to: email.to, subject: email.subject },
        `Email not sent (no RESEND_API_KEY). Contents:\n${email.text}`,
      );
    };
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  return async (email) => {
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${opts.resendApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: opts.from,
        to: [email.to],
        subject: email.subject,
        text: email.text,
      }),
    });
    if (!res.ok) {
      opts.log.error({ status: res.status, to: email.to }, 'Sending email failed');
      throw new Error('Sending email failed');
    }
  };
}

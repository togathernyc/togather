/**
 * SMS fan-out limits shared by the Convex backend and the mobile app.
 *
 * Every Twilio send is billed per message (and per 160-char segment), and a
 * single "Select all" event invite once texted 100+ people in one go
 * (Nov 10–11, 2026). Any one action that texts many people is therefore
 * capped: event invites / re-invites, event text blasts, scheduling request
 * fan-outs and reminders, and role-removal notices. One-to-one transactional
 * texts (OTP, landing-page auto-reply, a single re-send) are not affected.
 *
 * Over the cap, client-facing mutations refuse with an error naming the
 * limit; background fan-outs skip the SMS leg entirely (push / inbox still
 * go out). Nothing is ever silently truncated to the first N recipients.
 */
export const MAX_SMS_BLAST_RECIPIENTS = 50;

/** User-facing copy for a refused send, shared so UI and API say the same thing. */
export function smsBlastLimitMessage(count: number): string {
  return `Text messages can go to at most ${MAX_SMS_BLAST_RECIPIENTS} people at a time (this would text ${count}). Pick ${MAX_SMS_BLAST_RECIPIENTS} or fewer and send again.`;
}

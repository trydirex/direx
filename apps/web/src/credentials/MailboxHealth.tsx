// SPDX-License-Identifier: AGPL-3.0-only
// A Mailbox's last seven days on its card: what it sent and what came back, as counts. A bounce or a
// request to stop is counted when it arrives and can concern an email sent earlier, so it isn't a
// share of the week's sends. Mail providers send a mailbox no spam reports, so unsubscribes and
// opt-out replies stand in.
import { useQuery } from "@tanstack/react-query";
import { healthQuery, type MailboxHealth as Health } from "./actions";

/**
 * The line for the card, or null for a week with nothing in it. A week with no sends still shows what
 * came back, such as bounces of older emails to a paused Mailbox.
 */
export function healthLine(h: Health): string | null {
  if (h.sent + h.hardBounces + h.unsubscribes + h.optOutReplies + h.providerAbuse + h.providerLimits === 0) return null;
  const parts = [`${h.sent} sent`, `${h.hardBounces} bounced`, `${h.unsubscribes + h.optOutReplies} asked to stop`];
  if (h.providerAbuse > 0) parts.push(`${h.providerAbuse} refused by the provider as spam`);
  else if (h.providerLimits > 0) parts.push(`${h.providerLimits} over the provider's limit`);
  return `Last ${h.days} days: ${parts.join(", ")}.`;
}

export function MailboxHealth(p: { workspaceId: string; credentialId: string }) {
  const query = useQuery(healthQuery(p.workspaceId, p.credentialId));
  // Nothing waits on this line, so a failed read shows nothing rather than an error.
  const line = query.isSuccess ? healthLine(query.data) : null;
  return line ? <p>{line}</p> : null;
}

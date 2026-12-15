// SPDX-License-Identifier: AGPL-3.0-only
// A Mailbox's last seven days on its card: what it sent and what came back, as counts and shares.
// Mail providers send a mailbox no spam reports, so unsubscribes and opt-out replies stand in.
import { useQuery } from "@tanstack/react-query";
import { healthQuery, type MailboxHealth as Health } from "./actions";

const share = (n: number, of: number) => `${((n / of) * 100).toFixed(1)}%`;

/** The line for the card, or null before anything was sent. */
export function healthLine(h: Health): string | null {
  if (h.sent === 0) return null;
  const parts = [`${h.sent} sent`, `${share(h.hardBounces, h.sent)} bounced`, `${share(h.unsubscribes + h.optOutReplies, h.sent)} asked to stop`];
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

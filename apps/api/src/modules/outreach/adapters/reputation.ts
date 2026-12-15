// SPDX-License-Identifier: AGPL-3.0-only
// Every SQL statement of a Mailbox's daily reputation counts. Each count is added in the caller's
// transaction, the one that records the event, so an event recorded once is counted once.
// Each count locks the Mailbox's credentials row before its count row, as a pause or ramp write
// would, so two transactions on the same Mailbox take the two rows in one order and can't deadlock.
// A caller that also writes suppressions locks the Mailbox first, with lockMailbox, for the same reason.
import { actions } from "@direx/db/schema";
import { reputationSignals } from "@direx/db/schema-outreach";
import { and, eq, gte, sql } from "drizzle-orm";
import type { OutreachTx } from "./repo";

export type SignalKind = "sent" | "hardBounces" | "unsubscribes" | "optOutReplies" | "providerLimits" | "providerAbuse" | "pauses";
export type Signals = Record<SignalKind, number>;

const COLUMNS = {
  sent: reputationSignals.sent,
  hardBounces: reputationSignals.hardBounces,
  unsubscribes: reputationSignals.unsubscribes,
  optOutReplies: reputationSignals.optOutReplies,
  providerLimits: reputationSignals.providerLimits,
  providerAbuse: reputationSignals.providerAbuse,
  pauses: reputationSignals.pauses,
} as const;

/** The UTC day an event falls on. */
export const dayOf = (at: Date) => at.toISOString().slice(0, 10);

/** Adds one to the Mailbox's count of this kind for the day of `at`. Its Workspace is the Mailbox's own. */
export async function countSignal(tx: OutreachTx, credentialId: string, kind: SignalKind, at: Date): Promise<void> {
  const column = COLUMNS[kind];
  await tx.execute(sql`
    insert into ${reputationSignals} (workspace_id, credential_id, day, ${sql.identifier(column.name)})
    select c.workspace_id, c.id, ${dayOf(at)}::date, 1 from credentials c where c.id = ${credentialId} for no key update of c
    on conflict (workspace_id, credential_id, day) do update set ${sql.identifier(column.name)} = ${reputationSignals}.${sql.identifier(column.name)} + 1`);
}

/**
 * Locks the Mailbox's credentials row as countSignal does. Taken before any suppression is written, so
 * an unsubscribe, an opt-out and a bounce notice on one Mailbox wait for each other rather than
 * deadlock on the Mailbox and an address.
 */
export async function lockMailbox(tx: OutreachTx, credentialId: string): Promise<void> {
  await tx.execute(sql`select 1 from credentials where id = ${credentialId} for no key update`);
}

/** The Mailbox's counts added up from `fromDay` on, zero for a Mailbox with none. */
export async function signalsSince(tx: OutreachTx, credentialId: string, fromDay: string): Promise<Signals> {
  const sum = (c: (typeof COLUMNS)[SignalKind]) => sql<number>`coalesce(sum(${c}), 0)::int`;
  const [row] = await tx
    .select(Object.fromEntries(Object.entries(COLUMNS).map(([k, c]) => [k, sum(c)])) as Record<SignalKind, ReturnType<typeof sum>>)
    .from(reputationSignals)
    .where(and(eq(reputationSignals.credentialId, credentialId), gte(reputationSignals.day, fromDay)));
  return row as Signals;
}

/** The Mailbox an Action's email went from, null for one with none. */
export async function sendingMailbox(tx: OutreachTx, actionId: string): Promise<string | null> {
  const [row] = await tx.select({ credentialId: actions.credentialId }).from(actions).where(eq(actions.id, actionId));
  return row?.credentialId ?? null;
}

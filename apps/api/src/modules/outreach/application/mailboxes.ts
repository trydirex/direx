// SPDX-License-Identifier: AGPL-3.0-only
// A Mailbox's pause and ramp. Too many of its emails bouncing for good stops it, so does its provider
// refusing an email as abuse, and so can a person; only a person's resume starts it again, and what
// the pause held then goes through every check again. A new Mailbox's ramp grows after clean days
// and halves on any of those warnings, a person's pause aside.
import type { Ledger } from "../../ledger";
import { MAILBOX_PROBE, PLACEMENT_EFFECTS } from "../../plugins";
import { clearPause, establishRamp, halveRampOf, latestSends, lockRamp, pauseOf, pausedMailboxes, rampLine, rampOf, setPause, setRamp } from "../adapters/pauses";
import { countSignal, dayOf, signalsSince, type Signals } from "../adapters/reputation";
import { inWorkspace, type OutreachTx } from "../adapters/repo";
import { RAMP_FLOOR, sweepRamp } from "../domain/ramp";
import { PAUSE_WINDOW, shouldPause } from "../domain/sending";

export const MAILBOX_PAUSED = "mailbox_paused";
/** The days a Mailbox's health line adds up. */
export const HEALTH_DAYS = 7;

/** Whether sends from this Mailbox are paused. */
export const mailboxPaused = async (tx: OutreachTx, credentialId: string | null): Promise<boolean> => Boolean(credentialId && (await pauseOf(tx, credentialId))?.pausedAt);

/** Called after a bounce is recorded: pauses the Mailbox when its sends since its last resume have bounced too much. */
export async function pauseOnBounces(tx: OutreachTx, credentialId: string, at: Date): Promise<void> {
  const state = await pauseOf(tx, credentialId);
  if (!state || state.pausedAt) return;
  if (!shouldPause(await latestSends(tx, credentialId, state.resumedAt, PAUSE_WINDOW))) return;
  const paused = await setPause(tx, credentialId, { reason: "bounces", by: null, at, resumedAt: state.resumedAt });
  await halveRampOf(tx, credentialId, at);
  if (paused) await countSignal(tx, credentialId, "pauses", at);
}

// Every effect that sends an email from a Mailbox.
const MAIL_EFFECTS: ReadonlySet<string> = new Set(["email.send", MAILBOX_PROBE, ...PLACEMENT_EFFECTS]);
export const isMailboxMailEffect = (capability: string): boolean => MAIL_EFFECTS.has(capability.slice(capability.lastIndexOf("/") + 1));

/**
 * The ledger's hook: a provider refusing a Mailbox's email as abuse pauses the Mailbox, in the same
 * transaction, however the email was approved. A sending limit only moves mail to a later day, so it
 * pauses nothing. Other effects pass through.
 */
export const pauseOnProviderAbuse =
  (deps: { now: () => Date }) =>
  async (rawTx: unknown, action: { capability: string; credentialId: string | null }, limit: "sending_limit" | "abuse"): Promise<void> => {
    if (limit !== "abuse" || !action.credentialId || !isMailboxMailEffect(action.capability)) return;
    const tx = rawTx as OutreachTx;
    const at = deps.now();
    const paused = await setPause(tx, action.credentialId, { reason: "provider_abuse", by: null, at });
    await halveRampOf(tx, action.credentialId, at);
    await countSignal(tx, action.credentialId, "providerAbuse", at);
    if (paused) await countSignal(tx, action.credentialId, "pauses", at);
  };

/** The ledger's hook: a provider saying a Mailbox's email is over its sending limit halves the Mailbox's ramp. */
export const slowOnSendingLimit =
  (deps: { now: () => Date }) =>
  async (rawTx: unknown, action: { capability: string; credentialId: string | null }, limit: "sending_limit" | "abuse"): Promise<void> => {
    if (limit !== "sending_limit" || !action.credentialId || !isMailboxMailEffect(action.capability)) return;
    const at = deps.now();
    await halveRampOf(rawTx as OutreachTx, action.credentialId, at);
    await countSignal(rawTx as OutreachTx, action.credentialId, "providerLimits", at);
  };

/**
 * The ledger's hook: an email that went from a Mailbox counts as sent, on the day it went. Probes and
 * placement mail don't. That day is the start of the attempt that sent it, not when a reconcile or a
 * person confirmed it, which can be a day later.
 */
export const countMailboxSend =
  (deps: { now: () => Date }) =>
  async (rawTx: unknown, action: { capability: string; credentialId: string | null; dispatchStartedAt: Date | null }): Promise<void> => {
    if (action.credentialId && action.capability.endsWith("/email.send")) await countSignal(rawTx as OutreachTx, action.credentialId, "sent", action.dispatchStartedAt ?? deps.now());
  };

/** The nightly sweep: each Mailbox on a ramp grows a step after clean days, or starts them again after a bounce. */
export async function sweepRamps(mailboxes: readonly { workspaceId: string; credentialId: string }[], now: Date): Promise<void> {
  for (const m of mailboxes) {
    await inWorkspace(m.workspaceId, async (tx) => {
      // Read the ramp and its counts after any warning holding the row has committed.
      if (!await lockRamp(tx, m.credentialId)) return;
      const state = await rampOf(tx, m.credentialId);
      if (!state) return;
      const next = sweepRamp(state, now);
      if (next.restart) await setRamp(tx, m.credentialId, next.ramp, now);
    });
  }
}

export function createMailboxPauses(deps: { ledger: () => Pick<Ledger, "resumeMailboxPaused">; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());
  return {
    paused: (workspaceId: string) => inWorkspace(workspaceId, pausedMailboxes),

    /** What the Mailbox's mail met over the last `days` UTC days, today included; null when there is no such Mailbox. */
    health: (workspaceId: string, credentialId: string, days = HEALTH_DAYS): Promise<Signals | null> =>
      inWorkspace(workspaceId, async (tx) => ((await pauseOf(tx, credentialId)) ? signalsSince(tx, credentialId, dayOf(new Date(now().getTime() - (days - 1) * 86_400_000))) : null)),

    /** Anyone who edits may pause; resuming lets mail go again, so it takes someone who approves. */
    async set(workspaceId: string, credentialId: string, paused: boolean, who: { userId: string; mayResume: boolean }): Promise<{ ok: true } | { ok: false; reason: "not_found" | "forbidden" }> {
      if (!paused && !who.mayResume) return { ok: false, reason: "forbidden" };
      const at = now();
      const found = await inWorkspace(workspaceId, async (tx) => {
        const state = await pauseOf(tx, credentialId);
        if (!state) return false;
        if (paused) await setPause(tx, credentialId, { reason: "person", by: who.userId, at });
        else if (state.pausedAt) await clearPause(tx, credentialId, at);
        return true;
      });
      if (!found) return { ok: false, reason: "not_found" };
      if (!paused) await deps.ledger().resumeMailboxPaused(workspaceId, credentialId, { userId: who.userId });
      return { ok: true };
    },

    /** A Mailbox's ramp and daily limit; it may be called established only at the floor, not paused, before its first email. */
    ramp: (workspaceId: string, credentialId: string) =>
      inWorkspace(workspaceId, async (tx) => {
        const r = await rampLine(tx, credentialId);
        return r && { ramp: r.ramp, dailyLimit: r.dailyLimit, mayEstablish: r.ramp === RAMP_FLOOR && !r.paused && r.neverSent };
      }),

    /** A person saying a new Mailbox is older and already sending: its ramp starts above the floor. */
    async establish(workspaceId: string, credentialId: string): Promise<{ ok: true } | { ok: false; reason: "not_found" | "not_at_floor" }> {
      return inWorkspace(workspaceId, async (tx) => {
        if (!(await rampLine(tx, credentialId))) return { ok: false, reason: "not_found" } as const;
        return (await establishRamp(tx, credentialId, now())) ? ({ ok: true } as const) : ({ ok: false, reason: "not_at_floor" } as const);
      });
    },
  };
}
export type MailboxPauses = ReturnType<typeof createMailboxPauses>;

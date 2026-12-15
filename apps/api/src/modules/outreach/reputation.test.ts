// SPDX-License-Identifier: AGPL-3.0-only
// A Mailbox's daily reputation counts: added in the event's own transaction, one per event, per UTC
// day, in the Mailbox's own Workspace and seen by no other.
import type { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, expect, test } from "vitest";
import { ownerClient } from "../../../../../test/db";
import { testIdentity } from "../identity/test-auth";
import { countSignal, dayOf, signalsSince } from "./adapters/reputation";
import { inWorkspace, type OutreachTx } from "./adapters/repo";
import { createMailboxPauses, outreachRoutes, pauseOnProviderAbuse, slowOnSendingLimit, type Outreach } from "./index";

const SEND = "com.trydirex.gmail/email.send";
const { routes, signIn, createOrg, call } = testIdentity();
let clockAt = new Date("2026-11-09T12:00:00Z");
// Only the health route runs here; nothing resumes a paused Mailbox.
const unused = (): never => { throw new Error("not used here"); };
(routes as unknown as OpenAPIHono).route("/", outreachRoutes({ outreach: unused as () => Outreach, pauses: () => createMailboxPauses({ ledger: unused, now: () => clockAt }) }));
const cookie = await signIn();
const W = (await createOrg(cookie)).workspace.id;
const other = (await createOrg(cookie, "Other")).workspace.id;
const db = await ownerClient();
afterAll(() => db.end());
const q = async (text: string, values: unknown[] = []) => (await db.query(text, values)).rows;
const user = (await q("select user_id from workspace_members where workspace_id = $1", [W]))[0]!.user_id as string;
await q("insert into workspace_keys (workspace_id, key_version, wrapped_dek, root_key_id, created_at) values ($1, 1, 'k', 'r', now())", [W]);

async function mailbox() {
  const [row] = await q(
    `insert into credentials (workspace_id, scope, kind, key, name, ciphertext, nonce, key_version, created_by, created_at, updated_at)
     values ($1, 'workspace', 'api_key', $2, 'Mailbox', 'c', 'n', 1, $3, now(), now()) returning id`,
    [W, `${crypto.randomUUID()}@acme.test`, user],
  );
  return row!.id as string;
}
const NONE = { sent: 0, hardBounces: 0, unsubscribes: 0, optOutReplies: 0, providerLimits: 0, providerAbuse: 0, pauses: 0 };

test("each count adds one to its UTC day, and a window adds the days up", async () => {
  const id = await mailbox();
  const late = new Date("2026-11-02T23:59:00Z");
  await inWorkspace(W, async (tx) => {
    await countSignal(tx, id, "sent", late);
    await countSignal(tx, id, "sent", late);
    await countSignal(tx, id, "unsubscribes", late);
    await countSignal(tx, id, "sent", new Date("2026-11-03T00:00:00Z"));
    await countSignal(tx, id, "hardBounces", new Date("2026-10-20T12:00:00Z"));
  });
  expect(dayOf(late)).toBe("2026-11-02");
  expect(await q("select day::text, sent, unsubscribes from reputation_signals where credential_id = $1 and day >= '2026-11-01' order by day", [id])).toEqual([
    { day: "2026-11-02", sent: 2, unsubscribes: 1 },
    { day: "2026-11-03", sent: 1, unsubscribes: 0 },
  ]);
  expect(await inWorkspace(W, (tx) => signalsSince(tx, id, "2026-11-01"))).toEqual({ ...NONE, sent: 3, unsubscribes: 1 });
  expect(await inWorkspace(W, (tx) => signalsSince(tx, id, "2026-10-01"))).toEqual({ ...NONE, sent: 3, unsubscribes: 1, hardBounces: 1 });
  // Another Workspace sees none of them, and counts nothing on a Mailbox that isn't its own.
  expect(await inWorkspace(other, (tx) => signalsSince(tx, id, "2026-01-01"))).toEqual(NONE);
  await inWorkspace(other, (tx) => countSignal(tx, id, "sent", late));
  expect(await inWorkspace(W, (tx) => signalsSince(tx, id, "2026-11-01"))).toEqual({ ...NONE, sent: 3, unsubscribes: 1 });
});

test("a provider's refusals are counted, and an abuse refusal counts the pause only when it paused", async () => {
  const id = await mailbox();
  const at = new Date();
  const action = { capability: SEND, credentialId: id };
  await inWorkspace(W, async (tx) => {
    await slowOnSendingLimit({ now: () => at })(tx, action, "sending_limit");
    await pauseOnProviderAbuse({ now: () => at })(tx, action, "abuse");
    await pauseOnProviderAbuse({ now: () => at })(tx, action, "abuse");
    // Neither counts what isn't its own kind, or a Mailbox's social post.
    await slowOnSendingLimit({ now: () => at })(tx, action, "abuse");
    await pauseOnProviderAbuse({ now: () => at })(tx, { capability: "com.trydirex.x/social.publish", credentialId: id }, "abuse");
  });
  expect(await inWorkspace(W, (tx) => signalsSince(tx, id, dayOf(at)))).toEqual({ ...NONE, providerLimits: 1, providerAbuse: 2, pauses: 1 });
});

test("every count locks the Mailbox before its count row, so a refusal can't deadlock with a bounce pause", async () => {
  const id = await mailbox();
  const at = new Date();
  const action = { capability: SEND, credentialId: id };
  const blocker = await ownerClient();
  const other = await ownerClient();
  try {
    // The last runs on a Mailbox already paused and without a ramp, which neither hook writes.
    const counts = [
      (tx: OutreachTx) => slowOnSendingLimit({ now: () => at })(tx, action, "sending_limit"),
      (tx: OutreachTx) => pauseOnProviderAbuse({ now: () => at })(tx, action, "abuse"),
      (tx: OutreachTx) => countSignal(tx, id, "hardBounces", at),
    ];
    for (const count of counts) {
      // Another transaction holds the Mailbox's row, as a bounce pause does before it counts.
      await blocker.query("begin");
      await blocker.query("select 1 from credentials where id = $1 for no key update", [id]);
      const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid as number;
      const hooked = inWorkspace(W, count);
      await expect.poll(async () => (await q("select count(*)::int as n from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [pid]))[0]!.n).toBe(1);
      // While the hook waits on the Mailbox, its count row is free.
      await other.query("begin");
      await other.query("set local lock_timeout = '2s'");
      await other.query("insert into reputation_signals (workspace_id, credential_id, day, pauses) values ($1, $2, $3, 1) on conflict (workspace_id, credential_id, day) do update set pauses = reputation_signals.pauses + 1", [W, id, dayOf(at)]);
      await other.query("rollback");
      await blocker.query("commit");
      await hooked;
    }
  } finally {
    await blocker.end();
    await other.end();
  }
});

test("the health line adds up the last seven days, today included, and only for this Workspace's Mailbox", async () => {
  const id = await mailbox();
  await inWorkspace(W, async (tx) => {
    for (let i = 0; i < 4; i++) await countSignal(tx, id, "sent", new Date("2026-11-09T08:00:00Z"));
    await countSignal(tx, id, "hardBounces", new Date("2026-11-03T08:00:00Z"));
    // Eight days back: outside the window.
    await countSignal(tx, id, "unsubscribes", new Date("2026-11-02T08:00:00Z"));
  });
  const health = async (path: string) => {
    const r = await call(path, cookie);
    return { status: r.status, body: await r.json() };
  };
  expect(await health(`/api/w/${W}/outreach/mailboxes/${id}/health`)).toEqual({ status: 200, body: { days: 7, ...NONE, sent: 4, hardBounces: 1 } });
  clockAt = new Date("2026-11-10T12:00:00Z");
  expect((await health(`/api/w/${W}/outreach/mailboxes/${id}/health`)).body).toMatchObject({ sent: 4, hardBounces: 0 });
  expect((await health(`/api/w/${W}/outreach/mailboxes/${crypto.randomUUID()}/health`)).status).toBe(404);
  expect((await health(`/api/w/${other}/outreach/mailboxes/${id}/health`)).status).toBe(404);
});

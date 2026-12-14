// SPDX-License-Identifier: AGPL-3.0-only
// DIREX_REQUIRE_DOMAIN_AUTH=cold: cold mail waits for its Mailbox's domain to pass SPF, DKIM and
// DMARC. The answer is kept from the last definite read, read again daily by the minute job, and a
// domain that passes frees what was held through every check again.
import { createGmailPlugin } from "@direx/extensions";
import { startFakeGmail } from "@direx/extensions/gmail/fake";
import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, expect, test } from "vitest";
import { createVault, credentialLabel, credentialReady, rootKeyFromEnv } from "../credentials/index";
import { approverMayApprove, workspaceLive } from "../identity/index";
import { createItems, itemRoutes } from "../items/index";
import { reasonLabel } from "../items/domain/reasons";
import { loadPlugins } from "../plugins/index";
import { touchCheck } from "../schedule/index";
import { appClient } from "../../../../../test/db";
import { definiteAuth } from "./application/domain-report";
import type { DomainDns, DomainReport } from "./domain/domain-report";
import { passMailboxCheck, TEST_SECRET, testIdentity, testLedger } from "./fixtures/support";
import { createMailboxDomains, createOutreach, outreachFloors, outreachRoutes, requireDomainAuthFromEnv } from "./index";

process.env.DIREX_AUTH_SECRET = TEST_SECRET;

test("the setting is off unless set to cold, and anything else stops the boot", () => {
  expect(requireDomainAuthFromEnv({})).toBe(false);
  expect(requireDomainAuthFromEnv({ DIREX_REQUIRE_DOMAIN_AUTH: "off" })).toBe(false);
  expect(requireDomainAuthFromEnv({ DIREX_REQUIRE_DOMAIN_AUTH: "cold" })).toBe(true);
  expect(() => requireDomainAuthFromEnv({ DIREX_REQUIRE_DOMAIN_AUTH: "all" })).toThrow("DIREX_REQUIRE_DOMAIN_AUTH must be off or cold, not all");
});

test("a failed lookup leaves the answer open unless another check already fails", () => {
  const r: DomainReport = { domain: "acme.test", consumer: false, mx: "unknown", spf: "pass", dkim: "pass", dmarc: "none" };
  expect(definiteAuth(r)).toBe(true);
  expect(definiteAuth({ ...r, dkim: "not_found" })).toBe(false);
  expect(definiteAuth({ ...r, dmarc: "missing", spf: "unknown" })).toBe(false);
  expect(definiteAuth({ ...r, spf: "unknown" })).toBeNull();
  expect(definiteAuth({ ...r, consumer: true, spf: "unknown" })).toBe(true);
  expect(reasonLabel("domain_unauthenticated")).toBe("this Mailbox's domain doesn't pass SPF, DKIM and DMARC yet");
});

const SEND = "com.trydirex.gmail/email.send";
const fake = startFakeGmail();
afterAll(() => fake.stop());
const plugins = loadPlugins({
  sources: [{ mode: "in_process", plugin: createGmailPlugin({ baseUrl: fake.url, timeoutMs: 1000 }) }],
  credentials: async () => ({ accessToken: fake.token, expiresAt: "" }),
  confinement: "none",
  log: () => {},
});
const { clock, ledger } = await testLedger({
  effects: plugins.effects,
  resolvers: { credential: credentialLabel },
  checks: [workspaceLive(), outreachFloors(async () => true, () => clock.at, undefined, { requireDomainAuth: true }), approverMayApprove(), touchCheck({ effects: plugins.effects, now: () => clock.at }), credentialReady],
  now: () => clock.at,
});
const items = createItems({ ledger, now: () => clock.at });
const outreach = createOutreach({
  items: () => items,
  send: () => ({ id: SEND, dedupe: "queryable", prepare: (ws, input) => plugins.prepare(ws, SEND, input) }),
  baseUrl: () => "https://direx.example",
  ledger: () => ledger,
  now: () => clock.at,
});

// acme.test's DNS, changed by each test. Every lookup is counted.
let zone: Record<string, string[] | string> = {};
let lookups = 0;
const fail = (code: string) => Promise.reject(Object.assign(new Error(code), { code }));
const dns: DomainDns = {
  mx: async () => (lookups++, [{ exchange: "mx.acme.test" }]),
  txt: async (name) => {
    lookups++;
    const r = zone[name];
    return r === undefined ? fail("ENOTFOUND") : typeof r === "string" ? fail(r) : r.map((t) => [t]);
  },
};
const GOOD = { "acme.test": ["v=spf1 include:_spf.google.com ~all"], "_dmarc.acme.test": ["v=DMARC1; p=none"], "google._domainkey.acme.test": ["v=DKIM1; p=MIIB"] };
const domains = createMailboxDomains({ dns, now: () => clock.at });

const { routes, signIn, createOrg, call } = testIdentity();
const routed = routes as unknown as OpenAPIHono;
routed.route("/", itemRoutes({ items: () => items }));
routed.route("/", outreachRoutes({ outreach: () => outreach, domains: () => domains }));

const cookie = await signIn();
const W = (await createOrg(cookie, "Acme")).workspace.id;
const post = async <T>(path: string, body: unknown, method = "POST"): Promise<{ status: number; body: T }> => {
  const r = await call(`/api/w/${W}${path}`, cookie, { method, body });
  return { status: r.status, body: (await r.json()) as T };
};
const db = await appClient();
afterAll(() => db.end());
async function q(text: string, params: unknown[] = []) {
  await db.query("begin");
  await db.query("select set_config('app.workspace_id', $1, true)", [W]);
  const r = await db.query(text, params);
  await db.query("commit");
  return r.rows;
}
const owner = (await q("select user_id from workspace_members"))[0].user_id as string;
const vault = createVault({ rootKey: rootKeyFromEnv({ DIREX_MASTER_KEY: "11".repeat(32) })!, now: () => clock.at });
await post("/outreach/identity", { senderName: "Sam at Acme", postalAddress: "1 Main St, Springfield" }, "PUT");

async function mailbox(key = `${crypto.randomUUID().slice(0, 8)}@acme.test`) {
  const r = await vault.create({ workspaceId: W, actorUserId: owner, scope: "workspace", kind: "api_key", key, name: "Mailbox", meta: {}, value: { key: "x" } });
  if (!r.ok) throw new Error(r.reason);
  await passMailboxCheck(W, r.credential.id);
  return r.credential.id;
}
async function coldEmail(from: string, touchClass = "cold") {
  const person = await post<{ id: string }>("/outreach/people", { email: `${crypto.randomUUID()}@example.com`, country: "US", basis: "published_address", evidence: "their site's contact page" });
  const w = await post<{ itemId: string }>("/outreach/emails", { personId: person.body.id, credentialId: from, touchClass, subject: `Hello ${crypto.randomUUID()}`, text: "Hi there" });
  expect(w.status).toBe(200);
  const { item } = (await (await call(`/api/w/${W}/items/${w.body.itemId}`, cookie)).json()) as { item: { revision: number } };
  expect((await call(`/api/w/${W}/items/${w.body.itemId}/approve`, cookie, { method: "POST", body: { revision: item.revision } })).status).toBe(200);
  return (await q("select action_id from items where id = $1", [w.body.itemId]))[0].action_id as string;
}
const stateOf = async (actionId: string) => (await ledger.getAction(W, actionId))!;
const answer = async (id: string) => (await q("select domain_authenticated as a, domain_checked_at as at from credentials where id = $1", [id]))[0] as { a: boolean | null; at: Date | null };

test("cold mail waits until the domain passes, and goes once the minute job sees it pass", async () => {
  const from = await mailbox();
  const actionId = await coldEmail(from);
  const before = fake.sent.length;
  await ledger.run(W, actionId);
  expect(await stateOf(actionId)).toMatchObject({ state: "held", holdReason: "domain_unauthenticated" });

  // Read once: no DKIM key, so it still waits, and the next minute doesn't look again.
  zone = { ...GOOD, "google._domainkey.acme.test": "ENOTFOUND" };
  await domains.refresh(W, from, ledger);
  expect(await answer(from)).toMatchObject({ a: false });
  const seen = lookups;
  await domains.refresh(W, from, ledger);
  expect(lookups).toBe(seen);
  expect(await stateOf(actionId)).toMatchObject({ state: "held" });

  // The domain is fixed; a day after the last read it is read again and the email goes.
  zone = GOOD;
  await q("update credentials set domain_checked_at = domain_checked_at - interval '1 day' where id = $1", [from]);
  await domains.refresh(W, from, ledger);
  expect(await answer(from)).toMatchObject({ a: true });
  await ledger.run(W, actionId);
  expect(await stateOf(actionId)).toMatchObject({ state: "sent" });
  expect(fake.sent).toHaveLength(before + 1);
});

test("a failed lookup keeps the last answer, and the card's read records a fix at once", async () => {
  const from = await mailbox();
  const down = { "acme.test": "ESERVFAIL", "_dmarc.acme.test": "ESERVFAIL", "google._domainkey.acme.test": "ESERVFAIL" };
  zone = down;
  await domains.refresh(W, from, ledger);
  expect(await answer(from)).toEqual({ a: null, at: null });

  zone = { ...GOOD, "_dmarc.acme.test": "ENOTFOUND" };
  expect((await post(`/outreach/mailboxes/${from}/domain`, undefined, "GET")).body).toMatchObject({ dmarc: "missing", authenticated: false });
  expect(await answer(from)).toMatchObject({ a: false });
  const actionId = await coldEmail(from);
  await ledger.run(W, actionId);
  expect(await stateOf(actionId)).toMatchObject({ state: "held", holdReason: "domain_unauthenticated" });

  zone = GOOD;
  expect((await post(`/outreach/mailboxes/${from}/domain`, undefined, "GET")).body).toMatchObject({ authenticated: true });
  zone = down;
  await q("update credentials set domain_checked_at = domain_checked_at - interval '1 day' where id = $1", [from]);
  await domains.refresh(W, from, ledger);
  expect(await answer(from)).toMatchObject({ a: true });
  await ledger.run(W, actionId);
  expect(await stateOf(actionId)).toMatchObject({ state: "sent" });
});

test("a shared provider's domain passes on the provider's records", async () => {
  const from = await mailbox(`${crypto.randomUUID().slice(0, 8)}@gmail.com`);
  zone = {};
  await domains.refresh(W, from, ledger);
  expect(await answer(from)).toMatchObject({ a: true });
  const actionId = await coldEmail(from);
  await ledger.run(W, actionId);
  expect(await stateOf(actionId)).toMatchObject({ state: "sent" });
});

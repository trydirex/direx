// SPDX-License-Identifier: AGPL-3.0-only
// DIREX_REQUIRE_DOMAIN_AUTH=cold: cold mail waits for its Mailbox's domain to pass SPF and DMARC.
// The answer is kept from the last definite read, read again daily by the minute job, and a domain
// that passes, or the requirement turned off, frees what was held through every check again.
import { createGmailPlugin } from "@direx/extensions";
import { startFakeGmail } from "@direx/extensions/gmail/fake";
import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, expect, test } from "vitest";
import { createVault, credentialLabel, credentialReady, rootKeyFromEnv } from "../credentials/index";
import { approverMayApprove, workspaceLive } from "../identity/index";
import { createItems, itemRoutes, reasonLabel } from "../items/index";
import { loadPlugins } from "../plugins/index";
import { touchCheck } from "../schedule/index";
import { appClient } from "../../../../../test/db";
import { definiteAuth } from "./application/domain-report";
import { domainReport, type DomainDns, type DomainReport } from "./domain/domain-report";
import { passMailboxCheck, TEST_SECRET, testIdentity, testLedger } from "./fixtures/support";
import { createMailboxDomains, createOutreach, outreachFloors, outreachRoutes, requireDomainAuthFromEnv } from "./index";

process.env.DIREX_AUTH_SECRET = TEST_SECRET;

test("the setting is off unless set to cold, and anything else stops the boot", () => {
  expect(requireDomainAuthFromEnv({})).toBe(false);
  expect(requireDomainAuthFromEnv({ DIREX_REQUIRE_DOMAIN_AUTH: "off" })).toBe(false);
  expect(requireDomainAuthFromEnv({ DIREX_REQUIRE_DOMAIN_AUTH: "cold" })).toBe(true);
  expect(() => requireDomainAuthFromEnv({ DIREX_REQUIRE_DOMAIN_AUTH: "all" })).toThrow("DIREX_REQUIRE_DOMAIN_AUTH must be off or cold, not all");
  expect(() => requireDomainAuthFromEnv({ DIREX_REQUIRE_DOMAIN_AUTH: "" })).toThrow("DIREX_REQUIRE_DOMAIN_AUTH must be off or cold");
});

test("a failed lookup leaves the answer open unless another check already fails", () => {
  const r: DomainReport = { domain: "acme.test", consumer: false, mx: "unknown", spf: "pass", dkim: "pass", dmarc: "none" };
  expect(definiteAuth(r)).toBe(true);
  // A DKIM key may sit under a selector Direx doesn't know, so not finding one holds nothing.
  expect(definiteAuth({ ...r, dkim: "not_found" })).toBe(true);
  expect(definiteAuth({ ...r, dkim: "unknown" })).toBe(true);
  expect(definiteAuth({ ...r, spf: "no_provider_include", dkim: "unknown" })).toBe(false);
  expect(definiteAuth({ ...r, spf: "no_senders" })).toBe(false);
  expect(definiteAuth({ ...r, dmarc: "missing", spf: "unknown" })).toBe(false);
  expect(definiteAuth({ ...r, spf: "unknown" })).toBeNull();
  expect(definiteAuth({ ...r, dmarc: "unknown" })).toBeNull();
  expect(definiteAuth({ ...r, consumer: true, spf: "unknown" })).toBe(true);
  expect(reasonLabel("domain_unauthenticated")).toBe("this Mailbox's domain doesn't pass SPF and DMARC yet");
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
// Read at every check, so a test can turn the requirement off as a restart would.
const floor = { requireDomainAuth: true };
const { clock, ledger } = await testLedger({
  effects: plugins.effects,
  resolvers: { credential: credentialLabel },
  checks: [workspaceLive(), outreachFloors(async () => true, () => clock.at, undefined, floor), approverMayApprove(), touchCheck({ effects: plugins.effects, now: () => clock.at }), credentialReady],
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
// Google's own record, read when a Mailbox's provider isn't known, for the senders it lets through.
const GOOGLE = { "_spf.google.com": ["v=spf1 ip4:35.190.247.0/24 ~all"] };
const GOOD = { ...GOOGLE, "acme.test": ["v=spf1 include:_spf.google.com ~all"], "_dmarc.acme.test": ["v=DMARC1; p=none"], "google._domainkey.acme.test": ["v=DKIM1; p=MIIB"] };
const domains = createMailboxDomains({ dns, now: () => clock.at });

test("the provider's include counts through the domain's own includes and a redirect, within ten lookups", async () => {
  const via = async (records: Record<string, string[] | string>) => ((zone = { ...GOOD, ...records }), (await domainReport("acme.test", dns, { consumer: false, provider: "google" })).spf);
  expect(await via({ "acme.test": ["v=spf1 include:_spf.acme.test -all"], "_spf.acme.test": ["v=spf1 include:_spf.google.com ~all"] })).toBe("pass");
  expect(await via({ "acme.test": ["v=spf1 redirect=_spf.google.com."] })).toBe("pass");
  // A redirect beside an all mechanism is never reached, and a failing include doesn't authorize.
  expect(await via({ "acme.test": ["v=spf1 -all redirect=_spf.google.com"] })).toBe("no_provider_include");
  expect(await via({ "acme.test": ["v=spf1 -include:_spf.acme.test ~all"], "_spf.acme.test": ["v=spf1 include:_spf.google.com"] })).toBe("no_provider_include");
  // A negative include that matches the provider fails it, whatever a later include says.
  const relay = { "relay.acme.test": ["v=spf1 include:_spf.google.com -all"] };
  for (const q of ["-", "~", "?"]) {
    expect(await via({ ...relay, "acme.test": [`v=spf1 ${q}include:_spf.google.com include:relay.acme.test -all`] })).toBe("no_provider_include");
    expect(await via({ ...relay, "acme.test": [`v=spf1 ${q}include:relay.acme.test include:_spf.google.com -all`] })).toBe("no_provider_include");
  }
  // One that doesn't match is passed over, as is an included record that fails or names nothing.
  expect(await via({ ...relay, "acme.test": ["v=spf1 -include:_spf.acme.test include:relay.acme.test -all"], "_spf.acme.test": ["v=spf1 ip4:192.0.2.1 -all"] })).toBe("pass");
  expect(await via({ ...relay, "acme.test": ["v=spf1 include:_spf.acme.test include:relay.acme.test -all"], "_spf.acme.test": ["v=spf1 -include:_spf.google.com -all"] })).toBe("pass");
  // An include that names no SPF record, can't be read, or loops back stops evaluation, so nothing later passes.
  expect(await via({ ...relay, "acme.test": ["v=spf1 include:gone.acme.test include:relay.acme.test -all"] })).toBe("unknown");
  expect(await via({ ...relay, "acme.test": ["v=spf1 include:_spf.acme.test include:relay.acme.test -all"], "_spf.acme.test": "ESERVFAIL" })).toBe("unknown");
  expect(await via({ ...relay, "acme.test": ["v=spf1 include:relay.acme.test -all"], "relay.acme.test": ["v=spf1 include:bad.acme.test include:_spf.google.com -all"], "bad.acme.test": "ESERVFAIL" })).toBe("unknown");
  expect(await via({ ...relay, "acme.test": ["v=spf1 include:_spf.acme.test include:relay.acme.test -all"], "_spf.acme.test": ["v=spf1 include:acme.test"] })).toBe("unknown");
  expect(await via({ "acme.test": ["v=spf1 redirect=gone.acme.test"] })).toBe("unknown");
  // Nothing after an all mechanism is reached, in the domain's record or one it includes.
  expect(await via({ "acme.test": ["v=spf1 -all include:_spf.google.com"] })).toBe("no_provider_include");
  expect(await via({ "acme.test": ["v=spf1 include:relay.acme.test -all"], "relay.acme.test": ["v=spf1 -all include:_spf.google.com"] })).toBe("no_provider_include");
  // Ten includes followed in a chain, the provider's counted, is the limit; an eleventh is an error.
  const chain = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`s${i}.acme.test`, [`v=spf1 include:${i === 10 ? "_spf.google.com" : `s${i + 1}.acme.test`}`]]));
  expect(await via({ ...chain, "acme.test": ["v=spf1 include:s2.acme.test -all"] })).toBe("pass");
  expect(await via({ ...chain, "acme.test": ["v=spf1 include:s1.acme.test -all"] })).toBe("unknown");
  // A name followed again counts again, though DNS is read for it once.
  const repeats = (n: number) => ({ ...relay, "acme.test": [`v=spf1 ${"include:deny.acme.test ".repeat(n)}include:relay.acme.test -all`], "deny.acme.test": ["v=spf1 -all"] });
  expect(await via(repeats(8))).toBe("pass");
  const seen = lookups;
  expect(await via(repeats(9))).toBe("unknown");
  // MX, the domain, deny.acme.test and relay.acme.test once each, DMARC, and Google's DKIM selector.
  expect(lookups - seen).toBe(6);
});

test("with no provider known, SPF passes only a record that lets some sender through", async () => {
  const via = async (spf: string[], more: Record<string, string[] | string> = {}) => ((zone = { ...GOOD, ...more, "acme.test": spf }), (await domainReport("acme.test", dns, { consumer: false, provider: null })).spf);
  for (const r of ["v=spf1 -all", "v=spf1 ~all", "v=spf1 +all", "v=spf1 -ip4:192.0.2.1 -all", "v=spf1 include:deny.acme.test -all"]) expect(await via([r], { "deny.acme.test": ["v=spf1 -all"] })).toBe("no_senders");
  for (const r of ["v=spf1 ip4:192.0.2.1 -all", "v=spf1 mx -all", "v=spf1 a:mail.acme.test ~all", "v=spf1 include:relay.acme.test -all", "v=spf1 redirect=relay.acme.test"]) expect(await via([r], { "relay.acme.test": ["v=spf1 +ip6:2001:db8::1 -all"] })).toBe("pass");
  expect(await via(["v=spf1 include:gone.acme.test ip4:192.0.2.1 -all"])).toBe("unknown");
});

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

async function mailbox(key = `${crypto.randomUUID().slice(0, 8)}@acme.test`, meta?: Record<string, string>) {
  const r = meta
    ? await vault.create({ workspaceId: W, actorUserId: owner, scope: "workspace", kind: "basic", connection: "imap_smtp", key, name: "Mailbox", meta, value: { password: "x" } })
    : await vault.create({ workspaceId: W, actorUserId: owner, scope: "workspace", kind: "api_key", key, name: "Mailbox", meta: {}, value: { key: "x" } });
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

  // Read once: no DMARC record, so it still waits, and the next minute doesn't look again.
  zone = { ...GOOD, "_dmarc.acme.test": "ENOTFOUND" };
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

test("the domain is the one the Mailbox sends from, not the one it signs in with", async () => {
  // acme.test has no SPF or DMARC; send.test has both.
  zone = { ...GOOGLE, "send.test": GOOD["acme.test"], "_dmarc.send.test": GOOD["_dmarc.acme.test"] };
  const login = (fromAddress: string, username: string) => mailbox(`${crypto.randomUUID().slice(0, 8)}@acme.test`, { username, fromAddress });
  const sends = await login("sam@send.test", "sam");
  expect((await post(`/outreach/mailboxes/${sends}/domain`, undefined, "GET")).body).toMatchObject({ domain: "send.test", spf: "pass" });
  expect(await answer(sends)).toMatchObject({ a: true });
  const borrows = await login("sam@acme.test", "sam@send.test");
  expect((await post(`/outreach/mailboxes/${borrows}/domain`, undefined, "GET")).body).toMatchObject({ domain: "acme.test", spf: "missing" });
  expect(await answer(borrows)).toMatchObject({ a: false });
});

test("an answer read from older records doesn't replace one read since", async () => {
  const from = await mailbox();
  let release!: () => void;
  let reading!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const read = new Promise<void>((r) => (reading = r));
  const stale = createMailboxDomains({ dns: { mx: dns.mx, txt: async (name) => (reading(), await gate, name === "_dmarc.acme.test" ? fail("ENOTFOUND") : dns.txt(name)) }, now: () => clock.at });
  zone = GOOD;
  const started = clock.at;
  const slow = stale.report(W, from);
  // The slow read has started on the old records before the clock moves and the fix is read.
  await read;
  clock.at = new Date(started.getTime() + 60_000);
  try {
    await domains.report(W, from);
    release();
    await slow;
    expect(await answer(from)).toEqual({ a: true, at: clock.at });
  } finally {
    clock.at = started;
  }
});

test("with the requirement turned off, what it held goes without a lookup, through every check", async () => {
  const from = await mailbox();
  zone = { ...GOOD, "_dmarc.acme.test": "ENOTFOUND" };
  const actionId = await coldEmail(from);
  await ledger.run(W, actionId);
  expect(await stateOf(actionId)).toMatchObject({ state: "held", holdReason: "domain_unauthenticated" });
  floor.requireDomainAuth = false;
  try {
    const seen = lookups;
    await domains.refresh(W, from, ledger, false);
    expect(lookups).toBe(seen);
    await ledger.run(W, actionId);
    expect(await stateOf(actionId)).toMatchObject({ state: "sent" });
  } finally {
    floor.requireDomainAuth = true;
  }
});

test("a Google domain that includes Google through its own record, and signs under its own selector, passes", async () => {
  const from = await mailbox();
  await q("update credentials set connection = 'google' where id = $1", [from]);
  zone = { "acme.test": ["v=spf1 include:_spf.acme.test -all"], "_spf.acme.test": ["v=spf1 include:_spf.google.com ~all"], "_dmarc.acme.test": GOOD["_dmarc.acme.test"], "s2024._domainkey.acme.test": ["v=DKIM1; p=MIIB"] };
  expect((await post(`/outreach/mailboxes/${from}/domain`, undefined, "GET")).body).toMatchObject({ spf: "pass", dkim: "not_found" });
  expect(await answer(from)).toMatchObject({ a: true });
  // A key under a selector many hosts use is found for the card.
  zone = { ...zone, "default._domainkey.acme.test": ["v=DKIM1; p=MIIB"] };
  expect((await post(`/outreach/mailboxes/${from}/domain`, undefined, "GET")).body).toMatchObject({ dkim: "pass", authenticated: true });
});

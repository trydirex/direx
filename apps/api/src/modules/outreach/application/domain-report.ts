// SPDX-License-Identifier: AGPL-3.0-only
// A Mailbox's domain report, read from DNS when asked: the domain of the address it sends from, and
// the provider its connection says it uses, so SPF and DKIM are checked against that provider. Each
// definite answer is kept, so a deployment that requires an authenticated domain for cold mail
// (DIREX_REQUIRE_DOMAIN_AUTH=cold) holds that mail without a lookup at every check.
import { Resolver } from "node:dns/promises";
import { credentialSettings } from "../../credentials";
import type { Ledger } from "../../ledger";
import { sharedMailDomain } from "../../people";
import { domainAuthOf, setDomainAuth } from "../adapters/pauses";
import { inWorkspace, type OutreachTx } from "../adapters/repo";
import { domainReport, type DomainDns, type DomainReport, type MailProvider } from "../domain/domain-report";

const PROVIDERS: Record<string, MailProvider> = { google: "google", microsoft: "microsoft" };
// Each query gives up after two tries of two seconds, so a domain whose DNS doesn't answer ends its read soon.
const resolver = new Resolver({ timeout: 2000, tries: 2 });
const nodeDns: DomainDns = { mx: (d) => resolver.resolveMx(d), txt: (n) => resolver.resolveTxt(n) };
const DAY_MS = 86_400_000;
/** Selectors many senders and mail hosts sign under, read beside the provider's own, so the card finds more keys. */
const COMMON_SELECTORS = ["default", "dkim", "mail", "k1", "k2", "s1", "s2", "selector1", "selector2", "google"];

export const DOMAIN_UNAUTHENTICATED = "domain_unauthenticated";

/** Whether cold and marketing mail waits for its Mailbox's domain to pass SPF and DMARC. Off unless set; set empty, it stops the boot. */
export function requireDomainAuthFromEnv(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.DIREX_REQUIRE_DOMAIN_AUTH ?? "off";
  if (value === "off" || value === "cold") return value === "cold";
  throw new Error(`DIREX_REQUIRE_DOMAIN_AUTH must be off or cold, not ${value}`);
}

/**
 * The floor's answer from a report, or null when it settles nothing. SPF must pass the provider, or
 * some sender when the provider isn't known, and a DMARC record must exist. DKIM can only be looked
 * for under selectors Direx guesses, so its result shows on the card but holds nothing: a domain
 * signing under its own selector would otherwise wait for ever. A lookup that failed leaves the
 * answer open, unless the other check fails.
 */
export function definiteAuth(r: DomainReport): boolean | null {
  if (r.consumer) return true;
  if (r.spf === "missing" || r.spf === "no_provider_include" || r.spf === "no_senders" || r.dmarc === "missing") return false;
  return r.spf === "pass" && r.dmarc !== "unknown" ? true : null;
}

/** The address a Mailbox sends from: a password Mailbox's sender, else its Google account or sign-in. */
const sendingAddressOf = (s: { key: string; meta: Record<string, unknown> }) => String(s.meta.fromAddress ?? s.meta.accountEmail ?? s.meta.username ?? s.key).trim().toLowerCase();

/** The floor's question: whether the Mailbox's domain last passed. Never read, or no Mailbox, is a no. */
export const domainAuthenticated = async (tx: OutreachTx, credentialId: string | null): Promise<boolean> => Boolean(credentialId && (await domainAuthOf(tx, credentialId)).authenticated);

export function createMailboxDomains(deps: { dns?: DomainDns; now?: () => Date } = {}) {
  const dns = deps.dns ?? nodeDns;
  const now = deps.now ?? (() => new Date());
  const domains = {
    /** The report for the Mailbox's domain, or null when there is no such Mailbox or no address to read a domain from. */
    async report(workspaceId: string, credentialId: string): Promise<DomainReport | null> {
      const s = await inWorkspace(workspaceId, (tx) => credentialSettings(tx, credentialId));
      const domain = s && sendingAddressOf(s).match(/^[^@\s]+@([^@\s]+\.[^@\s]+)$/)?.[1];
      if (!s || !domain) return null;
      // Taken before DNS is read, so an answer read later, from newer records, isn't overwritten by this one.
      const at = now();
      const r = await domainReport(domain, dns, { consumer: sharedMailDomain(domain), provider: (s.connection && PROVIDERS[s.connection]) || null, selectors: COMMON_SELECTORS });
      const answer = definiteAuth(r);
      if (answer !== null) await inWorkspace(workspaceId, (tx) => setDomainAuth(tx, credentialId, answer, at));
      return r;
    },

    /**
     * The minute job's turn: reads DNS again once the last answer is a day old, or was never had,
     * and a domain that passes frees the cold mail held for it, through every check again. With the
     * requirement off, DNS isn't read and whatever it held goes the same way.
     */
    async refresh(workspaceId: string, credentialId: string, ledger: Pick<Ledger, "resumeHeldBy">, required = true): Promise<void> {
      const last = required && (await inWorkspace(workspaceId, (tx) => domainAuthOf(tx, credentialId)));
      if (last && (!last.checkedAt || now().getTime() - last.checkedAt.getTime() >= DAY_MS)) await domains.report(workspaceId, credentialId);
      await ledger.resumeHeldBy(workspaceId, DOMAIN_UNAUTHENTICATED, { system: "outreach" }, async (tx, held) => held.credentialId === credentialId && (!required || (await domainAuthenticated(tx, credentialId))));
    },
  };
  return domains;
}
export type MailboxDomains = ReturnType<typeof createMailboxDomains>;

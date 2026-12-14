// SPDX-License-Identifier: AGPL-3.0-only
// A Mailbox's domain report, read from DNS when asked: the domain of the address it sends from, and
// the provider its connection says it uses, so SPF and DKIM are checked against that provider. Each
// definite answer is kept, so a deployment that requires SPF, DKIM and DMARC for cold mail
// (DIREX_REQUIRE_DOMAIN_AUTH=cold) holds that mail without a lookup at every check.
import { resolveMx, resolveTxt } from "node:dns/promises";
import { credentialSettings } from "../../credentials";
import type { Ledger } from "../../ledger";
import { sharedMailDomain } from "../../people";
import { domainAuthOf, setDomainAuth } from "../adapters/pauses";
import { inWorkspace, type OutreachTx } from "../adapters/repo";
import { authenticated, domainReport, type DomainDns, type DomainReport, type MailProvider } from "../domain/domain-report";

const PROVIDERS: Record<string, MailProvider> = { google: "google", microsoft: "microsoft" };
const nodeDns: DomainDns = { mx: resolveMx, txt: resolveTxt };
const DAY_MS = 86_400_000;

export const DOMAIN_UNAUTHENTICATED = "domain_unauthenticated";

/** Whether cold and marketing mail waits for its Mailbox's domain to pass SPF, DKIM and DMARC. Off unless set. */
export function requireDomainAuthFromEnv(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.DIREX_REQUIRE_DOMAIN_AUTH || "off";
  if (value === "off" || value === "cold") return value === "cold";
  throw new Error(`DIREX_REQUIRE_DOMAIN_AUTH must be off or cold, not ${value}`);
}

/** Whether the report settles the question: a lookup that failed for SPF, DKIM or DMARC leaves it open, unless another already fails. */
export function definiteAuth(r: DomainReport): boolean | null {
  if (authenticated(r)) return true;
  const known = r.spf !== "unknown" && r.dkim !== "unknown" && r.dmarc !== "unknown";
  const failed = r.spf === "missing" || r.spf === "no_provider_include" || r.dkim === "not_found" || r.dmarc === "missing";
  return known || failed ? false : null;
}

/** The floor's question: whether the Mailbox's domain last passed. Never read, or no Mailbox, is a no. */
export const domainAuthenticated = async (tx: OutreachTx, credentialId: string | null): Promise<boolean> => Boolean(credentialId && (await domainAuthOf(tx, credentialId)).authenticated);

export function createMailboxDomains(deps: { dns?: DomainDns; now?: () => Date } = {}) {
  const dns = deps.dns ?? nodeDns;
  const now = deps.now ?? (() => new Date());
  const domains = {
    /** The report for the Mailbox's domain, or null when there is no such Mailbox or no address to read a domain from. */
    async report(workspaceId: string, credentialId: string): Promise<DomainReport | null> {
      const s = await inWorkspace(workspaceId, (tx) => credentialSettings(tx, credentialId));
      const address = s && String(s.meta.username ?? s.key).trim().toLowerCase();
      const domain = address?.match(/^[^@\s]+@([^@\s]+\.[^@\s]+)$/)?.[1];
      if (!s || !domain) return null;
      const r = await domainReport(domain, dns, { consumer: sharedMailDomain(domain), provider: (s.connection && PROVIDERS[s.connection]) || null });
      const answer = definiteAuth(r);
      if (answer !== null) await inWorkspace(workspaceId, (tx) => setDomainAuth(tx, credentialId, answer, now()));
      return r;
    },

    /**
     * The minute job's turn: reads DNS again once the last answer is a day old, or was never had,
     * and a domain that passes frees the cold mail held for it, through every check again.
     */
    async refresh(workspaceId: string, credentialId: string, ledger: Pick<Ledger, "resumeHeldBy">): Promise<void> {
      const last = await inWorkspace(workspaceId, (tx) => domainAuthOf(tx, credentialId));
      if (!last.checkedAt || now().getTime() - last.checkedAt.getTime() >= DAY_MS) await domains.report(workspaceId, credentialId);
      await ledger.resumeHeldBy(workspaceId, DOMAIN_UNAUTHENTICATED, { system: "outreach" }, async (tx, held) => held.credentialId === credentialId && (await domainAuthenticated(tx, credentialId)));
    },
  };
  return domains;
}
export type MailboxDomains = ReturnType<typeof createMailboxDomains>;

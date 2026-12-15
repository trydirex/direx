// SPDX-License-Identifier: AGPL-3.0-only
// The interfaces a separately installed package can fill. Core calls only these and never names
// such a package, and with nothing installed each one refuses or does nothing.

/** Raised on any change to a type here, so a package built against another shape can refuse to start. */
export const EXTENSIONS_VERSION = 4;

/**
 * The deployment's root key, which wraps every Workspace's data key. Supplied, it replaces
 * DIREX_MASTER_KEY and the key file, so a KMS can hold it; the startup check that the deployment
 * still runs with the key it recorded applies to it unchanged.
 */
export type { RootKey } from "../credentials/index";

/** Finds companies for search terms. The estimate comes first, since a search can cost money. */
export type Discovery = {
  estimate(terms: string[], limit: number): Promise<{ usd: number }>;
  search(workspaceId: string, terms: string[], limit: number): Promise<{ domain: string; name: string; source: string }[]>;
};

/**
 * The OAuth apps a deployment's operator supplies for a connection, newest first. A Workspace's own
 * app still comes first; these come before the server's `social_app.<connection>` app. A new connect
 * uses the first. Called outside any Workspace transaction, so it may take its time.
 */
export type OAuthApps = {
  apps(ctx: { workspaceId: string; orgId: string; connection: string }): Promise<{ clientId: string; clientSecret: string }[]>;
};

/** What a deployment without an OAuth apps package gets: none, so the server's own apps are used. */
export const noOAuthApps: OAuthApps = { apps: async () => [] };

/**
 * Limits a deployment's operator puts on an Organization's sending, on top of every Mailbox's own.
 * Read by the ledger's checks at claim and again at dispatch, inside the transaction that holds the
 * Action's row, so it should answer from memory. Null, or a null ceiling, adds no limit; it can only
 * ever hold mail back, never let anything through that a check would stop.
 */
export type SendingPolicy = {
  limits(ctx: { orgId: string; workspaceId: string }): Promise<{ orgDailyCeiling: number | null; standingRulesAllowed: boolean } | null>;
};

/** What a deployment without a sending policy package gets: no extra limit. */
export const noSendingPolicy: SendingPolicy = { limits: async () => null };

export class NotAvailable extends Error {
  readonly reason = "not_available";
  constructor(what: string) {
    super(`${what} is not available on this deployment`);
  }
}

const refuse = async (): Promise<never> => {
  throw new NotAvailable("company search");
};

/** What a deployment without a discovery package gets: every call refuses, and a pasted list still works. */
export const noDiscovery: Discovery = { estimate: refuse, search: refuse };

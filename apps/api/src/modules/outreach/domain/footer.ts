// SPDX-License-Identifier: AGPL-3.0-only
// Pure: the opt-out every cold or marketing email ends with. A reply is the opt-out that always works,
// since replies are read for it on every Mailbox; the link and one-click header only work when the
// recipient's mail client can reach Direx over HTTPS, so they are added only then.
export const REPLY_STOP = `Reply "stop" and I won't email you again.`;

const PRIVATE_V4 = [/^10\./, /^127\./, /^169\.254\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^0\./];

/** `::ffff:7f00:1` as `127.0.0.1`; any other host as it is. */
function mappedV4(host: string): string {
  const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!m) return host;
  const [hi, lo] = [parseInt(m[1]!, 16), parseInt(m[2]!, 16)];
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

/** Whether a mail client anywhere could open this address: HTTPS, and not a local or private host. */
export function isPublicHttps(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  // A trailing dot names the same host, and an IPv4-mapped IPv6 address is that IPv4 address.
  const host = mappedV4(u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, ""));
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return !PRIVATE_V4.some((r) => r.test(host));
  if (host.includes(":")) return !(host === "::1" || host === "::" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host));
  return host.includes(".");
}

/**
 * DIREX_UNSUBSCRIBE_BASE_URL: where unsubscribe links point instead of the app's own address, so a
 * domain kept for nothing else carries them. A public HTTPS origin, with no path; unset is null, and
 * anything else stops the boot rather than sending email with a link that can't work.
 */
export function unsubscribeBaseFrom(value: string | undefined): string | null {
  if (!value) return null;
  const u = URL.canParse(value) ? new URL(value) : null;
  if (!u || !isPublicHttps(value) || u.pathname !== "/" || u.search || u.hash || u.username || u.password) throw new Error(`DIREX_UNSUBSCRIBE_BASE_URL must be a public https:// origin with no path, not ${value}`);
  return u.origin;
}

/** Said by an email whose links carry a per-Person token, and by no other (ADR 0035 rule 013). */
export const TRACKED_PER_RECIPIENT = "Links in this email are tracked per recipient to measure engagement.";

/** The footer, the same for a cold email and for the probe that tests a Mailbox. */
export function optOutFooter(a: { senderName: string; postalAddress: string; unsubscribeUrl: string | null; trackedPerRecipient?: boolean }): string {
  return `--\n${a.senderName}\n${a.postalAddress}\n${a.trackedPerRecipient ? `${TRACKED_PER_RECIPIENT}\n` : ""}${REPLY_STOP}${a.unsubscribeUrl ? `\nUnsubscribe: ${a.unsubscribeUrl}` : ""}`;
}

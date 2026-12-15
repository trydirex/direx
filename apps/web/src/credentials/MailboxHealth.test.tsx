// SPDX-License-Identifier: AGPL-3.0-only
// A Mailbox's last seven days on its card: counts of what was sent and what came back, the
// provider's worst word, and nothing for an empty week or when the read failed.
import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { makeQueryClient } from "../api/query";
import { api } from "../client";
import { withQueries } from "../testing";
import { healthQuery } from "./actions";
import { healthLine, MailboxHealth } from "./MailboxHealth";

const W = "00000000-0000-4000-8000-0000000000aa";
const M = "00000000-0000-4000-8000-0000000000c1";
const reply = (status: number, body: unknown) => Promise.resolve({ ...(status < 400 ? { data: body } : { error: body }), response: new Response(null, { status }) });
const H = { days: 7, sent: 212, hardBounces: 3, unsubscribes: 1, optOutReplies: 1, providerLimits: 0, providerAbuse: 0, pauses: 0 };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("the line gives counts, not shares of the week's sends, and the provider's worst word when there is one", () => {
  expect(healthLine(H)).toBe("Last 7 days: 212 sent, 3 bounced, 2 asked to stop.");
  // Two older emails bouncing in a week of one send is two bounces, not 200%.
  expect(healthLine({ ...H, sent: 1, hardBounces: 2, unsubscribes: 0, optOutReplies: 0 })).toBe("Last 7 days: 1 sent, 2 bounced, 0 asked to stop.");
  expect(healthLine({ ...H, providerLimits: 2 })).toBe("Last 7 days: 212 sent, 3 bounced, 2 asked to stop, 2 over the provider's limit.");
  expect(healthLine({ ...H, providerLimits: 2, providerAbuse: 1 })).toBe("Last 7 days: 212 sent, 3 bounced, 2 asked to stop, 1 refused by the provider as spam.");
  // A week with no sends still shows what came back, such as bounces of older emails to a paused Mailbox.
  expect(healthLine({ ...H, sent: 0, unsubscribes: 0, optOutReplies: 0 })).toBe("Last 7 days: 0 sent, 3 bounced, 0 asked to stop.");
  expect(healthLine({ ...H, sent: 0, hardBounces: 0, unsubscribes: 0, optOutReplies: 0, providerAbuse: 1 })).toBe("Last 7 days: 0 sent, 0 bounced, 0 asked to stop, 1 refused by the provider as spam.");
  expect(healthLine({ ...H, sent: 0, hardBounces: 0, unsubscribes: 0, optOutReplies: 0, pauses: 1 })).toBeNull();
});

test("the card reads its own Mailbox's counts, and shows nothing when the read fails", async () => {
  const get = vi.spyOn(api, "GET").mockImplementation((() => reply(200, H)) as never);
  render(withQueries(<MailboxHealth workspaceId={W} credentialId={M} />));
  expect(await screen.findByText("Last 7 days: 212 sent, 3 bounced, 2 asked to stop.")).toBeTruthy();
  expect(get).toHaveBeenCalledWith("/api/w/{workspaceId}/outreach/mailboxes/{credentialId}/health", { params: { path: { workspaceId: W, credentialId: M } } });
  cleanup();
  vi.restoreAllMocks();
  const failing = vi.spyOn(api, "GET").mockImplementation((() => reply(500, { error: "boom" })) as never);
  const client = makeQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const { container } = render(<QueryClientProvider client={client}><MailboxHealth workspaceId={W} credentialId={M} /></QueryClientProvider>);
  // Only once the read has failed does an empty card say anything.
  await vi.waitFor(() => expect(client.getQueryState(healthQuery(W, M).queryKey)?.status).toBe("error"));
  expect(failing).toHaveBeenCalledTimes(1);
  expect(container.textContent).toBe("");
});

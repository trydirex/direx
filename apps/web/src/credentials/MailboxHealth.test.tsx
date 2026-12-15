// SPDX-License-Identifier: AGPL-3.0-only
// A Mailbox's last seven days on its card: shares of what was sent, the provider's worst word, and
// nothing before anything was sent or when the read failed.
import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { api } from "../client";
import { withQueries } from "../testing";
import { healthLine, MailboxHealth } from "./MailboxHealth";

const W = "00000000-0000-4000-8000-0000000000aa";
const M = "00000000-0000-4000-8000-0000000000c1";
const reply = (status: number, body: unknown) => Promise.resolve({ ...(status < 400 ? { data: body } : { error: body }), response: new Response(null, { status }) });
const H = { days: 7, sent: 212, hardBounces: 3, unsubscribes: 1, optOutReplies: 1, providerLimits: 0, providerAbuse: 0, pauses: 0 };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("the line gives shares of what was sent, and the provider's worst word when there is one", () => {
  expect(healthLine(H)).toBe("Last 7 days: 212 sent, 1.4% bounced, 0.9% asked to stop.");
  expect(healthLine({ ...H, providerLimits: 2 })).toBe("Last 7 days: 212 sent, 1.4% bounced, 0.9% asked to stop, 2 over the provider's limit.");
  expect(healthLine({ ...H, providerLimits: 2, providerAbuse: 1 })).toBe("Last 7 days: 212 sent, 1.4% bounced, 0.9% asked to stop, 1 refused by the provider as spam.");
  expect(healthLine({ ...H, sent: 0 })).toBeNull();
});

test("the card reads its own Mailbox's counts, and shows nothing when the read fails", async () => {
  const get = vi.spyOn(api, "GET").mockImplementation((() => reply(200, H)) as never);
  render(withQueries(<MailboxHealth workspaceId={W} credentialId={M} />));
  expect(await screen.findByText("Last 7 days: 212 sent, 1.4% bounced, 0.9% asked to stop.")).toBeTruthy();
  expect(get).toHaveBeenCalledWith("/api/w/{workspaceId}/outreach/mailboxes/{credentialId}/health", { params: { path: { workspaceId: W, credentialId: M } } });
  cleanup();
  vi.spyOn(api, "GET").mockImplementation((() => reply(500, { error: "boom" })) as never);
  const { container } = render(withQueries(<MailboxHealth workspaceId={W} credentialId={M} />));
  await vi.waitFor(() => expect(vi.mocked(api.GET)).toHaveBeenCalled());
  expect(container.textContent).toBe("");
});

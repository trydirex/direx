// SPDX-License-Identifier: AGPL-3.0-only
// A new Mailbox's ramp on its card: shown only while below its daily limit, and a person who may
// connect accounts can start one still at the floor higher.
import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "../client";
import { withQueries } from "../testing";
import { paceKey, rampKey } from "./actions";
import { MailboxRamp } from "./MailboxRamp";

const W = "00000000-0000-4000-8000-0000000000aa";
const M = "00000000-0000-4000-8000-0000000000c1";
const reply = (status: number, body: unknown) => Promise.resolve({ ...(status < 400 ? { data: body } : { error: body }), response: new Response(null, { status }) });
const NEW = { ramp: 20, dailyLimit: 50, mayEstablish: true };
const LINE = "New account: it sends at most 20 emails a day for now, rising after days without bounces up to its daily limit of 50.";
const BUTTON = { name: "Start higher, already established: Sales" };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("a new Mailbox says how much it sends for now, and pressing the button starts it higher", async () => {
  const get = vi.spyOn(api, "GET").mockImplementationOnce((() => reply(200, NEW)) as never).mockImplementationOnce((() => reply(200, { ...NEW, ramp: 50, dailyLimit: 100, mayEstablish: false })) as never);
  const post = vi.spyOn(api, "POST").mockImplementation((() => reply(200, { ok: true })) as never);
  render(withQueries(<MailboxRamp workspaceId={W} credentialId={M} name="Sales" mayEdit />));
  expect(await screen.findByText(LINE)).toBeTruthy();
  expect(get).toHaveBeenCalledWith("/api/w/{workspaceId}/outreach/mailboxes/{credentialId}/ramp", { params: { path: { workspaceId: W, credentialId: M } } });
  await userEvent.click(screen.getByRole("button", BUTTON));
  expect(post).toHaveBeenCalledWith("/api/w/{workspaceId}/outreach/mailboxes/{credentialId}/established", { params: { path: { workspaceId: W, credentialId: M } } });
  expect(await screen.findByText(/^New account: it sends at most 50 emails a day/)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

test("a refusal says why, and someone who can't connect accounts sees no button", async () => {
  vi.spyOn(api, "GET").mockImplementation((() => reply(200, NEW)) as never);
  const post = vi.spyOn(api, "POST").mockImplementationOnce((() => reply(409, { error: "not_at_floor" })) as never).mockImplementationOnce((() => reply(500, { error: "boom" })) as never);
  render(withQueries(<MailboxRamp workspaceId={W} credentialId={M} name="Sales" mayEdit />));
  await userEvent.click(await screen.findByRole("button", BUTTON));
  expect((await screen.findByRole("alert")).textContent).toBe("It has already moved off its starting pace or sent email, so it can't start higher now.");
  await userEvent.click(screen.getByRole("button", BUTTON));
  expect((await screen.findByRole("alert")).textContent).toBe("That didn't save. Try again.");
  expect(post).toHaveBeenCalledTimes(2);
  cleanup();
  render(withQueries(<MailboxRamp workspaceId={W} credentialId={M} name="Sales" mayEdit={false} />));
  expect(await screen.findByText(LINE)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

test("a Mailbox with no ramp, at its daily limit, or whose read failed shows nothing", async () => {
  for (const body of [{ ramp: null, dailyLimit: 50, mayEstablish: false }, { ramp: 50, dailyLimit: 50, mayEstablish: false }]) {
    vi.spyOn(api, "GET").mockImplementation((() => reply(200, body)) as never);
    const { container } = render(withQueries(<MailboxRamp workspaceId={W} credentialId={M} name="Sales" mayEdit />));
    await vi.waitFor(() => expect(vi.mocked(api.GET)).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(container.textContent).toBe("");
    cleanup();
    vi.restoreAllMocks();
  }
  vi.spyOn(api, "GET").mockImplementation((() => reply(500, { error: "boom" })) as never);
  const { container } = render(withQueries(<MailboxRamp workspaceId={W} credentialId={M} name="Sales" mayEdit />));
  await vi.waitFor(() => expect(vi.mocked(api.GET)).toHaveBeenCalled());
  expect(container.textContent).toBe("");
});

test("a request that throws says it didn't save", async () => {
  vi.spyOn(api, "GET").mockImplementation((() => reply(200, NEW)) as never);
  vi.spyOn(api, "POST").mockImplementation((() => Promise.reject(new Error("offline"))) as never);
  render(withQueries(<MailboxRamp workspaceId={W} credentialId={M} name="Sales" mayEdit />));
  await userEvent.click(await screen.findByRole("button", BUTTON));
  expect((await screen.findByRole("alert")).textContent).toBe("That didn't save. Try again.");
});

test("a refusal stays in view when the refreshed ramp no longer shows the line", async () => {
  vi.spyOn(api, "GET").mockImplementationOnce((() => reply(200, NEW)) as never).mockImplementation((() => reply(200, { ramp: 50, dailyLimit: 50, mayEstablish: false })) as never);
  vi.spyOn(api, "POST").mockImplementation((() => reply(409, { error: "not_at_floor" })) as never);
  render(withQueries(<MailboxRamp workspaceId={W} credentialId={M} name="Sales" mayEdit />));
  await userEvent.click(await screen.findByRole("button", BUTTON));
  await vi.waitFor(() => expect(screen.queryByText(LINE)).toBeNull());
  expect(screen.getByRole("alert").textContent).toBe("It has already moved off its starting pace or sent email, so it can't start higher now.");
});

test("saving a pace refreshes the ramp, whose key sits under the pace's", () => {
  expect(rampKey(W, M).slice(0, paceKey(W, M).length)).toEqual(paceKey(W, M));
});

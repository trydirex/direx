// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "vitest";
import { EXTENSIONS_VERSION, noDiscovery, noOAuthApps, noSendingPolicy, NotAvailable } from "./index";

test("with no discovery installed, estimating and searching both refuse with not_available", async () => {
  await expect(noDiscovery.estimate(["dentists in Leeds"], 50)).rejects.toMatchObject({ reason: "not_available" });
  await expect(noDiscovery.search("w", ["dentists in Leeds"], 50)).rejects.toBeInstanceOf(NotAvailable);
  expect(EXTENSIONS_VERSION).toBe(4);
});

test("with no OAuth apps installed, every connection gets none, so the server's own apps are used", async () => {
  expect(await noOAuthApps.apps({ workspaceId: "w", orgId: "o", connection: "google" })).toEqual([]);
});

test("with no sending policy installed, no Organization gets an extra limit", async () => {
  expect(await noSendingPolicy.limits({ orgId: "o", workspaceId: "w" })).toBeNull();
});

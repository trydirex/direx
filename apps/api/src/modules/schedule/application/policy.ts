// SPDX-License-Identifier: AGPL-3.0-only
// What an installed SendingPolicy says about a Workspace's Organization, read inside a check's
// transaction. With none installed, every Organization gets no extra limit.
import type { LedgerTx } from "../../ledger";
import type { SendingPolicy } from "../../extensions";
import { workspaceOrg } from "../adapters/mailbox-repo";

export type SendingLimits = (tx: LedgerTx, workspaceId: string) => Promise<{ orgDailyCeiling: number | null; standingRulesAllowed: boolean } | null>;

export const sendingLimits =
  (policy: SendingPolicy): SendingLimits =>
  async (tx, workspaceId) => {
    const orgId = await workspaceOrg(tx, workspaceId);
    return orgId ? policy.limits({ orgId, workspaceId }) : null;
  };

/** For the standing rules' check: whether the policy still lets a rule approve for this Workspace. */
export const rulesAllowed =
  (limits: SendingLimits) =>
  async (tx: LedgerTx, workspaceId: string): Promise<boolean> =>
    (await limits(tx, workspaceId))?.standingRulesAllowed ?? true;

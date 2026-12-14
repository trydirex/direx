// SPDX-License-Identifier: AGPL-3.0-only
import { insertOrganization, insertWorkspace, listDeletedWorkspaces, listMyWorkspaces, orgStanding } from "../adapters/repo";
import type { Admission } from "../domain/admission";

export { listDeletedWorkspaces, listMyWorkspaces };

/** Any signed-in user may create an Organization; they become Owner of its first Workspace. */
export async function createOrganization(userId: string, names: { orgName: string; workspaceName: string }, now = new Date()) {
  const { orgId, workspaceId } = await insertOrganization({ userId, ...names, now });
  return {
    organization: { id: orgId, name: names.orgName },
    workspace: { id: workspaceId, name: names.workspaceName, role: "owner" as const },
  };
}

/**
 * An Owner of a live Workspace in the Organization adds another Workspace to it and becomes its Owner.
 * Someone with no live Workspace there gets `not_found`, as the Organization is not theirs to see; a
 * member in another role gets `owner_required`. The Admission is asked last, so it only ever sees
 * Owners. Without `canCreateWorkspace` every Owner may.
 */
export async function createWorkspace(admission: Admission, userId: string, orgId: string, name: string, now = new Date()) {
  const standing = await orgStanding(userId, orgId);
  if (!standing) return { ok: false as const, reason: "not_found" as const };
  if (standing !== "owner") return { ok: false as const, reason: "owner_required" as const };
  if (admission.canCreateWorkspace && !(await admission.canCreateWorkspace(userId, orgId))) return { ok: false as const, reason: "cannot_create_workspace" as const };
  // ponytail: the Owner check and the insert are two transactions, so an Owner demoted between them
  // still gets this Workspace. One transaction needs a system definer that sees across Workspaces.
  const id = await insertWorkspace({ userId, orgId, name, now });
  return { ok: true as const, workspace: { id, name, role: "owner" as const } };
}

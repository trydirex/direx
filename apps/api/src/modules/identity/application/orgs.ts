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
 * member in another role gets `owner_required`. The Admission is asked after the first check, so it
 * only ever sees Owners, and outside the insert's transaction, so no lock waits on it. The insert checks
 * again under lock, so an Owner removed, demoted or left without a live Workspace in the meantime gets
 * the same answers. Without `canCreateWorkspace` every Owner may.
 */
export async function createWorkspace(admission: Admission, userId: string, orgId: string, name: string, now = new Date()) {
  const refusal = (standing: "member" | null) => ({ ok: false as const, reason: standing ? ("owner_required" as const) : ("not_found" as const) });
  const standing = await orgStanding(userId, orgId);
  if (standing !== "owner") return refusal(standing);
  if (admission.canCreateWorkspace && !(await admission.canCreateWorkspace(userId, orgId))) return { ok: false as const, reason: "cannot_create_workspace" as const };
  const r = await insertWorkspace({ userId, orgId, name, now });
  if (!r.ok) return refusal(r.standing);
  return { ok: true as const, workspace: { id: r.workspaceId, name, role: "owner" as const } };
}

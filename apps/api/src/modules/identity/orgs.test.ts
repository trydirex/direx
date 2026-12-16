// SPDX-License-Identifier: AGPL-3.0-only
// Organizations, the Workspace list and the request context (I4, I5, the 404 rule).
import { expect, test } from "vitest";
import { ownerClient } from "../../../../../test/db";
import { selfHostAdmission } from "./application/admission";
import { testIdentity } from "./test-auth";

const { signIn, call, createOrg, addMember } = testIdentity();

test("I4: a signed-in user creates an Organization and becomes Owner of its first Workspace", async () => {
  const cookie = await signIn();
  const created = await createOrg(cookie);
  expect(created.workspace.role).toBe("owner");

  const ws = await call(`/api/w/${created.workspace.id}`, cookie);
  expect(ws.status).toBe(200);
  expect(await ws.json()).toEqual({ workspace: { id: created.workspace.id, name: "Acme marketing", role: "owner" } });
});

test("I5: /api/me/workspaces lists exactly the caller's Workspaces", async () => {
  const [a, b] = [await signIn(), await signIn()];
  const a1 = await createOrg(a, "Alpha");
  const a2 = await createOrg(a, "Beta");
  await createOrg(b, "Other");

  const res = await call("/api/me/workspaces", a);
  const { workspaces } = (await res.json()) as { workspaces: { id: string; role: string; organization: { name: string } }[] };
  expect(workspaces.map((w) => w.id).sort()).toEqual([a1.workspace.id, a2.workspace.id].sort());
  expect(workspaces.map((w) => w.organization.name).sort()).toEqual(["Alpha", "Beta"]);
  expect(workspaces.every((w) => w.role === "owner")).toBe(true);
});

test("/api/me/deleted-workspaces lists only the caller's deleted Workspaces where they are Owner, until the purge starts", async () => {
  const [a, b] = [await signIn(), await signIn()];
  const live = await createOrg(a, "Live");
  const gone = await createOrg(a, "Gone");
  const purging = await createOrg(a, "Purging");
  const theirs = await createOrg(b, "Theirs");
  // An Admin of a deleted Workspace does not get its export, so it is not listed for them.
  const admin = await addMember(a, gone.workspace.id, "admin");
  for (const [cookie, id] of [[a, gone.workspace.id], [a, purging.workspace.id], [b, theirs.workspace.id]] as const)
    expect((await call(`/api/w/${id}`, cookie, { method: "DELETE" })).status).toBe(200);
  const db = await ownerClient();
  await db.query(`update workspaces set purging_at = now() where id = $1`, [purging.workspace.id]).finally(() => db.end());

  const res = await call("/api/me/deleted-workspaces", a);
  expect(res.status).toBe(200);
  const { workspaces } = (await res.json()) as { workspaces: { id: string; name: string; organization: { name: string }; deletedAt: string; purgeFrom: string }[] };
  expect(workspaces.map((w) => w.id)).toEqual([gone.workspace.id]);
  const [w] = workspaces;
  expect(w!.name).toBe("Gone marketing");
  expect(w!.organization.name).toBe("Gone");
  expect(Date.now() - Date.parse(w!.deletedAt)).toBeLessThan(60_000);
  expect(Date.parse(w!.purgeFrom) - Date.parse(w!.deletedAt)).toBe(30 * 86_400_000);
  expect(workspaces.map((x) => x.id)).not.toContain(live.workspace.id);

  const forAdmin = (await (await call("/api/me/deleted-workspaces", admin.cookie)).json()) as { workspaces: unknown[] };
  expect(forAdmin.workspaces).toEqual([]);
  const forB = (await (await call("/api/me/deleted-workspaces", b)).json()) as { workspaces: { id: string }[] };
  expect(forB.workspaces.map((x) => x.id)).toEqual([theirs.workspace.id]);
  expect((await call("/api/me/deleted-workspaces")).status).toBe(401);
});

test("a Workspace the caller is not a member of is 404, as is a malformed id", async () => {
  const [a, b] = [await signIn(), await signIn()];
  const theirs = await createOrg(b);
  expect((await call(`/api/w/${theirs.workspace.id}`, a)).status).toBe(404);
  expect((await call(`/api/w/${crypto.randomUUID()}`, a)).status).toBe(404);
  expect((await call("/api/w/not-a-uuid", a)).status).toBe(404);
});

test("without a session every identity route is 401", async () => {
  const b = await signIn();
  const { workspace } = await createOrg(b);
  expect((await call("/api/me/workspaces")).status).toBe(401);
  expect((await call("/api/orgs", undefined, { method: "POST", body: { name: "x", workspaceName: "y" } })).status).toBe(401);
  expect((await call(`/api/w/${workspace.id}`)).status).toBe(401);
});

test("names are required", async () => {
  const cookie = await signIn();
  const res = await call("/api/orgs", cookie, { method: "POST", body: { name: " ", workspaceName: "y" } });
  expect(res.status).toBe(400);
  // A request with no body at all is a 400 too, not a 500 from the NOT NULL name.
  expect((await call("/api/orgs", cookie, { method: "POST" })).status).toBe(400);
  const { organization } = await createOrg(cookie);
  expect((await call(`/api/orgs/${organization.id}/workspaces`, cookie, { method: "POST" })).status).toBe(400);
});

const addWorkspace = (cookie: string | undefined, orgId: string, name = "Second brand") =>
  call(`/api/orgs/${orgId}/workspaces`, cookie, { method: "POST", body: { name } });

test("an Owner adds a Workspace to their Organization and becomes its only member, as Owner", async () => {
  const a = await signIn();
  const first = await createOrg(a, "Agency");
  const admin = await addMember(a, first.workspace.id, "admin");

  const res = await addWorkspace(a, first.organization.id, "  Client B  ");
  expect(res.status).toBe(201);
  const { workspace } = (await res.json()) as { workspace: { id: string; name: string; role: string } };
  expect(workspace).toEqual({ id: expect.any(String), name: "Client B", role: "owner" });

  const mine = (await (await call("/api/me/workspaces", a)).json()) as { workspaces: { id: string; organization: { id: string } }[] };
  expect(mine.workspaces.find((w) => w.id === workspace.id)?.organization.id).toBe(first.organization.id);
  const members = (await (await call(`/api/w/${workspace.id}/members`, a)).json()) as { members: { role: string }[] };
  expect(members.members.map((m) => m.role)).toEqual(["owner"]);
  // Members of the first Workspace are not carried over.
  expect((await call(`/api/w/${workspace.id}`, admin.cookie)).status).toBe(404);
  const db = await ownerClient();
  const { rows } = await db.query(`select event from workspace_audit where workspace_id = $1`, [workspace.id]).finally(() => db.end());
  expect(rows).toEqual([{ event: "workspace.created" }]);
});

test("only an Owner of a live Workspace in the Organization may add one; others get 403 or 404", async () => {
  const [a, outsider] = [await signIn(), await signIn()];
  const { organization, workspace } = await createOrg(a, "Owned");
  const admin = await addMember(a, workspace.id, "admin");

  expect(await (await addWorkspace(admin.cookie, organization.id)).json()).toEqual({ error: "owner_required" });
  expect((await addWorkspace(admin.cookie, organization.id)).status).toBe(403);
  for (const orgId of [organization.id, crypto.randomUUID(), "not-a-uuid"]) {
    const res = await addWorkspace(outsider, orgId);
    expect(res.status).toBe(404);
  }
  expect((await addWorkspace(undefined, organization.id)).status).toBe(401);
  expect((await addWorkspace(a, organization.id, " ")).status).toBe(400);

  // Once its only Workspace is deleted, the Organization is gone to its Owner too.
  expect((await call(`/api/w/${workspace.id}`, a, { method: "DELETE" })).status).toBe(200);
  expect((await addWorkspace(a, organization.id)).status).toBe(404);
});

test("Admission.canCreateWorkspace is asked only for an Owner, with the Organization, and can refuse", async () => {
  const asked: [string, string][] = [];
  let allow = false;
  const capped = testIdentity({
    admission: { ...selfHostAdmission({ devMode: true }), canCreateWorkspace: async (userId, orgId) => (asked.push([userId, orgId]), allow) },
  });
  const a = await capped.signIn();
  const { organization, workspace } = await capped.createOrg(a, "Capped");
  const admin = await capped.addMember(a, workspace.id, "admin");
  const me = (await (await capped.call("/api/me", a)).json()) as { user: { id: string } };
  const add = (cookie: string) => capped.call(`/api/orgs/${organization.id}/workspaces`, cookie, { method: "POST", body: { name: "More" } });

  expect((await add(admin.cookie)).status).toBe(403);
  expect(asked).toEqual([]);
  const refused = await add(a);
  expect(refused.status).toBe(403);
  expect(await refused.json()).toEqual({ error: "cannot_create_workspace" });
  expect(asked).toEqual([[me.user.id, organization.id]]);
  allow = true;
  expect((await add(a)).status).toBe(201);
});

test("an Owner removed, demoted or left without a live Workspace after the first check gets no Workspace", async () => {
  // canCreateWorkspace runs between the first check and the insert, so each change lands in that window.
  let between = async () => {};
  const racing = testIdentity({ admission: { ...selfHostAdmission({ devMode: true }), canCreateWorkspace: async () => (await between(), true) } });
  const add = (cookie: string, orgId: string) => racing.call(`/api/orgs/${orgId}/workspaces`, cookie, { method: "POST", body: { name: "Late" } });
  const myWorkspaces = async (cookie: string) => ((await (await racing.call("/api/me/workspaces", cookie)).json()) as { workspaces: unknown[] }).workspaces.length;

  const a = await racing.signIn();
  const me = (await (await racing.call("/api/me", a)).json()) as { user: { id: string } };
  const { organization, workspace } = await racing.createOrg(a, "Raced");
  const other = await racing.addMember(a, workspace.id, "owner");
  const member = (to?: string) => racing.call(`/api/w/${workspace.id}/members/${me.user.id}`, other.cookie, to ? { method: "PATCH", body: { role: to } } : { method: "DELETE" });

  between = async () => void expect((await member("admin")).status).toBe(200);
  const demoted = await add(a, organization.id);
  expect(demoted.status).toBe(403);
  expect(await demoted.json()).toEqual({ error: "owner_required" });
  expect(await myWorkspaces(a)).toBe(1);

  between = async () => void expect((await member()).status).toBe(200);
  expect((await member("owner")).status).toBe(200);
  expect((await add(a, organization.id)).status).toBe(404);
  expect(await myWorkspaces(a)).toBe(0);

  const b = await racing.signIn();
  const own = await racing.createOrg(b, "Deleted");
  between = async () => void expect((await racing.call(`/api/w/${own.workspace.id}`, b, { method: "DELETE" })).status).toBe(200);
  expect((await add(b, own.organization.id)).status).toBe(404);
  expect(await myWorkspaces(b)).toBe(0);
});

test("a removal holding the Workspace lock makes the insert wait, and the insert sees it", async () => {
  const a = await signIn();
  const me = (await (await call("/api/me", a)).json()) as { user: { id: string } };
  const { organization, workspace } = await createOrg(a, "Locked");
  const blocker = await ownerClient();
  let running: ReturnType<typeof addWorkspace> | undefined;
  try {
    // As members.ts does: the Workspace row lock, then the change, not yet committed.
    await blocker.query("begin");
    const { rows } = await blocker.query("select pg_backend_pid() as pid from workspaces where id = $1 for update", [workspace.id]);
    await blocker.query("update workspace_members set role = 'admin' where workspace_id = $1 and user_id = $2", [workspace.id, me.user.id]);
    running = addWorkspace(a, organization.id);
    const waiting = async () => {
      const { rows: w } = await blocker.query("select exists(select from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as waiting", [rows[0].pid]);
      return w[0].waiting;
    };
    await expect.poll(waiting).toBe(true);
    await blocker.query("commit");
  } finally {
    await blocker.end();
    await running;
  }
  const res = await running!;
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({ error: "owner_required" });
  const db = await ownerClient();
  const { rows } = await db.query(`select count(*)::int as n from workspaces where org_id = $1`, [organization.id]).finally(() => db.end());
  expect(rows).toEqual([{ n: 1 }]);
});

test("a Workspace the caller becomes Owner of during the lock wait is locked before it counts", async () => {
  const a = await signIn();
  const me = (await (await call("/api/me", a)).json()) as { user: { id: string } };
  const { organization, workspace } = await createOrg(a, "Escape");
  const second = (await (await addWorkspace(a, organization.id)).json()) as { workspace: { id: string } };
  const [blocker, checker, other] = [await ownerClient(), await ownerClient(), await ownerClient()];
  const setRole = (client: typeof other, ws: string, role: string) =>
    client.query("update workspace_members set role = $3 where workspace_id = $1 and user_id = $2", [ws, me.user.id, role]);
  let standing: Promise<unknown> | undefined;
  try {
    await setRole(other, second.workspace.id, "admin");
    // A demotion in the first Workspace holds its lock, so the check waits there.
    await blocker.query("begin");
    const { rows } = await blocker.query("select pg_backend_pid() as pid from workspaces where id = $1 for update", [workspace.id]);
    await setRole(blocker, workspace.id, "admin");
    await checker.query("begin");
    standing = checker.query("select system.lock_org_standing($1, $2) as standing", [me.user.id, organization.id]);
    await expect.poll(async () => (await other.query(
      "select exists(select from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as waiting",
      [rows[0].pid],
    )).rows[0].waiting).toBe(true);
    // Meanwhile they become Owner of the second Workspace, then the demotion commits.
    await setRole(other, second.workspace.id, "owner");
    await blocker.query("commit");
    expect(((await standing) as { rows: { standing: string }[] }).rows).toEqual([{ standing: "owner" }]);
    // The second Workspace counted, so it is locked until the checking transaction ends.
    await expect(other.query("select 1 from workspaces where id = $1 for update nowait", [second.workspace.id])).rejects.toMatchObject({ code: "55P03" });
  } finally {
    await blocker.end();
    await standing?.catch(() => {});
    await checker.end();
    await other.end();
  }
});

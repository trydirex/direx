-- system.lock_org_standing (0178) locked the Workspaces the user owned in its first statement's snapshot,
-- then counted Owner rows in any live Workspace. If the user was made Owner of another Workspace while
-- the lock wait ran, the recheck counted that Workspace without holding its lock, so its demotion or
-- deletion could commit before the insert. Now only Owner rows in locked Workspaces count. Owner rows
-- found elsewhere get locked in a further pass, and the check runs again. A pass repeats only when the
-- user became Owner of an unlocked Workspace since the last read. Returns 'owner', 'member' (a live membership in another role) or null.
CREATE OR REPLACE FUNCTION system.lock_org_standing(p_user uuid, p_org uuid)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  v_locked uuid[] := '{}';
  v_new uuid[];
  v_standing text;
BEGIN
  LOOP
    -- In id order within a pass. Shared locks never wait on each other.
    SELECT coalesce(array_agg(s.id), '{}') INTO v_new FROM (
      SELECT w.id FROM public.workspaces w
        WHERE w.org_id = p_org AND w.deleted_at IS NULL AND w.id <> ALL (v_locked)
          AND EXISTS (SELECT 1 FROM public.workspace_members m WHERE m.workspace_id = w.id AND m.user_id = p_user AND m.role = 'owner')
        ORDER BY w.id
        FOR SHARE OF w
    ) s;
    v_locked := v_locked || v_new;
    -- A new statement, so it sees every change that held one of these locks before this pass took it.
    SELECT CASE
        WHEN bool_or(m.role = 'owner' AND w.id = ANY (v_locked)) THEN 'owner'
        WHEN bool_or(m.role = 'owner') THEN 'retry'
        WHEN count(*) > 0 THEN 'member'
      END INTO v_standing
      FROM public.workspace_members m JOIN public.workspaces w ON w.id = m.workspace_id
      WHERE m.user_id = p_user AND w.org_id = p_org AND w.deleted_at IS NULL;
    IF v_standing IS DISTINCT FROM 'retry' THEN
      RETURN v_standing;
    END IF;
  END LOOP;
END
$$;

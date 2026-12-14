-- Adding a Workspace to an Organization needs the caller to be an Owner of a live Workspace there,
-- read in the transaction that inserts it. Role changes, removals and Workspace deletion each hold the
-- Workspace row lock while they write, so this takes that lock, shared, on every live Workspace in the
-- Organization the user owns, then reads their standing again in a new statement. A change that got
-- the lock first has committed by then and is seen; one that comes later waits for the insert.
-- Returns 'owner', 'member' (a live membership in another role) or null.
CREATE FUNCTION system.lock_org_standing(p_user uuid, p_org uuid)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  v_standing text;
BEGIN
  -- In id order, so two of these never wait on each other.
  PERFORM 1 FROM public.workspaces w
    WHERE w.org_id = p_org AND w.deleted_at IS NULL
      AND EXISTS (SELECT 1 FROM public.workspace_members m WHERE m.workspace_id = w.id AND m.user_id = p_user AND m.role = 'owner')
    ORDER BY w.id
    FOR SHARE OF w;
  SELECT CASE WHEN bool_or(m.role = 'owner') THEN 'owner' WHEN count(*) > 0 THEN 'member' END INTO v_standing
    FROM public.workspace_members m JOIN public.workspaces w ON w.id = m.workspace_id
    WHERE m.user_id = p_user AND w.org_id = p_org AND w.deleted_at IS NULL;
  RETURN v_standing;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION system.lock_org_standing(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION system.lock_org_standing(uuid, uuid) TO direx_app;

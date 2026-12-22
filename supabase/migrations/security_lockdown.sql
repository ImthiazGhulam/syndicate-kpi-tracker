-- Security lockdown: closes tables and functions that were open to every login.
--
-- BEFORE RUNNING: replace REPLACE_WITH_ADMIN_EMAIL below with the admin login email.
-- Do that in the Supabase SQL Editor only. Do not commit the real address.
-- Everything runs in one transaction, so if any step fails nothing changes.

BEGIN;

-- 1. Who counts as admin. RLS is on with no policies, so the API cannot read or edit it.
CREATE TABLE IF NOT EXISTS app_admins (
  email TEXT PRIMARY KEY CHECK (email = lower(email))
);
ALTER TABLE app_admins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app_admins FROM anon, authenticated;

INSERT INTO app_admins (email) VALUES (lower(trim('REPLACE_WITH_ADMIN_EMAIL')))
ON CONFLICT DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM app_admins WHERE email NOT LIKE '%_@_%') THEN
    RAISE EXCEPTION 'Replace REPLACE_WITH_ADMIN_EMAIL with the admin login email first';
  END IF;
END $$;

-- 2. Helpers for the policies below
CREATE OR REPLACE FUNCTION is_app_admin() RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.app_admins WHERE email = lower(auth.jwt() ->> 'email')
  );
$$;

CREATE OR REPLACE FUNCTION owns_client(target UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.clients
    WHERE id = target AND lower(email) = lower(auth.jwt() ->> 'email')
  );
$$;

REVOKE EXECUTE ON FUNCTION is_app_admin(), owns_client(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION is_app_admin(), owns_client(UUID) TO authenticated, service_role;

-- 3. Remove every existing policy on these tables. Policies add together, so one
--    leftover open policy would undo the new ones.
DO $$
DECLARE p RECORD;
BEGIN
  FOR p IN
    SELECT tablename, policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename IN (
      'sales_scripts', 'sales_call_reviews', 'unshakeable_playbook', 'ai_accelerator',
      'lead_magnets', 'magnetise_drafts', 'admin_daily_checklist',
      'war_map_task_completions', 'war_map_task_exclusions')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, p.tablename);
  END LOOP;
END $$;

-- 4. Clients reach their own rows, the admin reaches all. Tables that do not
--    exist in this database are skipped.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'sales_scripts', 'sales_call_reviews', 'unshakeable_playbook', 'ai_accelerator', 'lead_magnets']
  LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY "Own rows or admin" ON public.%I FOR ALL TO authenticated
         USING (owns_client(client_id) OR is_app_admin())
         WITH CHECK (owns_client(client_id) OR is_app_admin())', t);
  END LOOP;

  -- These two hang off war_map_tasks. Admin only if that table has no client_id column.
  FOREACH t IN ARRAY ARRAY['war_map_task_completions', 'war_map_task_exclusions']
  LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY "Admin" ON public.%I FOR ALL TO authenticated
      USING (is_app_admin()) WITH CHECK (is_app_admin())', t);
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'war_map_tasks'
                 AND column_name = 'client_id' AND data_type = 'uuid') THEN
      EXECUTE format('CREATE POLICY "Own rows" ON public.%I FOR ALL TO authenticated
        USING (EXISTS (SELECT 1 FROM public.war_map_tasks w WHERE w.id = task_id AND owns_client(w.client_id)))
        WITH CHECK (EXISTS (SELECT 1 FROM public.war_map_tasks w WHERE w.id = task_id AND owns_client(w.client_id)))', t);
    END IF;
  END LOOP;

  IF to_regclass('public.magnetise_drafts') IS NOT NULL THEN
    ALTER TABLE public.magnetise_drafts ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "Own rows" ON public.magnetise_drafts FOR ALL TO authenticated
      USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
    CREATE POLICY "Admin read" ON public.magnetise_drafts FOR SELECT TO authenticated
      USING (is_app_admin());
  END IF;

  IF to_regclass('public.admin_daily_checklist') IS NOT NULL THEN
    ALTER TABLE public.admin_daily_checklist ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "Admin only" ON public.admin_daily_checklist FOR ALL TO authenticated
      USING (is_app_admin()) WITH CHECK (is_app_admin());
  END IF;
END $$;

-- 5. delete_client_cascade bypasses RLS and could be called straight from a browser.
--    Only the server (service role) may run it now.
DO $$
DECLARE f REGPROCEDURE;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p
           WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'delete_client_cascade'
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

COMMIT;

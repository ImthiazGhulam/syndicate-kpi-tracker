-- Security lockdown, part 2. Run after security_lockdown.sql.
--
-- These tables had rules such as "admin_read" whose condition was just "true",
-- which let anyone holding the site's public key read them, and in some cases
-- edit them. Clients now reach their own rows and the admin reaches all.
-- Nothing to edit before running. If any step fails nothing changes.

BEGIN;

-- Stop if part 1 has not run, or was given an email that is not the working admin login
DO $$
BEGIN
  IF to_regclass('public.app_admins') IS NULL THEN
    RAISE EXCEPTION 'Run security_lockdown.sql first';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies p JOIN app_admins a ON strpos(lower(p.qual), quote_literal(a.email)) > 0
    WHERE p.schemaname = 'public' AND p.tablename = 'clients'
  ) THEN
    RAISE EXCEPTION 'The email in app_admins does not match the admin email in the rules on the clients table';
  END IF;
END $$;

DO $$
DECLARE
  own_tables TEXT[] := ARRAY[
    'daily_kpis', 'daily_pulse', 'evening_pulse', 'identity_change', 'lead_activity_log', 'leads',
    'life_design', 'mini_adventures', 'misogi_milestones', 'misogi_recurring_blocks', 'days_off',
    'monthly_review', 'offer_playbooks', 'premium_position', 'projects', 'wealth_wired'];
  child_tables TEXT[] := ARRAY['project_tasks', 'offer_playbook_versions'];
  admin_tables TEXT[] := ARRAY['competitors', 'competitor_posts'];
  t TEXT;
  p RECORD;
  parent TEXT;
  link TEXT;
  rule TEXT;
BEGIN
  FOREACH t IN ARRAY own_tables || child_tables || admin_tables
  LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;

    -- Policies add together, so every old one has to go
    FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = t LOOP
      EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, t);
    END LOOP;

    IF t = ANY (own_tables) THEN
      rule := 'is_app_admin() OR owns_client(client_id)';
    ELSIF t = ANY (child_tables) THEN
      -- These belong to whoever owns the parent project or playbook
      parent := CASE t WHEN 'project_tasks' THEN 'projects' ELSE 'offer_playbooks' END;
      link := CASE t WHEN 'project_tasks' THEN 'project_id' ELSE 'playbook_id' END;
      rule := format(
        'is_app_admin() OR EXISTS (SELECT 1 FROM public.%I x WHERE x.id = %I.%I AND owns_client(x.client_id))',
        parent, t, link);
    ELSE
      rule := 'is_app_admin()';
    END IF;

    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (%s) WITH CHECK (%s)',
      CASE WHEN t = ANY (admin_tables) THEN 'Admin only' ELSE 'Own rows or admin' END, t, rule, rule);
  END LOOP;
END $$;

COMMIT;

-- Anything still worth checking. "onboard_insert" on clients is expected: it is
-- what lets new people register.
SELECT 'open rule' AS issue, tablename::text AS item, policyname::text AS detail, cmd AS action
FROM pg_policies
WHERE schemaname = 'public' AND roles <> '{service_role}'
  AND (qual IN ('true', '(auth.role() = ''authenticated''::text)')
    OR with_check IN ('true', '(auth.role() = ''authenticated''::text)'))
UNION ALL
SELECT 'table with no protection', relname::text, '', ''
FROM pg_class
WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND NOT relrowsecurity
UNION ALL
SELECT 'view that skips table rules', relname::text, '', ''
FROM pg_class
WHERE relnamespace = 'public'::regnamespace AND relkind = 'v'
  AND NOT coalesce(reloptions::text ~ 'security_invoker=(true|on|1)', false)
UNION ALL
SELECT 'function anyone can call', proname::text, 'skips table rules', ''
FROM pg_proc
WHERE pronamespace = 'public'::regnamespace AND prosecdef AND prorettype <> 'trigger'::regtype
  AND has_function_privilege('anon', oid, 'EXECUTE')
UNION ALL
SELECT 'file upload rule', policyname::text, coalesce(with_check, qual), cmd
FROM pg_policies
WHERE schemaname = 'storage' AND tablename = 'objects' AND cmd <> 'SELECT'
ORDER BY 1, 2;

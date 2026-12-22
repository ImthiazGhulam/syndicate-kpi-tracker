-- Security lockdown, part 3. Run after parts 1 and 2. Nothing to edit first.
--
-- Closes the last three open tables, and stops clients deleting or adding files
-- in each other's image folders. If any step fails nothing changes.

BEGIN;

DO $$
DECLARE
  t TEXT;
  p RECORD;
BEGIN
  FOREACH t IN ARRAY ARRAY['war_map_tasks', 'war_map_weekly', 'weekly_review']
  LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = t LOOP
      EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, t);
    END LOOP;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY "Own rows or admin" ON public.%I FOR ALL TO authenticated
      USING (is_app_admin() OR owns_client(client_id))
      WITH CHECK (is_app_admin() OR owns_client(client_id))', t);
  END LOOP;
END $$;

-- The app saves images as <client id>/<file name>
CREATE OR REPLACE FUNCTION owns_client_folder(path TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.clients
    WHERE id::text = split_part(path, '/', 1) AND lower(email) = lower(auth.jwt() ->> 'email')
  );
$$;
REVOKE EXECUTE ON FUNCTION owns_client_folder(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION owns_client_folder(TEXT) TO authenticated, service_role;

DROP POLICY IF EXISTS "clients_upload_page_images" ON storage.objects;
CREATE POLICY "clients_upload_page_images" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'page-images' AND (public.is_app_admin() OR public.owns_client_folder(name)));

DROP POLICY IF EXISTS "clients_delete_own_page_images" ON storage.objects;
CREATE POLICY "clients_delete_own_page_images" ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'page-images' AND (public.is_app_admin() OR public.owns_client_folder(name)));

COMMIT;

-- Anything still worth checking. "onboard_insert" on clients is expected: it is
-- what lets new people register. The two file rules should mention owns_client_folder.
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

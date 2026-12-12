-- Retire platform-owned document transport after the independent service cutover.
-- @package @vxture/database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-12
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '20s';

-- ===========================================================================
-- Populated history needs an explicit, independently verified backup receipt.
-- These settings carry operational evidence, not authority to execute DDL.
-- ===========================================================================
DO $retire$
DECLARE
 session_oid oid := to_regclass('product.office_sessions');
 guard_oid oid := to_regprocedure('product.guard_office_session()');
 product_oid oid := to_regclass('product.products');
 schema_oid oid := (SELECT oid FROM pg_namespace WHERE nspname='product');
 shape jsonb;
 row_count bigint;
 rows_digest text;
 expected_rows text := current_setting('vxture.office_retirement_rows_sha256',true);
 backup_digest text := current_setting('vxture.office_retirement_backup_sha256',true);
 expected_guard text := $guard$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'OFFICE_SESSION_IMMUTABLE'; END IF;
 IF (to_jsonb(NEW)-'callback_events') IS DISTINCT FROM (to_jsonb(OLD)-'callback_events')
 OR jsonb_typeof(NEW.callback_events) IS DISTINCT FROM 'array'
 OR jsonb_array_length(NEW.callback_events)<jsonb_array_length(OLD.callback_events)
 OR EXISTS(SELECT 1 FROM jsonb_array_elements(OLD.callback_events) WITH ORDINALITY old_event(value,pos)
 WHERE NEW.callback_events->(old_event.pos::integer-1) IS DISTINCT FROM old_event.value)
 THEN RAISE EXCEPTION 'OFFICE_SESSION_IMMUTABLE'; END IF;
 RETURN NEW;
END $guard$;
BEGIN
 IF to_regclass('product.office_profiles') IS NOT NULL
 THEN RAISE EXCEPTION 'OFFICE_RETIRE_LEGACY_SCHEMA'; END IF;
 IF guard_oid IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
  WHERE p.oid=guard_oid AND l.lanname='plpgsql'
   AND p.prorettype='trigger'::regtype AND p.pronargs=0
   AND p.prokind='f' AND NOT p.prosecdef AND NOT p.proleakproof
   AND p.proconfig=ARRAY['search_path=pg_catalog']::text[]
   AND regexp_replace(p.prosrc,'[[:space:]]','','g')=
     regexp_replace(expected_guard,'[[:space:]]','','g'))
 THEN RAISE EXCEPTION 'OFFICE_RETIRE_GUARD_DRIFT'; END IF;

 IF session_oid IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM pg_class WHERE oid=session_oid
   AND relnamespace=schema_oid AND relkind='r' AND relpersistence='p'
   AND NOT relispartition AND NOT relrowsecurity AND NOT relforcerowsecurity
   AND reloptions IS NULL)
  THEN RAISE EXCEPTION 'OFFICE_RETIRE_TABLE_DRIFT'; END IF;
  LOCK TABLE product.office_sessions IN ACCESS EXCLUSIVE MODE;
  IF to_regclass('product.office_sessions') IS DISTINCT FROM session_oid
  THEN RAISE EXCEPTION 'OFFICE_RETIRE_IDENTITY_CHANGED'; END IF;
  SELECT jsonb_agg(jsonb_build_array(a.attnum,a.attname,
    format_type(a.atttypid,a.atttypmod),a.attnotnull,
    pg_get_expr(d.adbin,d.adrelid),a.attidentity,a.attgenerated,a.attisdropped)
    ORDER BY a.attnum) INTO shape
  FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
  WHERE a.attrelid=session_oid AND a.attnum>0;
  IF shape IS DISTINCT FROM '[
   [1,"id","uuid",true,null,"","",false],
   [2,"product_id","uuid",true,null,"","",false],
   [3,"context","jsonb",true,null,"","",false],
   [4,"resource_id","character varying(128)",true,null,"","",false],
   [5,"resource_version","character varying(128)",true,null,"","",false],
   [6,"document_key","character varying(64)",true,null,"","",false],
   [7,"mode","character varying(4)",true,null,"","",false],
   [8,"save_callback_url","character varying(4096)",true,null,"","",false],
   [9,"callback_events","jsonb",true,"''[]''::jsonb","","",false],
   [10,"created_at","timestamp with time zone",true,"now()","","",false]]'::jsonb
  THEN RAISE EXCEPTION 'OFFICE_RETIRE_COLUMN_DRIFT'; END IF;
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid=session_oid AND contype<>'n')<>4
   OR EXISTS(SELECT 1 FROM pg_constraint c WHERE c.conrelid=session_oid AND c.contype<>'n'
    AND (c.condeferrable OR c.condeferred OR NOT c.convalidated OR c.conparentid<>0 OR NOT (
     (c.conname='office_sessions_pkey' AND c.contype='p' AND c.conkey=ARRAY[1]::smallint[])
     OR (c.conname='office_sessions_product_id_fkey' AND c.contype='f'
       AND c.conkey=ARRAY[2]::smallint[] AND c.confrelid=product_oid
       AND c.confkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=product_oid
         AND attname='id' AND NOT attisdropped)]::smallint[]
       AND c.confupdtype='a' AND c.confdeltype='a' AND c.confmatchtype='s')
     OR (c.conname='office_sessions_mode_check' AND c.contype='c'
       AND c.conkey=ARRAY[7]::smallint[] AND NOT c.connoinherit
       AND regexp_replace(pg_get_expr(c.conbin,c.conrelid),'[[:space:]()]','','g')=
        'mode::text=ANYARRAY[''view''::charactervarying,''edit''::charactervarying]::text[]')
     OR (c.conname='office_sessions_callback_events_check' AND c.contype='c'
       AND c.conkey=ARRAY[9]::smallint[] AND NOT c.connoinherit
       AND regexp_replace(pg_get_expr(c.conbin,c.conrelid),'[[:space:]()]','','g')=
        'jsonb_typeofcallback_events=''array''::text')
    )))
  THEN RAISE EXCEPTION 'OFFICE_RETIRE_CONSTRAINT_DRIFT'; END IF;
  IF (SELECT count(*) FROM pg_index WHERE indrelid=session_oid)<>1
   OR (SELECT count(*) FROM pg_trigger WHERE tgrelid=session_oid AND NOT tgisinternal)<>1
   OR NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=session_oid
     AND NOT tgisinternal AND tgname='office_session_immutable'
     AND tgtype=27 AND tgenabled='O' AND tgfoid=guard_oid)
   OR EXISTS(SELECT 1 FROM pg_inherits WHERE inhrelid=session_oid OR inhparent=session_oid)
   OR EXISTS(SELECT 1 FROM pg_rewrite WHERE ev_class=session_oid)
   OR EXISTS(SELECT 1 FROM pg_policy WHERE polrelid=session_oid)
   OR EXISTS(SELECT 1 FROM pg_constraint WHERE confrelid=session_oid)
   OR EXISTS(SELECT 1 FROM pg_depend WHERE classid='pg_class'::regclass
     AND objid=session_oid AND deptype='e')
  THEN RAISE EXCEPTION 'OFFICE_RETIRE_DEPENDENCY'; END IF;
  IF EXISTS(
   SELECT 1 FROM pg_class c
   CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
   LEFT JOIN pg_roles r ON r.oid=a.grantee
   WHERE c.oid=session_oid AND (a.grantor<>c.relowner OR a.is_grantable OR NOT coalesce((
    a.grantee=c.relowner
    OR (r.rolname IN ('platform_svc','svc_platform_api') AND a.privilege_type IN ('SELECT','INSERT'))
    OR (r.rolname='reporting_ro' AND a.privilege_type='SELECT')
   ),false))) OR EXISTS(
    SELECT 1 FROM pg_attribute c JOIN pg_class tab ON tab.oid=c.attrelid
    CROSS JOIN LATERAL aclexplode(c.attacl) a
    LEFT JOIN pg_roles r ON r.oid=a.grantee
    WHERE c.attrelid=session_oid AND (a.grantor<>tab.relowner OR a.is_grantable OR NOT coalesce((
     (r.rolname='platform_svc' AND a.privilege_type='UPDATE' AND c.attnum BETWEEN 2 AND 9)
     OR (r.rolname='svc_platform_api' AND a.privilege_type='UPDATE' AND c.attnum=9)
    ),false)))
  THEN RAISE EXCEPTION 'OFFICE_RETIRE_ACL_DRIFT'; END IF;

  SELECT count(*),encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(s) ORDER BY id),'[]'::jsonb)::text,'UTF8')),'hex')
    INTO row_count,rows_digest FROM product.office_sessions s;
  IF row_count>0 THEN
   IF expected_rows IS NULL OR expected_rows!~'^[a-f0-9]{64}$'
     OR backup_digest IS NULL OR backup_digest!~'^[a-f0-9]{64}$'
   THEN RAISE EXCEPTION 'OFFICE_RETIRE_BACKUP_REQUIRED'; END IF;
   IF expected_rows<>rows_digest
   THEN RAISE EXCEPTION 'OFFICE_RETIRE_ROWS_CHANGED'; END IF;
   -- Collaboration may bind several sessions to one document key. The newest
   -- actual callback for every key must confirm final save or unchanged close.
   IF EXISTS(
    SELECT 1 FROM (SELECT DISTINCT product_id,document_key FROM product.office_sessions) k
    LEFT JOIN LATERAL (
     SELECT e.value->>'status' AS status FROM product.office_sessions s
     CROSS JOIN LATERAL jsonb_array_elements(s.callback_events) e(value)
     WHERE s.product_id=k.product_id AND s.document_key=k.document_key
     ORDER BY e.value->>'receivedAt' DESC,s.created_at DESC LIMIT 1
    ) last_event ON true
    WHERE last_event.status IS NULL OR last_event.status NOT IN ('2','4'))
   THEN RAISE EXCEPTION 'OFFICE_RETIRE_NOT_FINALIZED'; END IF;
  END IF;

  -- Default RESTRICT preserves any unexpected dependent object; never CASCADE.
  DROP TABLE product.office_sessions;
 END IF;
 IF guard_oid IS NOT NULL THEN DROP FUNCTION product.guard_office_session(); END IF;
 -- This column was added to the service grant solely for old Office origins.
 -- Other client metadata and generic identity signing remain available.
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='svc_platform_api') THEN
  REVOKE SELECT(redirect_uris) ON appoidc.oidc_clients FROM svc_platform_api;
 END IF;
 IF to_regclass('product.office_sessions') IS NOT NULL
  OR to_regprocedure('product.guard_office_session()') IS NOT NULL
 THEN RAISE EXCEPTION 'OFFICE_RETIRE_INCOMPLETE'; END IF;
END $retire$;
COMMIT;

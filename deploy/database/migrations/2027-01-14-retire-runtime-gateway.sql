-- Retire only the unchanged, unused transitional runtime enrollment and role.
-- @package @vxture/database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-10
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';

-- ===========================================================================
-- An empty table is insufficient: unexpected structure or role use must survive.
-- ===========================================================================
DO $retire$
DECLARE
 profile_oid oid;
 product_oid oid := to_regclass('product.products');
 schema_oid oid := (SELECT oid FROM pg_namespace WHERE nspname='product');
 database_oid oid := (SELECT oid FROM pg_database WHERE datname=current_database());
 runtime_oid oid;
 role_row record;
 executor_oid oid := (SELECT oid FROM pg_roles WHERE rolname=current_user);
 manager_memberships jsonb;
 columns_found jsonb;
 constraint_count integer;
 product_columns smallint[];
BEGIN
 SELECT oid INTO profile_oid FROM pg_class
 WHERE relnamespace=schema_oid AND relname='runtime_gateway_profiles';
 IF profile_oid IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM pg_class WHERE oid=profile_oid
    AND relkind='r' AND relpersistence='p' AND NOT relispartition
    AND NOT relrowsecurity AND NOT relforcerowsecurity AND reloptions IS NULL)
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_TABLE_KIND_DRIFT'; END IF;
  LOCK TABLE product.runtime_gateway_profiles IN ACCESS EXCLUSIVE MODE;
  IF to_regclass('product.runtime_gateway_profiles') IS DISTINCT FROM profile_oid
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_TABLE_IDENTITY_CHANGED'; END IF;
  SELECT jsonb_agg(jsonb_build_array(a.attnum,a.attname,
    format_type(a.atttypid,a.atttypmod),a.attnotnull,
    pg_get_expr(d.adbin,d.adrelid),a.attidentity,a.attgenerated,a.attisdropped)
    ORDER BY a.attnum) INTO columns_found
  FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
  WHERE a.attrelid=profile_oid AND a.attnum>0;
  IF columns_found IS DISTINCT FROM '[
    [1,"product_id","uuid",true,null,"","",false],
    [2,"release_channel","character varying(8)",true,null,"","",false],
    [3,"capability","character varying(128)",true,null,"","",false],
    [4,"product_client_id","character varying(64)",true,null,"","",false],
    [5,"endpoint_code","character varying(128)",true,null,"","",false],
    [6,"enabled","boolean",true,"false","","",false]]'::jsonb
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_COLUMN_DRIFT'; END IF;
  IF EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=profile_oid
    AND attnum BETWEEN 2 AND 5 AND attcollation<>'pg_catalog."default"'::regcollation)
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_COLUMN_DRIFT'; END IF;
  SELECT count(*) INTO constraint_count FROM pg_constraint
  WHERE conrelid=profile_oid AND contype<>'n';
  IF constraint_count<>4 OR EXISTS(
   SELECT 1 FROM pg_constraint c WHERE c.conrelid=profile_oid AND c.contype<>'n' AND
    (c.condeferrable OR c.condeferred OR NOT c.convalidated OR c.conparentid<>0 OR NOT (
      (c.conname='runtime_gateway_profiles_pkey' AND c.contype='p'
       AND c.conkey=ARRAY[1,2,3]::smallint[])
      OR (c.conname='runtime_gateway_profiles_product_id_fkey' AND c.contype='f'
       AND c.conkey=ARRAY[1]::smallint[] AND c.confrelid=product_oid
       AND c.confkey=ARRAY[(SELECT attnum FROM pg_attribute
         WHERE attrelid=product_oid AND attname='id' AND NOT attisdropped)]::smallint[]
       AND c.confupdtype='a' AND c.confdeltype='a' AND c.confmatchtype='s')
      OR (c.conname='runtime_gateway_profiles_release_channel_check' AND c.contype='c'
       AND c.conkey=ARRAY[2]::smallint[] AND NOT c.connoinherit
       AND regexp_replace(pg_get_expr(c.conbin,c.conrelid),'[[:space:]()]','','g')=
         'release_channel::text=''stable''::text')
      OR (c.conname='runtime_gateway_profiles_capability_check' AND c.contype='c'
       AND c.conkey=ARRAY[3]::smallint[] AND NOT c.connoinherit
       AND regexp_replace(pg_get_expr(c.conbin,c.conrelid),'[[:space:]()]','','g')=
         'capability::text~''^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$''::text')
    )))
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_CONSTRAINT_DRIFT'; END IF;
  -- PostgreSQL 18 also catalogs the six original NOT NULL column constraints.
  IF EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=profile_oid AND contype='n'
    AND (cardinality(conkey)<>1 OR conkey[1] NOT BETWEEN 1 AND 6
      OR condeferrable OR condeferred OR NOT convalidated OR conparentid<>0))
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_CONSTRAINT_DRIFT'; END IF;
  IF (SELECT count(*) FROM pg_index WHERE indrelid=profile_oid)<>1 OR NOT EXISTS(
   SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
   JOIN pg_am am ON am.oid=c.relam
   WHERE i.indrelid=profile_oid AND c.relname='runtime_gateway_profiles_pkey'
    AND i.indisprimary AND i.indisunique AND i.indisvalid AND i.indisready
    AND i.indnatts=3 AND i.indnkeyatts=3 AND i.indkey::text='1 2 3'
    AND i.indoption::text='0 0 0'
    AND i.indexprs IS NULL AND i.indpred IS NULL AND am.amname='btree')
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_INDEX_DRIFT'; END IF;
  IF EXISTS(SELECT 1 FROM pg_inherits WHERE inhrelid=profile_oid OR inhparent=profile_oid)
   OR EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=profile_oid AND NOT tgisinternal)
   OR EXISTS(SELECT 1 FROM pg_rewrite WHERE ev_class=profile_oid)
   OR EXISTS(SELECT 1 FROM pg_policy WHERE polrelid=profile_oid)
   OR EXISTS(SELECT 1 FROM pg_depend WHERE classid='pg_class'::regclass
     AND objid=profile_oid AND deptype='e')
   OR EXISTS(SELECT 1 FROM pg_constraint WHERE confrelid=profile_oid)
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_TABLE_DEPENDENCY'; END IF;
  IF EXISTS(SELECT 1 FROM ONLY product.runtime_gateway_profiles)
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_PROFILES_NOT_EMPTY'; END IF;
  -- This fixed allowlist comes from Jan10 plus the original DDL97/98 grants.
  -- Check it even when the retired role is absent; unrelated ACLs imply new use.
  IF EXISTS(
   SELECT 1 FROM pg_class c
   CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
   LEFT JOIN pg_roles grantee ON grantee.oid=a.grantee
   WHERE c.oid=profile_oid AND (a.grantor<>c.relowner OR a.is_grantable OR NOT coalesce((
     (a.grantee=c.relowner AND a.privilege_type IN
       ('SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN'))
     OR (grantee.rolname='platform_svc' AND a.privilege_type IN ('SELECT','INSERT','DELETE'))
     OR (grantee.rolname='svc_admin_bff' AND a.privilege_type IN ('SELECT','INSERT','UPDATE','DELETE'))
     OR (grantee.rolname IN ('reporting_ro','svc_runtime_gateway','svc_auth_bff','svc_console_bff','svc_platform_api')
       AND a.privilege_type='SELECT')
   ),false)))
   OR EXISTS(
    SELECT 1 FROM pg_attribute c JOIN pg_class t ON t.oid=c.attrelid
    CROSS JOIN LATERAL aclexplode(c.attacl) a
    LEFT JOIN pg_roles grantee ON grantee.oid=a.grantee
    WHERE c.attrelid=profile_oid AND (a.grantor<>t.relowner OR a.is_grantable
      OR grantee.rolname IS DISTINCT FROM 'platform_svc'
      OR a.privilege_type<>'UPDATE' OR c.attnum NOT IN (4,5,6)))
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_PROFILE_ACL_DRIFT'; END IF;
 END IF;

 -- ==========================================================================
 -- Roles are cluster-wide; never clean grants in another database implicitly.
 -- ==========================================================================
 SELECT * INTO role_row FROM pg_roles WHERE rolname='svc_runtime_gateway';
 runtime_oid := role_row.oid;
 IF runtime_oid IS NOT NULL THEN
  IF role_row.rolcanlogin OR role_row.rolsuper OR role_row.rolcreatedb
   OR role_row.rolcreaterole OR role_row.rolreplication OR role_row.rolbypassrls
   OR NOT role_row.rolinherit OR role_row.rolconnlimit<>-1
   OR role_row.rolvaliduntil IS NOT NULL OR role_row.rolconfig IS NOT NULL
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_ROLE_ATTRIBUTES'; END IF;
  SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.roleid,m.member,m.grantor),'[]'::jsonb)
    INTO manager_memberships FROM pg_auth_members m
    WHERE m.roleid=runtime_oid OR m.member=runtime_oid OR m.grantor=runtime_oid;
  -- PG18 gives a non-superuser creator ADMIN, without inheritance or SET ROLE.
  -- Keep that exact owner-management row until DROP ROLE; revoking it first
  -- would remove the executor's authority to retire its own unused role.
  IF jsonb_array_length(manager_memberships)>1 OR EXISTS(
    SELECT 1 FROM pg_auth_members m
    WHERE (m.roleid=runtime_oid OR m.member=runtime_oid OR m.grantor=runtime_oid)
      AND NOT (m.roleid=runtime_oid AND m.member=executor_oid AND m.grantor=10
        AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option
        AND EXISTS(SELECT 1 FROM pg_roles WHERE oid=10 AND rolsuper)
        AND EXISTS(SELECT 1 FROM pg_roles WHERE oid=executor_oid
          AND rolcreaterole AND NOT rolsuper)
        AND EXISTS(SELECT 1 FROM pg_namespace WHERE oid=schema_oid AND nspowner=executor_oid)
        AND EXISTS(SELECT 1 FROM pg_class WHERE oid=product_oid AND relowner=executor_oid)
        AND (profile_oid IS NULL OR EXISTS(
          SELECT 1 FROM pg_class WHERE oid=profile_oid AND relowner=executor_oid))))
   OR EXISTS(SELECT 1 FROM pg_db_role_setting WHERE setrole=runtime_oid)
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_ROLE_MEMBERSHIP_OR_SETTINGS'; END IF;
  IF EXISTS(SELECT 1 FROM pg_stat_activity WHERE usesysid=runtime_oid)
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_ROLE_ACTIVE'; END IF;
  IF EXISTS(SELECT 1 FROM pg_shdepend WHERE refclassid='pg_authid'::regclass
    AND refobjid=runtime_oid AND dbid<>database_oid)
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_ROLE_CROSS_DATABASE_DEPENDENCY'; END IF;
  SELECT array_agg(attnum ORDER BY attnum) INTO product_columns FROM pg_attribute
  WHERE attrelid=product_oid AND attname IN ('id','product_code','status','deleted_at')
    AND NOT attisdropped;
  IF cardinality(product_columns) IS DISTINCT FROM 4
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_PRODUCTS_SHAPE'; END IF;
  IF EXISTS(SELECT 1 FROM pg_shdepend WHERE refclassid='pg_authid'::regclass
    AND refobjid=runtime_oid AND NOT (dbid=database_oid AND deptype='a' AND (
      (classid='pg_namespace'::regclass AND objid=schema_oid AND objsubid=0)
      OR (classid='pg_class'::regclass AND profile_oid IS NOT NULL AND objid=profile_oid AND objsubid=0)
      OR (classid='pg_class'::regclass AND objid=product_oid AND objsubid=ANY(product_columns)))))
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_ROLE_UNEXPECTED_DEPENDENCY'; END IF;
  IF EXISTS(SELECT 1 FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
    WHERE (a.grantee=runtime_oid AND (n.oid<>schema_oid OR a.privilege_type<>'USAGE' OR a.is_grantable))
      OR a.grantor=runtime_oid)
   OR EXISTS(SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
    WHERE (a.grantee=runtime_oid AND (c.oid IS DISTINCT FROM profile_oid
      OR a.privilege_type<>'SELECT' OR a.is_grantable)) OR a.grantor=runtime_oid)
   OR EXISTS(SELECT 1 FROM pg_attribute c CROSS JOIN LATERAL aclexplode(c.attacl) a
    WHERE (a.grantee=runtime_oid AND (c.attrelid<>product_oid
      OR c.attnum<>ALL(product_columns) OR a.privilege_type<>'SELECT' OR a.is_grantable))
      OR a.grantor=runtime_oid)
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_ROLE_ACL_DRIFT'; END IF;

  IF profile_oid IS NOT NULL THEN
   REVOKE SELECT ON product.runtime_gateway_profiles FROM svc_runtime_gateway;
  END IF;
  REVOKE SELECT(id,product_code,status,deleted_at) ON product.products FROM svc_runtime_gateway;
  REVOKE USAGE ON SCHEMA product FROM svc_runtime_gateway;
 END IF;

 -- Default RESTRICT catches unknown dependent views/types without erasing them.
 IF profile_oid IS NOT NULL THEN DROP TABLE product.runtime_gateway_profiles; END IF;
 IF runtime_oid IS NOT NULL THEN
  IF (SELECT oid FROM pg_roles WHERE rolname='svc_runtime_gateway') IS DISTINCT FROM runtime_oid
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_ROLE_IDENTITY_CHANGED'; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles r WHERE r.oid=runtime_oid
      AND to_jsonb(r)=to_jsonb(role_row))
    OR (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.roleid,m.member,m.grantor),'[]'::jsonb)
      FROM pg_auth_members m WHERE m.roleid=runtime_oid OR m.member=runtime_oid OR m.grantor=runtime_oid)
      IS DISTINCT FROM manager_memberships
    OR EXISTS(SELECT 1 FROM pg_db_role_setting WHERE setrole=runtime_oid)
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_ROLE_CHANGED'; END IF;
  IF EXISTS(SELECT 1 FROM pg_shdepend WHERE refclassid='pg_authid'::regclass AND refobjid=runtime_oid)
  THEN RAISE EXCEPTION 'RUNTIME_RETIRE_ROLE_DEPENDENCY_REMAINS'; END IF;
  DROP ROLE svc_runtime_gateway;
 END IF;
 IF to_regclass('product.runtime_gateway_profiles') IS NOT NULL
   OR EXISTS(SELECT 1 FROM pg_roles WHERE rolname='svc_runtime_gateway')
 THEN RAISE EXCEPTION 'RUNTIME_RETIRE_INCOMPLETE'; END IF;
END $retire$;
COMMIT;

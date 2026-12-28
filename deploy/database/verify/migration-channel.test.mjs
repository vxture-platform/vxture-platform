/**
 * migration-channel.test.mjs - Full history replay and cutover gates on private PostgreSQL.
 * @package @vxture/repo
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-11-20
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Duplex } from "node:stream";
import {
  readdirSync,
  readFileSync,
  existsSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { compareSchemaCatalogs, schemaCatalogSql } from "./schema-parity.mjs";
import { officeRetirementRegression } from "./office-retirement.test.mjs";

// ===========================================================================
// Never inherit connection strings or connect to an existing Docker network.
// ===========================================================================
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const runId = randomUUID();
const container = `codex-voucher-s04-${runId.slice(0, 12)}`;
const env = { NODE_ENV: "test", TZ: "UTC", LC_ALL: "C" };
for (const [key, value] of Object.entries(process.env))
  if (
    /^(path|pathext|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata)$/i.test(
      key,
    )
  )
    env[key] = value;
const bash =
  process.platform === "win32"
    ? [
        "D:/Program Files/Git/bin/bash.exe",
        "C:/Program Files/Git/bin/bash.exe",
      ].find(existsSync)
    : "bash";
assert.ok(
  bash,
  "Git Bash is required for the real migration planner on Windows",
);
const read = (path) => readFileSync(resolve(root, path), "utf8");
function command(program, args, input, timeout = 60000, extraEnv = {}) {
  return spawnSync(program, args, {
    cwd: root,
    env: { ...env, ...extraEnv },
    input,
    encoding: "utf8",
    timeout,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
}
function docker(args, input) {
  return command("docker", args, input);
}
function ok(result) {
  assert.equal(
    result.status,
    0,
    (result.stderr.slice(-12000) + "\n" + result.stdout.slice(-6000)).trim() ||
      result.error?.message,
  );
  return result.stdout.trim();
}
function sql(db, input, extra = []) {
  return docker(
    [
      "exec",
      "-i",
      container,
      "psql",
      "-X",
      "-qAt",
      "-U",
      "postgres",
      "-d",
      db,
      "-v",
      "ON_ERROR_STOP=1",
      ...extra,
    ],
    input,
  );
}
const identitySql =
  "SELECT encode(sha256(convert_to(current_database() || E'\\n' || coalesce(inet_server_addr()::text,'local') || E'\\n' || coalesce(inet_server_port()::text,'local') || E'\\n' || current_user,'UTF8')),'hex');";
const migrations = readdirSync(resolve(root, "deploy/database/migrations"))
  .filter((name) => name.endsWith(".sql"))
  .sort();
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function facts(db) {
  return JSON.parse(
    ok(
      sql(
        db,
        `SELECT jsonb_build_object(
    'cospace_capacities',(SELECT jsonb_agg(jsonb_build_object('plan',p.plan_code,'quota',pc.quota,'tier',pc.tier) ORDER BY p.plan_code)
      FROM product.plan_components pc JOIN product.plan_versions pv ON pv.id=pc.plan_version_id
      JOIN product.plans p ON p.id=pv.plan_id WHERE p.plan_code IN ('cospace-pro','cospace-business')),
    'credits',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM billing.credits t),
    'payments',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM billing.payments t),
    'invoices',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM billing.invoices t),
    'transactions',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM billing.transactions t),
    'vouchers',(SELECT jsonb_agg(to_jsonb(t)-ARRAY['assigned_tenant_id','claimed_at','claim_token_digest','claim_key_version','replacement_of_redemption_id','funding_order_id','funding_payment_id'] ORDER BY id) FROM promotion.vouchers t));`,
      ),
    ),
  );
}

// ===========================================================================
// Only these private legacy fixtures predate the Dec27 settlement dependency.
// ===========================================================================
function removeFutureSettlementFixture(db) {
  assert.ok(["upgraded", "parity_legacy"].includes(db));
  ok(
    sql(
      db,
      `BEGIN;
       LOCK TABLE metering.operations_settlements IN ACCESS EXCLUSIVE MODE;
       DO $$ BEGIN
         IF EXISTS(SELECT 1 FROM metering.operations_settlements)
           OR NOT EXISTS(SELECT 1 FROM pg_constraint
             WHERE conrelid='metering.operations_settlements'::regclass
               AND contype='f' AND conparentid=0
               AND confrelid='metering.usage_events'::regclass
               AND pg_get_constraintdef(oid)='FOREIGN KEY (usage_event_id, usage_event_created_at) REFERENCES metering.usage_events(id, created_at)')
         THEN RAISE EXCEPTION 'PRIVATE_LEGACY_SETTLEMENT_FIXTURE_DRIFT'; END IF;
       END $$;
       DROP TABLE metering.operations_settlements;
       COMMIT;`,
    ),
  );
}

// ===========================================================================
// The retired role is cluster-wide; keep old-state fixtures strictly sequential.
// ===========================================================================
async function runtimeRetirementRegression(t) {
  const historical = read(
    "deploy/database/migrations/2027-01-10-runtime-gateway.sql",
  );
  assert.equal(
    createHash("sha256").update(historical).digest("hex"),
    "3f2ab98ee16223c83fc06c08f1ab4ec5f1b5a9d680fb65351662290a2158625e",
    "The historical runtime migration must remain unchanged",
  );
  const retirement = read(
    "deploy/database/migrations/2027-01-14-retire-runtime-gateway.sql",
  );
  const db = "runtime_retirement";
  const peer = "runtime_retirement_peer";
  const executor = "runtime_retirement_owner";
  const alternateGrantor = "runtime_retirement_grantor";
  const sqlAs = (user, input) =>
    docker(
      [
        "exec",
        "-i",
        container,
        "psql",
        "-X",
        "-qAt",
        "-U",
        user,
        "-d",
        db,
        "-v",
        "ON_ERROR_STOP=1",
      ],
      input,
    );
  const absent = (name) =>
    assert.equal(
      ok(
        sql(
          name,
          "SELECT to_regclass('product.runtime_gateway_profiles') IS NULL " +
            "AND NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='svc_runtime_gateway');",
        ),
      ),
      "t",
    );
  const snapshot = () => {
    const profilePresent =
      ok(
        sql(
          db,
          "SELECT to_regclass('product.runtime_gateway_profiles') IS NOT NULL;",
        ),
      ) === "t";
    return ok(
      sql(
        db,
        `SELECT jsonb_build_object(
          'rows',${profilePresent ? "(SELECT coalesce(jsonb_agg(to_jsonb(p)),'[]') FROM product.runtime_gateway_profiles p)" : "NULL"},
          'profile',(SELECT jsonb_build_array(oid,relowner) FROM pg_class
            WHERE oid=to_regclass('product.runtime_gateway_profiles')),
          'schemaOwner',(SELECT nspowner FROM pg_namespace WHERE nspname='product'),
          'productsOwner',(SELECT relowner FROM pg_class WHERE oid='product.products'::regclass),
          'products',(SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM product.products p),
          'columns',(SELECT jsonb_agg(to_jsonb(a) ORDER BY attnum) FROM pg_attribute a
            WHERE attrelid=to_regclass('product.runtime_gateway_profiles') AND attnum>0),
          'constraints',(SELECT jsonb_agg(to_jsonb(c) ORDER BY oid) FROM pg_constraint c
            WHERE conrelid=to_regclass('product.runtime_gateway_profiles')),
          'indexes',(SELECT jsonb_agg(to_jsonb(i) ORDER BY indexrelid) FROM pg_index i
            WHERE indrelid=to_regclass('product.runtime_gateway_profiles')),
          'tableAcl',(SELECT relacl FROM pg_class WHERE oid=to_regclass('product.runtime_gateway_profiles')),
          'schemaAcl',(SELECT nspacl FROM pg_namespace WHERE nspname='product'),
          'productAcl',(SELECT relacl FROM pg_class WHERE oid='product.products'::regclass),
          'productColumns',(SELECT jsonb_agg(jsonb_build_array(attname,attacl) ORDER BY attnum)
            FROM pg_attribute WHERE attrelid='product.products'::regclass AND attnum>0),
          'role',(SELECT to_jsonb(r) FROM pg_roles r WHERE rolname='svc_runtime_gateway'),
          'testRoles',(SELECT jsonb_agg(to_jsonb(r) ORDER BY rolname) FROM pg_roles r
            WHERE rolname IN ('${executor}','${alternateGrantor}')),
          'settings',(SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY setdatabase,setrole),'[]')
            FROM pg_db_role_setting s WHERE setrole=(SELECT oid FROM pg_roles WHERE rolname='svc_runtime_gateway')),
          'members',(SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY roleid,member,grantor),'[]')
            FROM pg_auth_members m WHERE roleid=(SELECT oid FROM pg_roles WHERE rolname='svc_runtime_gateway')
              OR member=(SELECT oid FROM pg_roles WHERE rolname='svc_runtime_gateway')
              OR grantor=(SELECT oid FROM pg_roles WHERE rolname='svc_runtime_gateway')),
          'dependencies',(SELECT coalesce(jsonb_agg(to_jsonb(d) ORDER BY dbid,classid,objid,objsubid),'[]')
            FROM pg_shdepend d WHERE refclassid='pg_authid'::regclass
              AND refobjid=(SELECT oid FROM pg_roles WHERE rolname='svc_runtime_gateway')));`,
      ),
    );
  };
  const reject = (source, reason, execute = (input) => sql(db, input)) => {
    const before = snapshot();
    const result = execute(source);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr + result.stdout, new RegExp(reason));
    assert.equal(
      snapshot(),
      before,
      "A refusal must preserve rows, roles and ACLs",
    );
  };
  const withFixture = async (work) => {
    assert.equal(
      ok(
        sql(
          "postgres",
          "SELECT NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='svc_runtime_gateway');",
        ),
      ),
      "t",
    );
    ok(sql("postgres", `CREATE DATABASE ${db};`));
    try {
      ok(
        sql(
          db,
          `CREATE SCHEMA product;
           CREATE TABLE product.products(id uuid PRIMARY KEY,product_code varchar(64),status text,deleted_at timestamptz);
           INSERT INTO product.products(id,product_code,status) VALUES('${id(198001)}','retirement-fixture','active');`,
        ),
      );
      ok(sql(db, historical));
      await work();
    } finally {
      // Drop only this test's database before retiring its cluster role.
      ok(sql("postgres", `DROP DATABASE ${db};`));
      ok(sql("postgres", "DROP ROLE IF EXISTS svc_runtime_gateway;"));
    }
  };
  const removeRuntimeRole = () =>
    ok(
      sql(
        db,
        `REVOKE SELECT ON product.runtime_gateway_profiles FROM svc_runtime_gateway;
         REVOKE SELECT(id,product_code,status,deleted_at) ON product.products FROM svc_runtime_gateway;
         REVOKE USAGE ON SCHEMA product FROM svc_runtime_gateway;
         DROP ROLE svc_runtime_gateway;`,
      ),
    );
  await t.test(
    "original empty enrollment retires and two no-op replays agree",
    () =>
      withFixture(() => {
        const products = ok(sql(db, "TABLE product.products;"));
        ok(sql(db, retirement));
        absent(db);
        ok(sql(db, retirement));
        ok(sql(db, retirement));
        absent(db);
        assert.equal(ok(sql(db, "TABLE product.products;")), products);
      }),
  );
  for (const missing of ["role", "table"])
    await t.test(`retirement tolerates an already absent ${missing}`, () =>
      withFixture(() => {
        if (missing === "table")
          ok(sql(db, "DROP TABLE product.runtime_gateway_profiles;"));
        else removeRuntimeRole();
        ok(sql(db, retirement));
        absent(db);
      }),
    );

  // Use an actual non-superuser login to verify creator management grants.
  const withCreatorFixture = async (profilePresent, work) => {
    assert.equal(
      ok(
        sql(
          "postgres",
          `SELECT NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname IN
            ('svc_runtime_gateway','${executor}','${alternateGrantor}'));`,
        ),
      ),
      "t",
    );
    ok(
      sql(
        "postgres",
        `CREATE ROLE ${executor} LOGIN NOSUPERUSER NOCREATEDB CREATEROLE
          NOREPLICATION NOBYPASSRLS;`,
      ),
    );
    try {
      ok(sql("postgres", `CREATE DATABASE ${db} OWNER ${executor};`));
      ok(
        sqlAs(
          executor,
          `CREATE SCHEMA product;
           CREATE TABLE product.products(id uuid PRIMARY KEY,product_code varchar(64),status text,deleted_at timestamptz);
           INSERT INTO product.products(id,product_code,status) VALUES('${id(198001)}','retirement-fixture','active');`,
        ),
      );
      ok(sqlAs(executor, historical));
      if (!profilePresent)
        ok(sqlAs(executor, "DROP TABLE product.runtime_gateway_profiles;"));
      const { runtimeOid, ...shape } = JSON.parse(
        ok(
          sqlAs(
            executor,
            `SELECT jsonb_build_object(
              'currentUser',current_user,'sessionUser',session_user,
              'major',current_setting('server_version_num')::integer/10000,
              'superuser',(SELECT rolsuper FROM pg_roles WHERE rolname=current_user),
              'createRole',(SELECT rolcreaterole FROM pg_roles WHERE rolname=current_user),
              'schemaOwned',(SELECT nspowner=current_user::regrole FROM pg_namespace WHERE nspname='product'),
              'productsOwned',(SELECT relowner=current_user::regrole FROM pg_class WHERE oid='product.products'::regclass),
              'profileOwned',${profilePresent ? "(SELECT relowner=current_user::regrole FROM pg_class WHERE oid='product.runtime_gateway_profiles'::regclass)" : "to_regclass('product.runtime_gateway_profiles') IS NULL"},
              'runtimeOid',(SELECT oid::bigint FROM pg_roles WHERE rolname='svc_runtime_gateway'),
              'members',(SELECT jsonb_agg(jsonb_build_object(
                'roleIsRuntime',m.roleid=r.oid,'memberIsExecutor',m.member=current_user::regrole,
                'grantor',m.grantor::bigint,'bootstrapSuperuser',EXISTS(SELECT 1 FROM pg_roles WHERE oid=m.grantor AND oid=10 AND rolsuper),
                'admin',m.admin_option,'inherit',m.inherit_option,'set',m.set_option)
                ORDER BY m.roleid,m.member,m.grantor)
                FROM pg_auth_members m JOIN pg_roles r ON r.rolname='svc_runtime_gateway'
                WHERE m.roleid=r.oid OR m.member=r.oid OR m.grantor=r.oid));`,
          ),
        ),
      );
      assert.ok(Number.isInteger(runtimeOid) && runtimeOid > 0);
      assert.deepEqual(shape, {
        currentUser: executor,
        sessionUser: executor,
        major: 18,
        superuser: false,
        createRole: true,
        schemaOwned: true,
        productsOwned: true,
        profileOwned: true,
        members: [
          {
            roleIsRuntime: true,
            memberIsExecutor: true,
            grantor: 10,
            bootstrapSuperuser: true,
            admin: true,
            inherit: false,
            set: false,
          },
        ],
      });
      await work({ execute: (source) => sqlAs(executor, source), runtimeOid });
    } finally {
      // Keep the creator's ADMIN until DROP ROLE; postgres owns fixture cleanup.
      ok(sql("postgres", `DROP DATABASE IF EXISTS ${db};`));
      ok(
        sql(
          "postgres",
          `DROP ROLE IF EXISTS svc_runtime_gateway;
           DROP ROLE IF EXISTS ${alternateGrantor};
           DROP ROLE ${executor};`,
        ),
      );
    }
  };
  const creatorDrifts = [
    [
      "ADMIN disabled",
      `GRANT svc_runtime_gateway TO ${executor} WITH ADMIN FALSE, INHERIT FALSE, SET FALSE;`,
    ],
    [
      "INHERIT enabled",
      `GRANT svc_runtime_gateway TO ${executor} WITH ADMIN TRUE, INHERIT TRUE, SET FALSE;`,
    ],
    [
      "SET enabled",
      `GRANT svc_runtime_gateway TO ${executor} WITH ADMIN TRUE, INHERIT FALSE, SET TRUE;`,
    ],
    [
      "different member",
      `REVOKE svc_runtime_gateway FROM ${executor} GRANTED BY postgres;
       GRANT svc_runtime_gateway TO platform_svc WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;`,
    ],
    [
      "multiple members",
      "GRANT svc_runtime_gateway TO platform_svc WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;",
    ],
    [
      "different schema owner",
      `ALTER SCHEMA product OWNER TO platform_svc;
       GRANT platform_svc TO ${executor} WITH INHERIT TRUE, SET FALSE;`,
    ],
    [
      "different product owner",
      "ALTER TABLE product.products OWNER TO postgres;",
    ],
    ["executor without CREATEROLE", `ALTER ROLE ${executor} NOCREATEROLE;`],
    ["superuser executor", `ALTER ROLE ${executor} SUPERUSER;`],
  ];
  for (const profilePresent of [true, false]) {
    const state = profilePresent ? "present" : "absent";
    await t.test(
      `a real PG18 non-superuser creator retires with profile ${state}`,
      () =>
        withCreatorFixture(profilePresent, ({ execute, runtimeOid }) => {
          const products = ok(sql(db, "TABLE product.products;"));
          ok(execute(retirement));
          absent(db);
          assert.equal(
            ok(
              sql(
                db,
                `SELECT NOT EXISTS(SELECT 1 FROM pg_auth_members
                  WHERE roleid=${runtimeOid} OR member=${runtimeOid} OR grantor=${runtimeOid});`,
              ),
            ),
            "t",
            "DROP ROLE must remove its creator ADMIN relationship",
          );
          ok(execute(retirement));
          ok(execute(retirement));
          absent(db);
          assert.equal(ok(sql(db, "TABLE product.products;")), products);
        }),
    );
    for (const [name, source] of creatorDrifts)
      await t.test(`refuses PG18 creator ${name} with profile ${state}`, () =>
        withCreatorFixture(profilePresent, ({ execute }) => {
          ok(sql(db, source));
          reject(retirement, "ROLE_MEMBERSHIP_OR_SETTINGS", execute);
        }),
      );
    await t.test(
      `refuses a different executor for the PG18 creator with profile ${state}`,
      () =>
        withCreatorFixture(profilePresent, () => {
          reject(retirement, "ROLE_MEMBERSHIP_OR_SETTINGS");
        }),
    );
    await t.test(
      `refuses a non-bootstrap creator grantor with profile ${state}`,
      () =>
        withCreatorFixture(profilePresent, ({ execute }) => {
          ok(
            sql(
              db,
              `CREATE ROLE ${alternateGrantor} LOGIN SUPERUSER;
               GRANT svc_runtime_gateway TO ${alternateGrantor} WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
               REVOKE svc_runtime_gateway FROM ${executor} GRANTED BY postgres;`,
            ),
          );
          ok(
            sqlAs(
              alternateGrantor,
              `GRANT svc_runtime_gateway TO ${executor} WITH ADMIN TRUE, INHERIT FALSE, SET FALSE
                GRANTED BY ${alternateGrantor};`,
            ),
          );
          assert.equal(
            ok(
              sql(
                db,
                `SELECT count(*)=2 AND bool_and(admin_option AND NOT inherit_option AND NOT set_option AND (
                    (member='${alternateGrantor}'::regrole AND grantor=10)
                    OR (member='${executor}'::regrole AND grantor='${alternateGrantor}'::regrole)))
                  FROM pg_auth_members WHERE roleid='svc_runtime_gateway'::regrole;`,
              ),
            ),
            "t",
            "A real non-bootstrap GRANT retains its required ADMIN chain",
          );
          reject(retirement, "ROLE_MEMBERSHIP_OR_SETTINGS", execute);
        }),
    );
  }
  await t.test("refuses a different profile owner for the PG18 creator", () =>
    withCreatorFixture(true, ({ execute }) => {
      // Inherited ownership reaches the guard without an earlier LOCK denial.
      ok(
        sql(
          db,
          `ALTER TABLE product.runtime_gateway_profiles OWNER TO platform_svc;
           GRANT platform_svc TO ${executor} WITH INHERIT TRUE, SET FALSE;`,
        ),
      );
      reject(retirement, "ROLE_MEMBERSHIP_OR_SETTINGS", execute);
    }),
  );
  await t.test(
    "SET ROLE retains the matching creator's effective ownership",
    () =>
      withCreatorFixture(true, () => {
        ok(sql(db, `SET ROLE ${executor};\n${retirement}`));
        absent(db);
      }),
  );
  // Fixed old grants are permitted; new use blocks retirement even without its role.
  const profileAclDrifts = [
    [
      "extra service role",
      "GRANT SELECT ON product.runtime_gateway_profiles TO svc_website_bff;",
    ],
    [
      "PUBLIC table access",
      "GRANT SELECT ON product.runtime_gateway_profiles TO PUBLIC;",
    ],
    [
      "PUBLIC column access",
      "GRANT SELECT(enabled) ON product.runtime_gateway_profiles TO PUBLIC;",
    ],
    [
      "unexpected service column",
      "GRANT SELECT(enabled) ON product.runtime_gateway_profiles TO svc_auth_bff;",
    ],
    [
      "grant option",
      "GRANT SELECT ON product.runtime_gateway_profiles TO svc_admin_bff WITH GRANT OPTION;",
    ],
    [
      "non-owner grantor",
      "GRANT USAGE ON SCHEMA product TO svc_admin_bff; GRANT SELECT ON product.runtime_gateway_profiles TO svc_admin_bff WITH GRANT OPTION; SET ROLE svc_admin_bff; GRANT SELECT ON product.runtime_gateway_profiles TO reporting_ro; RESET ROLE;",
    ],
  ];
  for (const runtimePresent of [true, false]) {
    await t.test(
      `accepts only the historical profile ACLs with role ${runtimePresent ? "present" : "absent"}`,
      () =>
        withFixture(() => {
          if (!runtimePresent) removeRuntimeRole();
          ok(
            sql(
              db,
              `GRANT SELECT,INSERT,DELETE ON product.runtime_gateway_profiles TO platform_svc;
          GRANT SELECT,INSERT,UPDATE,DELETE ON product.runtime_gateway_profiles TO svc_admin_bff;
          GRANT SELECT ON product.runtime_gateway_profiles TO reporting_ro,svc_auth_bff,svc_console_bff,svc_platform_api;`,
            ),
          );
          ok(sql(db, retirement));
          absent(db);
        }),
    );
    for (const [name, source] of profileAclDrifts)
      await t.test(
        `refuses profile ${name} with role ${runtimePresent ? "present" : "absent"}`,
        () =>
          withFixture(() => {
            if (!runtimePresent) removeRuntimeRole();
            ok(sql(db, source));
            reject(retirement, "RUNTIME_RETIRE_PROFILE_ACL_DRIFT");
          }),
      );
  }
  for (const enabled of [false, true])
    await t.test(
      `a populated ${enabled ? "enabled" : "disabled"} profile blocks retirement`,
      () =>
        withFixture(() => {
          ok(
            sql(
              db,
              `INSERT INTO product.runtime_gateway_profiles VALUES
             ('${id(198001)}','stable','chat','fixture-client','fixture-endpoint',${enabled});`,
            ),
          );
          reject(retirement, "RUNTIME_RETIRE_PROFILES_NOT_EMPTY");
        }),
    );
  const drifts = [
    [
      "extra column",
      "ALTER TABLE product.runtime_gateway_profiles ADD COLUMN drift text;",
      "COLUMN_DRIFT",
    ],
    [
      "changed default",
      "ALTER TABLE product.runtime_gateway_profiles ALTER COLUMN enabled SET DEFAULT true;",
      "COLUMN_DRIFT",
    ],
    [
      "changed check",
      "ALTER TABLE product.runtime_gateway_profiles DROP CONSTRAINT runtime_gateway_profiles_release_channel_check;",
      "CONSTRAINT_DRIFT",
    ],
    [
      "extra index",
      "CREATE INDEX runtime_drift_idx ON product.runtime_gateway_profiles(enabled);",
      "INDEX_DRIFT",
    ],
    [
      "user trigger",
      "CREATE FUNCTION product.runtime_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$; CREATE TRIGGER runtime_drift BEFORE INSERT ON product.runtime_gateway_profiles FOR EACH ROW EXECUTE FUNCTION product.runtime_trigger();",
      "TABLE_DEPENDENCY",
    ],
    [
      "dependent view",
      "CREATE VIEW product.runtime_drift_view AS SELECT * FROM product.runtime_gateway_profiles;",
      "depend",
    ],
    [
      "dependent FK",
      "CREATE TABLE product.runtime_drift_fk (product_id uuid,release_channel varchar(8),capability varchar(128),FOREIGN KEY(product_id,release_channel,capability) REFERENCES product.runtime_gateway_profiles);",
      "TABLE_DEPENDENCY",
    ],
    ["login role", "ALTER ROLE svc_runtime_gateway LOGIN;", "ROLE_ATTRIBUTES"],
    [
      "elevated role",
      "ALTER ROLE svc_runtime_gateway CREATEDB;",
      "ROLE_ATTRIBUTES",
    ],
    [
      "role membership",
      "GRANT svc_runtime_gateway TO platform_svc;",
      "ROLE_MEMBERSHIP_OR_SETTINGS",
    ],
    [
      "inherited membership",
      "GRANT reporting_ro TO svc_runtime_gateway;",
      "ROLE_MEMBERSHIP_OR_SETTINGS",
    ],
    [
      "role setting",
      "ALTER ROLE svc_runtime_gateway SET statement_timeout='1s';",
      "ROLE_ATTRIBUTES",
    ],
    [
      "local owned object",
      "CREATE TABLE product.runtime_owned(id int); ALTER TABLE product.runtime_owned OWNER TO svc_runtime_gateway;",
      "ROLE_UNEXPECTED_DEPENDENCY",
    ],
    [
      "table-wide product grant",
      "GRANT SELECT ON product.products TO svc_runtime_gateway;",
      "ROLE_UNEXPECTED_DEPENDENCY",
    ],
    [
      "extra schema grant",
      "GRANT CREATE ON SCHEMA product TO svc_runtime_gateway;",
      "ROLE_ACL_DRIFT",
    ],
    [
      "grant option",
      "GRANT SELECT(id) ON product.products TO svc_runtime_gateway WITH GRANT OPTION;",
      "ROLE_ACL_DRIFT",
    ],
    [
      "role as grantor",
      "GRANT SELECT(id) ON product.products TO svc_runtime_gateway WITH GRANT OPTION; SET ROLE svc_runtime_gateway; GRANT SELECT(id) ON product.products TO reporting_ro; RESET ROLE;",
      "ROLE_ACL_DRIFT",
    ],
    [
      "default privilege",
      "ALTER DEFAULT PRIVILEGES IN SCHEMA product GRANT SELECT ON TABLES TO svc_runtime_gateway;",
      "ROLE_UNEXPECTED_DEPENDENCY",
    ],
  ];
  for (const [name, source, reason] of drifts)
    await t.test(`refuses ${name} without partial cleanup`, () =>
      withFixture(() => {
        ok(sql(db, source));
        try {
          reject(retirement, reason);
        } finally {
          if (name === "role membership")
            ok(sql(db, "REVOKE svc_runtime_gateway FROM platform_svc;"));
          if (name === "inherited membership")
            ok(sql(db, "REVOKE reporting_ro FROM svc_runtime_gateway;"));
          if (name === "role setting")
            ok(sql(db, "ALTER ROLE svc_runtime_gateway RESET ALL;"));
        }
      }),
    );
  await t.test(
    "a competing table lock fails within the bounded migration timeout",
    () =>
      withFixture(async () => {
        const application = `runtime-retirement-${runId}`;
        const child = spawn(
          "docker",
          [
            "exec",
            "-i",
            container,
            "psql",
            "-X",
            "-qAt",
            "-U",
            "postgres",
            "-d",
            db,
            "-v",
            "ON_ERROR_STOP=1",
          ],
          {
            cwd: root,
            env,
            windowsHide: true,
            stdio: ["pipe", "ignore", "ignore"],
          },
        );
        const closed = new Promise((done) => {
          child.once("error", done);
          child.once("close", done);
        });
        child.stdin.on("error", () => {});
        child.stdin.end(`SET application_name='${application}'; BEGIN;
        LOCK TABLE product.runtime_gateway_profiles IN ACCESS SHARE MODE;
        SELECT pg_sleep(20); ROLLBACK;`);
        try {
          let ready = false;
          for (let attempt = 0; attempt < 40; attempt++) {
            if (
              ok(
                sql(
                  db,
                  `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name='${application}' AND wait_event='PgSleep');`,
                ),
              ) === "t"
            ) {
              ready = true;
              break;
            }
            await setTimeout(100);
          }
          assert.ok(ready, "The private lock fixture did not become ready");
          reject(retirement, "lock timeout");
        } finally {
          ok(
            sql(
              db,
              `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='${application}' AND datname=current_database();`,
            ),
          );
          await closed;
        }
      }),
  );
  await t.test(
    "another database dependency aborts before any local cleanup",
    () =>
      withFixture(() => {
        ok(sql("postgres", `CREATE DATABASE ${peer};`));
        try {
          ok(
            sql(
              peer,
              "CREATE TABLE public.runtime_peer(id int); GRANT SELECT ON public.runtime_peer TO svc_runtime_gateway;",
            ),
          );
          const peerBefore = ok(
            sql(
              peer,
              "SELECT relacl FROM pg_class WHERE oid='public.runtime_peer'::regclass;",
            ),
          );
          reject(retirement, "ROLE_CROSS_DATABASE_DEPENDENCY");
          assert.equal(
            ok(
              sql(
                peer,
                "SELECT relacl FROM pg_class WHERE oid='public.runtime_peer'::regclass;",
              ),
            ),
            peerBefore,
          );
        } finally {
          ok(sql("postgres", `DROP DATABASE ${peer};`));
        }
        ok(sql(db, retirement));
        absent(db);
      }),
  );
}

// ===========================================================================
// Exercise the invitation upgrade on clones inside this run's private container.
// ===========================================================================
async function invitationMigrationRegression(t) {
  const migration = read(
    "deploy/database/migrations/2026-11-17-invitation-recipient-uniqueness.sql",
  );
  const db = "invitation_upgrade";
  const snapshot = (name) =>
    JSON.parse(
      ok(
        sql(
          name,
          "SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY id),'[]') FROM tenancy.invitations i;",
        ),
      ),
    );
  const reject = (result, error) => {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr + result.stdout, new RegExp(error));
  };
  const invite = (n, type, target) => `
    INSERT INTO tenancy.invitations(id,scope,tenant_id,workspace_id,target_type,target,
      role_id,role_scope,token_hash,expires_at,created_by,created_at,updated_at)
    VALUES('${id(n)}','org','${id(2)}','${id(3)}','${type}',${target},
      '${id(110010)}','tenant','s07-invitation-${n}',now()+interval '1 day','${id(1)}',
      '2026-01-01T00:00:00Z','2026-02-01T00:00:00Z');`;
  ok(sql("postgres", `CREATE DATABASE ${db} TEMPLATE upgraded;`));
  ok(
    sql(
      db,
      `
    DROP TRIGGER guard_invitation_recipient ON tenancy.invitations;
    DROP FUNCTION tenancy.guard_invitation_recipient();
    DROP INDEX tenancy.uq_invitations_pending_recipient;
    DROP INDEX tenancy.uq_invitations_pending_target;
    ALTER TABLE tenancy.invitations DROP COLUMN recipient_user_id, DROP COLUMN last_sent_at;
    INSERT INTO access.roles(id,role_code,scope) VALUES('${id(110010)}','s07-invite-qa','tenant');
    INSERT INTO account.users(id,account,email,email_verified_at,phone,phone_verified_at) VALUES
      ('${id(110001)}','s07-verified','s07-verified@example.test',now(),'+8613900110001',now()),
      ('${id(110002)}','s07-unverified','s07-unverified@example.test',NULL,'+8613900110002',now());
    ${invite(110101, "email", "' S07-Verified@Example.Test '")}
    ${invite(110102, "email", "' S07-Unverified@Example.Test '")}
  `,
    ),
  );
  const legacy = snapshot(db);
  for (const [name, type, target] of [
    ["recipient", "phone", "'+8613900110001'"],
    ["target", "email", "'s07-unverified@example.test'"],
  ]) {
    await t.test(
      `conflicting historical ${name} rolls back all schema and row changes`,
      () => {
        const conflictDb = `invitation_conflict_${name}`;
        ok(sql("postgres", `CREATE DATABASE ${conflictDb} TEMPLATE ${db};`));
        ok(sql(conflictDb, invite(110103, type, target)));
        const before = snapshot(conflictDb);
        reject(
          sql(conflictDb, migration),
          "invitation_duplicates_require_review",
        );
        assert.deepEqual(snapshot(conflictDb), before);
        assert.equal(
          ok(
            sql(
              conflictDb,
              `SELECT
        NOT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='tenancy.invitations'::regclass
          AND attname IN ('recipient_user_id','last_sent_at') AND NOT attisdropped)
        AND to_regclass('tenancy.uq_invitations_pending_recipient') IS NULL
        AND to_regclass('tenancy.uq_invitations_pending_target') IS NULL
        AND to_regprocedure('tenancy.guard_invitation_recipient()') IS NULL
        AND NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='tenancy.invitations'::regclass
          AND tgname='guard_invitation_recipient');`,
            ),
          ),
          "t",
        );
      },
    );
  }
  await t.test(
    "first installation normalizes contacts and only binds verified owners",
    () => {
      ok(sql(db, migration));
      const rows = snapshot(db);
      assert.equal(rows[0].target, "s07-verified@example.test");
      assert.equal(rows[0].recipient_user_id, id(110001));
      assert.equal(rows[1].target, "s07-unverified@example.test");
      assert.equal(rows[1].recipient_user_id, null);
      for (let i = 0; i < rows.length; i++)
        assert.equal(rows[i].last_sent_at, legacy[i].updated_at);
    },
  );
  await t.test(
    "two replays preserve every row, delivery time and installed guard",
    () => {
      // Newly verified ownership must not retroactively rebind an old invitation.
      ok(
        sql(
          db,
          `UPDATE account.users SET email_verified_at=now() WHERE id='${id(110002)}';`,
        ),
      );
      // An actual resend gives last_sent_at a different value from updated_at.
      ok(
        sql(
          db,
          `UPDATE tenancy.invitations SET token_hash='s07-resent' WHERE id='${id(110101)}';`,
        ),
      );
      const before = snapshot(db);
      assert.notEqual(before[0].last_sent_at, before[0].updated_at);
      const guardSql =
        "SELECT pg_get_functiondef('tenancy.guard_invitation_recipient()'::regprocedure);";
      const guard = ok(sql(db, guardSql));
      ok(sql(db, migration));
      ok(sql(db, migration));
      assert.deepEqual(snapshot(db), before);
      assert.equal(ok(sql(db, guardSql)), guard);
    },
  );
  const beforeDenials = snapshot(db);
  for (const [name, statement, error] of [
    [
      "cross-channel duplicate",
      invite(110104, "phone", "'+8613900110001'"),
      "invitation_pending",
    ],
    [
      "target rewrite",
      `UPDATE tenancy.invitations SET target='other@example.test' WHERE id='${id(110101)}';`,
      "invitation_target_immutable",
    ],
    [
      "recipient rewrite",
      `UPDATE tenancy.invitations SET recipient_user_id='${id(110002)}' WHERE id='${id(110101)}';`,
      "invitation_identity_changed",
    ],
    [
      "resend cooldown",
      `UPDATE tenancy.invitations SET token_hash='s07-too-soon' WHERE id='${id(110101)}';`,
      "invitation_resend_cooldown",
    ],
    [
      "unavailable workspace",
      "BEGIN; UPDATE tenancy.workspaces SET status='archived'; " +
        invite(110105, "email", "'new@example.test'") +
        " COMMIT;",
      "workspace_unavailable",
    ],
  ])
    await t.test(`installed guard still rejects ${name}`, () => {
      reject(sql(db, statement), error);
      assert.deepEqual(snapshot(db), beforeDenials);
    });
  const drifts = [
    [
      "partial installation",
      "DROP TRIGGER guard_invitation_recipient ON tenancy.invitations;",
      "partial_state",
    ],
    [
      "wrong recipient type",
      "ALTER TABLE tenancy.invitations DROP CONSTRAINT invitations_recipient_user_id_fkey; ALTER TABLE tenancy.invitations ALTER COLUMN recipient_user_id TYPE text USING recipient_user_id::text;",
      "column_drift",
    ],
    [
      "nullable send time",
      "ALTER TABLE tenancy.invitations ALTER COLUMN last_sent_at DROP NOT NULL;",
      "column_drift",
    ],
    [
      "wrong send default",
      "ALTER TABLE tenancy.invitations ALTER COLUMN last_sent_at SET DEFAULT clock_timestamp();",
      "column_drift",
    ],
    [
      "missing recipient FK",
      "ALTER TABLE tenancy.invitations DROP CONSTRAINT invitations_recipient_user_id_fkey;",
      "recipient_fk_drift",
    ],
    [
      "unsafe recipient FK",
      "ALTER TABLE tenancy.invitations DROP CONSTRAINT invitations_recipient_user_id_fkey; ALTER TABLE tenancy.invitations ADD FOREIGN KEY(recipient_user_id) REFERENCES account.users(id) ON DELETE SET NULL;",
      "recipient_fk_drift",
    ],
    [
      "nonunique index",
      "DROP INDEX tenancy.uq_invitations_pending_target; CREATE INDEX uq_invitations_pending_target ON tenancy.invitations(target);",
      "index_drift",
    ],
    [
      "wrong index predicate",
      "DROP INDEX tenancy.uq_invitations_pending_target; CREATE UNIQUE INDEX uq_invitations_pending_target ON tenancy.invitations(tenant_id,scope,coalesce(CASE WHEN scope='workspace' THEN workspace_id END,'00000000-0000-0000-0000-000000000000'::uuid),target_type,lower(trim(target))) WHERE status='accepted';",
      "index_drift",
    ],
    [
      "disabled trigger",
      "ALTER TABLE tenancy.invitations DISABLE TRIGGER guard_invitation_recipient;",
      "trigger_drift",
    ],
    [
      "wrong trigger event",
      "DROP TRIGGER guard_invitation_recipient ON tenancy.invitations; CREATE TRIGGER guard_invitation_recipient BEFORE INSERT ON tenancy.invitations FOR EACH ROW EXECUTE FUNCTION tenancy.guard_invitation_recipient();",
      "trigger_drift",
    ],
    [
      "changed guard body",
      "CREATE OR REPLACE FUNCTION tenancy.guard_invitation_recipient() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
      "guard_drift",
    ],
    [
      "definer guard",
      "ALTER FUNCTION tenancy.guard_invitation_recipient() SECURITY DEFINER;",
      "guard_drift",
    ],
  ];
  for (const [name, mutation, error] of drifts)
    await t.test(
      `rejects ${name} without rewriting rows or the conflicting structure`,
      () => {
        const probeDb = "invitation_drift";
        ok(sql("postgres", `CREATE DATABASE ${probeDb} TEMPLATE ${db};`));
        try {
          ok(sql(probeDb, mutation));
          const driftRows = snapshot(probeDb);
          const structure = () =>
            ok(
              sql(
                probeDb,
                `SELECT jsonb_build_object(
          'columns',(SELECT jsonb_agg(to_jsonb(a) ORDER BY attnum) FROM pg_attribute a WHERE attrelid='tenancy.invitations'::regclass AND attnum>0),
          'constraints',(SELECT jsonb_agg(to_jsonb(c) ORDER BY oid) FROM pg_constraint c WHERE conrelid='tenancy.invitations'::regclass),
          'indexes',(SELECT jsonb_agg(to_jsonb(i) ORDER BY indexrelid) FROM pg_index i WHERE indrelid='tenancy.invitations'::regclass),
          'trigger',(SELECT jsonb_agg(to_jsonb(t) ORDER BY oid) FROM pg_trigger t WHERE tgrelid='tenancy.invitations'::regclass AND NOT tgisinternal),
          'guard',pg_get_functiondef('tenancy.guard_invitation_recipient()'::regprocedure));`,
              ),
            );
          const driftShape = structure();
          reject(sql(probeDb, migration), `invitation_migration_${error}`);
          assert.deepEqual(snapshot(probeDb), driftRows);
          assert.equal(structure(), driftShape);
        } finally {
          ok(sql("postgres", `DROP DATABASE ${probeDb};`));
        }
      },
    );
}

// ===========================================================================
// Fresh DDL and actual upgraded catalogs must agree, including physical bounds.
// Every database below belongs to this test's private, networkless container.
// ===========================================================================

// ===========================================================================
// Run the actual audit bodies; wrapper policy probes alone cannot prove them.
// ===========================================================================
async function baselineReadonlyRegression(t) {
  const db = "baseline_readonly";
  const ddl = readdirSync(resolve(root, "deploy/database/ddl"))
    .filter((name) => /^\d+_.*\.sql$/.test(name))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => read("deploy/database/ddl/" + name).replaceAll("\r\n", "\n"))
    .join("");
  const count = [...ddl.matchAll(/^CREATE TABLE/gm)].length;
  const hash = createHash("md5").update(ddl).digest("hex");
  const baseline = read("deploy/database/verify/baseline-assertions.sql");
  const locks = read("deploy/database/verify/column-locks-drift.sql");
  const before = facts("upgraded");
  ok(sql("postgres", "CREATE DATABASE " + db + " TEMPLATE upgraded;"));
  // Database-level settings are not inherited by CREATE DATABASE TEMPLATE.
  ok(sql("postgres", "ALTER DATABASE " + db + " SET timezone = 'UTC';"));
  // These are isolated provisioning fixtures, never operational credentials.
  ok(
    sql(
      db,
      "CREATE TABLE public.vx_ddl_baseline(id int PRIMARY KEY,ddl_hash text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now());" +
        "INSERT INTO public.vx_ddl_baseline(id,ddl_hash) VALUES(1,'" +
        hash +
        "');" +
        "UPDATE appoidc.oidc_clients SET client_secret_hash='isolated-audit-fixture' WHERE client_id IN ('umbra','console','admin');" +
        "UPDATE appoidc.oidc_clients SET redirect_uris=ARRAY['https://ruyin.ai/auth/callback'] WHERE client_id='umbra';" +
        "INSERT INTO admin.settings(config_group,config_key,value_type,config_value) VALUES('customer_portal','customer_portal.reserved_host_bindings','json','{}');",
    ),
  );
  const settings = () =>
    ok(
      sql(
        db,
        "SELECT jsonb_agg(to_jsonb(s) ORDER BY config_key) FROM admin.settings s;",
      ),
    );
  const initialSettings = settings();
  const audit = (body, name = db, expectedCount = count) =>
    sql(
      name,
      "BEGIN READ ONLY; SET LOCAL statement_timeout=20000; SET LOCAL lock_timeout=1000;" +
        "DO $$ BEGIN IF current_setting('transaction_read_only')<>'on' THEN RAISE EXCEPTION 'AUDIT_NOT_READONLY'; END IF; END $$;\n" +
        body +
        "\nROLLBACK;",
      [
        "-v",
        "expected_tables=" + expectedCount,
        "-v",
        "expected_ddl_hash=" + hash,
      ],
    );
  const reject = (result, message) => {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(message));
  };
  const negative = async (name, mutation, body, message) =>
    t.test(name, () => {
      const clone = "baseline_negative";
      ok(sql("postgres", "CREATE DATABASE " + clone + " TEMPLATE " + db + ";"));
      try {
        ok(sql(clone, mutation));
        reject(audit(body, clone), message);
      } finally {
        ok(sql("postgres", "DROP DATABASE " + clone + ";"));
      }
    });
  try {
    for (const [name, body] of [
      [
        "real baseline includes the public archive and preserves internal reservations",
        baseline,
      ],
      [
        "real column policy verifies inside an explicit read-only transaction",
        locks,
      ],
      [
        "real database timezone verifies inside an explicit read-only transaction",
        read("deploy/database/verify/database-timezone.sql"),
      ],
    ])
      await t.test(name, () => ok(audit(body)));
    await t.test("wrong expected table count is rejected", () =>
      reject(audit(baseline, db, count + 1), "\\[B\\]"),
    );
    await negative(
      "missing seeded setting label is rejected",
      "UPDATE admin.settings SET description_key=NULL WHERE config_key='operator.mfa.policy';",
      baseline,
      "\\[C2\\]",
    );
    await negative(
      "unrecognized unlabelled setting is rejected",
      "INSERT INTO admin.settings(config_group,config_key,config_value) VALUES('test','audit.unknown','test');",
      baseline,
      "\\[C2\\]",
    );
    await negative(
      "extra public table is rejected",
      "CREATE TABLE public.audit_extra(id int);",
      baseline,
      "\\[B\\]",
    );
    await negative(
      "missing column grant is rejected",
      "REVOKE UPDATE(balance) ON billing.credits FROM platform_svc;",
      locks,
      "Missing:[\\s\\S]*billing.credits: balance",
    );
    await negative(
      "extra anchor grant is rejected",
      "GRANT UPDATE(id) ON billing.credits TO platform_svc;",
      locks,
      "Extra:[\\s\\S]*billing.credits: id",
    );
    for (const [name, content] of [
      ["empty", ""],
      ["malformed", "SELECT 1;"],
    ])
      await t.test(name + " policy is rejected", () => {
        const target = "/tmp/audit-" + name + ".sql";
        ok(docker(["exec", "-i", container, "tee", target], content));
        reject(
          audit(locks.replace("/ddl/98_column_locks.sql", target)),
          "No declared column grants parsed",
        );
      });
    await t.test("unreadable policy is rejected", () =>
      reject(
        audit(
          locks.replace("/ddl/98_column_locks.sql", "/tmp/audit-absent.sql"),
        ),
        "No declared column grants parsed",
      ),
    );
    assert.equal(settings(), initialSettings);
    assert.deepEqual(facts("upgraded"), before);
  } finally {
    ok(sql("postgres", "DROP DATABASE " + db + ";"));
  }
}

async function schemaParityRegression(t) {
  let successful = 0;
  const check = (name, work) =>
    t.test(name, async () => {
      await work();
      successful++;
    });
  const catalog = (db) => JSON.parse(ok(sql(db, schemaCatalogSql)));
  const rows = (db) =>
    JSON.parse(
      ok(
        sql(
          db,
          `SELECT jsonb_build_object(
    'audit',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id,created_at),'[]') FROM support.audit_logs t),
    'usage',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id,created_at),'[]') FROM metering.usage_events t),
    'pools',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY event_id,event_created_at,quota_pool_id),'[]') FROM metering.usage_event_pools t));`,
        ),
      ),
    );
  const migration = read(
    "deploy/database/migrations/2026-12-14-partition-boundary-utc.sql",
  );
  const header = `SELECT pg_advisory_lock(742138660,1);
    SELECT set_config('vx.migrate_target',encode(sha256(convert_to(current_database()||E'\\n'||
      coalesce(inet_server_addr()::text,'local')||E'\\n'||coalesce(inet_server_port()::text,'local')||E'\\n'||current_user,'UTF8')),'hex'),false);
    SELECT set_config('vx.migrate_quiesced_at',floor(extract(epoch FROM clock_timestamp()))::bigint::text,false);\n`;
  const applyRepair = (db, source = migration) => sql(db, header + source);
  const reject = (result, message) => {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(message));
  };
  ok(sql("postgres", "CREATE DATABASE parity_fresh;"));
  for (const file of readdirSync(resolve(root, "deploy/database/ddl"))
    .filter((n) => /^\d+_.*\.sql$/.test(n))
    .sort())
    ok(sql("parity_fresh", read(`deploy/database/ddl/${file}`)));
  assert.equal(
    ok(
      sql(
        "parity_fresh",
        "SELECT to_regclass('product.runtime_gateway_profiles') IS NULL AND NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='svc_runtime_gateway');",
      ),
    ),
    "t",
  );
  const expected = catalog("parity_fresh");
  await check(
    "fresh installation and full-history upgrade have equivalent actual catalogs",
    () => {
      const result = compareSchemaCatalogs(catalog("upgraded"), expected);
      assert.deepEqual(result.differences, []);
    },
  );
  await check(
    "parity rejects a changed privilege, constraint flag, partition bound and unknown object",
    () => {
      for (const [key, value] of [
        [
          "rights:platform_svc:billing.wallet_entries",
          {
            ...expected["rights:platform_svc:billing.wallet_entries"],
            delete: true,
          },
        ],
        [
          "constraint:billing.orders.orders_pkey",
          {
            ...expected["constraint:billing.orders.orders_pkey"],
            validated: false,
          },
        ],
        [
          "relation:support.audit_logs_y2026m07",
          {
            ...expected["relation:support.audit_logs_y2026m07"],
            partitionBound: "DEFAULT",
          },
        ],
        ["relation:public.unreviewed", { kind: "r" }],
      ])
        assert.equal(
          compareSchemaCatalogs({ ...expected, [key]: value }, expected)
            .equivalent,
          false,
          key,
        );
    },
  );
  await check(
    "only builtin text membership casts and the two exact gender names correspond",
    () => {
      const c = {
        type: "c",
        validated: true,
        deferred: false,
        deferrable: false,
        definition:
          "CHECK (gender::text = ANY (ARRAY['male'::character varying::text, 'female'::character varying::text]))",
      };
      const d = {
        ...c,
        definition:
          "CHECK (gender::text = ANY (ARRAY['male'::character varying, 'female'::character varying]::text[]))",
      };
      assert.equal(
        compareSchemaCatalogs(
          { "constraint:account.user_profiles.chk_user_profiles_gender": c },
          { "constraint:account.user_profiles.user_profiles_gender_check": d },
        ).equivalent,
        true,
      );
      assert.equal(
        compareSchemaCatalogs(
          { "constraint:account.user_profiles.other_gender": c },
          { "constraint:account.user_profiles.user_profiles_gender_check": d },
        ).equivalent,
        false,
      );
      assert.equal(
        compareSchemaCatalogs(
          {
            "constraint:account.user_profiles.chk_user_profiles_gender": {
              ...c,
              validated: false,
            },
          },
          { "constraint:account.user_profiles.user_profiles_gender_check": d },
        ).equivalent,
        false,
      );
      assert.equal(
        compareSchemaCatalogs(
          {
            "index:public.x": {
              definition: "custom(ARRAY['a'::character varying::text])",
            },
          },
          {
            "index:public.x": {
              definition: "custom(ARRAY['a'::character varying]::text[])",
            },
          },
        ).equivalent,
        false,
      );
      assert.throws(() => compareSchemaCatalogs({}, {}));
      assert.equal(
        compareSchemaCatalogs(
          { "routine:public.x()": { definition: "BEGIN\r\nEND" } },
          { "routine:public.x()": { definition: "BEGIN\nEND" } },
        ).equivalent,
        false,
      );
    },
  );
  ok(sql("postgres", "CREATE DATABASE parity_legacy TEMPLATE upgraded;"));
  // This clone models Dec14, before the later empty Dec27 settlement table.
  // The real Dec27 migration restores it after all historical repair checks.
  removeFutureSettlementFixture("parity_legacy");
  ok(
    sql(
      "parity_legacy",
      `BEGIN;SET LOCAL TIME ZONE 'UTC';
    ALTER TABLE metering.usage_event_pools DROP CONSTRAINT fk_usage_event_pools_event;
    DO $$ DECLARE p text;d date;BEGIN
      FOREACH p IN ARRAY ARRAY['metering.usage_event_pools','metering.usage_events','support.audit_logs'] LOOP
        EXECUTE format('ALTER TABLE %s DETACH PARTITION %s_default',p,p);
        d:=date '2026-07-01';WHILE d<date '2027-02-01' LOOP
          EXECUTE format('ALTER TABLE %s DETACH PARTITION %s_y%sm%s',p,p,to_char(d,'YYYY'),to_char(d,'MM'));
          d:=(d+interval '1 month')::date;
        END LOOP;
        d:=date '2026-07-01';WHILE d<date '2027-02-01' LOOP
          EXECUTE format('ALTER TABLE %s ATTACH PARTITION %s_y%sm%s FOR VALUES FROM (%L) TO (%L)',
            p,p,to_char(d,'YYYY'),to_char(d,'MM'),d::timestamp AT TIME ZONE 'Asia/Shanghai',
            (d+interval '1 month') AT TIME ZONE 'Asia/Shanghai');
          d:=(d+interval '1 month')::date;
        END LOOP;
        EXECUTE format('ALTER TABLE %s ATTACH PARTITION %s_default DEFAULT',p,p);
      END LOOP;
    END $$;
    ALTER TABLE metering.usage_event_pools ADD CONSTRAINT fk_usage_event_pools_event
      FOREIGN KEY(event_id,event_created_at) REFERENCES metering.usage_events(id,created_at);
    INSERT INTO support.audit_logs(id,actor_type,actor_id,action,resource_type,resource_id,created_at,"after") VALUES
      ('${id(220001)}','system','${id(1)}','parity.test','test','boundary-previous','2026-10-31T20:00:00.123456Z','{"retained":true}'),
      ('${id(220002)}','system','${id(1)}','parity.test','test','boundary-default','2027-01-31T20:00:00.654321Z','{"retained":2}'),
      ('${id(220003)}','system','${id(1)}','parity.test','test','boundary-before-window','2026-06-30T20:00:00.987654Z','{"retained":3}');COMMIT;`,
    ),
  );
  const before = rows("parity_legacy"),
    money = facts("parity_legacy"),
    shape = catalog("parity_legacy");
  await check(
    "standalone and stale repair attempts leave all rows and structures untouched",
    () => {
      reject(
        sql("parity_legacy", migration),
        "PARTITION_REPAIR_MIGRATION_CHANNEL_REQUIRED",
      );
      reject(
        sql(
          "parity_legacy",
          header +
            "SELECT set_config('vx.migrate_quiesced_at','1',false);\n" +
            migration,
        ),
        "PARTITION_REPAIR_CUTOVER_EVIDENCE_EXPIRED",
      );
      assert.deepEqual(rows("parity_legacy"), before);
      assert.deepEqual(catalog("parity_legacy"), shape);
    },
  );
  for (const [name, mutation, error] of [
    [
      "unknown-bound",
      `ALTER TABLE support.audit_logs DETACH PARTITION support.audit_logs_y2026m07;
      ALTER TABLE support.audit_logs ATTACH PARTITION support.audit_logs_y2026m07
      FOR VALUES FROM ('2026-06-30T17:00:00Z') TO ('2026-07-31T16:00:00Z');`,
      "PARTITION_REPAIR_BOUND_DRIFT",
    ],
    [
      "external-fk",
      "CREATE TABLE public.parity_ref(id uuid,created_at timestamptz,FOREIGN KEY(id,created_at) REFERENCES support.audit_logs(id,created_at));",
      "PARTITION_REPAIR_DEPENDENCY_DRIFT",
    ],
    [
      "child-view",
      'CREATE VIEW public.parity_view AS SELECT * FROM "support"."audit_logs_y2026m07";',
      "PARTITION_REPAIR_DEPENDENCY_DRIFT",
    ],
    [
      "disabled-guard",
      "ALTER TABLE support.audit_logs DISABLE TRIGGER trg_audit_logs_append_only;",
      "PARTITION_REPAIR_TRIGGER_DRIFT",
    ],
  ])
    await check(
      `repair refuses ${name} before changing the conflicting structure`,
      () => {
        const db = "parity_refusal";
        ok(sql("postgres", `CREATE DATABASE ${db} TEMPLATE parity_legacy;`));
        try {
          ok(sql(db, mutation));
          const changed = catalog(db),
            records = rows(db);
          reject(applyRepair(db), error);
          assert.deepEqual(catalog(db), changed);
          assert.deepEqual(rows(db), records);
        } finally {
          ok(sql("postgres", `DROP DATABASE ${db};`));
        }
      },
    );
  await check(
    "a missing notification role rolls back the actual forward grant migration",
    () => {
      const original = catalog("parity_legacy");
      ok(
        sql(
          "postgres",
          "ALTER ROLE svc_platform_api RENAME TO parity_absent_api;",
        ),
      );
      try {
        reject(
          sql(
            "parity_legacy",
            read(
              "deploy/database/migrations/2026-12-13-platform-notification-grants.sql",
            ),
          ),
          "does not exist",
        );
      } finally {
        ok(
          sql(
            "postgres",
            "ALTER ROLE parity_absent_api RENAME TO svc_platform_api;",
          ),
        );
      }
      assert.deepEqual(catalog("parity_legacy"), original);
    },
  );
  await check(
    "a fault after physical relocation rolls back rows, bounds, FK, indexes and triggers",
    () => {
      reject(
        applyRepair(
          "parity_legacy",
          migration.replace(
            "-- PARTITION_REPAIR_BEFORE_VERIFY",
            "RAISE EXCEPTION 'PARTITION_REPAIR_INJECTED_FAILURE';",
          ),
        ),
        "PARTITION_REPAIR_INJECTED_FAILURE",
      );
      assert.deepEqual(rows("parity_legacy"), before);
      assert.deepEqual(catalog("parity_legacy"), shape);
      assert.deepEqual(facts("parity_legacy"), money);
    },
  );
  await check(
    "UTC repair preserves exact rows and money in the Dec14 legacy fixture",
    () => {
      const result = applyRepair("parity_legacy");
      ok(result);
      assert.match(
        result.stderr,
        /PARTITION_REPAIR_COMPLETE: 21 bounds, 3 physical row relocations/,
      );
      assert.deepEqual(rows("parity_legacy"), before);
      assert.deepEqual(facts("parity_legacy"), money);
      assert.equal(
        ok(
          sql(
            "parity_legacy",
            `SELECT string_agg(tableoid::regclass::text,',' ORDER BY id) FROM support.audit_logs WHERE id IN ('${id(220001)}','${id(220002)}','${id(220003)}');`,
          ),
        ),
        "support.audit_logs_y2026m10,support.audit_logs_y2027m01,support.audit_logs_default",
      );
    },
  );
  await check(
    "repeated repair is a no-op and append-only protection still rejects mutation",
    () => {
      const exact = catalog("parity_legacy");
      const result = applyRepair("parity_legacy");
      ok(result);
      assert.match(result.stderr, /PARTITION_REPAIR_ALREADY_UTC/);
      assert.deepEqual(catalog("parity_legacy"), exact);
      assert.deepEqual(rows("parity_legacy"), before);
      for (const statement of [
        "UPDATE support.audit_logs SET action=action;",
        "DELETE FROM support.audit_logs;",
      ])
        reject(sql("parity_legacy", statement), "append-only");
      assert.deepEqual(rows("parity_legacy"), before);
    },
  );
  await check(
    "the original Dec27 migration restores the final settlement dependency and catalog",
    () => {
      ok(
        sql(
          "parity_legacy",
          read("deploy/database/migrations/2026-12-27-operations-metering.sql"),
        ),
      );
      ok(sql("parity_legacy", read("deploy/database/ddl/98_column_locks.sql")));
      assert.deepEqual(rows("parity_legacy"), before);
      assert.deepEqual(facts("parity_legacy"), money);
      assert.deepEqual(
        compareSchemaCatalogs(catalog("parity_legacy"), expected).differences,
        [],
      );
    },
  );
  await check(
    "a restored repaired backup retains data and actual catalog parity",
    () => {
      // Keep the full archive, including its ACL entries, inside the test container.
      const archive = "/tmp/parity_legacy.dump";
      ok(
        docker([
          "exec",
          container,
          "pg_dump",
          "-U",
          "postgres",
          "-d",
          "parity_legacy",
          "--format=custom",
          "--file",
          archive,
        ]),
      );
      ok(sql("postgres", "CREATE DATABASE parity_recovered;"));
      ok(
        docker([
          "exec",
          container,
          "pg_restore",
          "-U",
          "postgres",
          "-d",
          "parity_recovered",
          "--no-owner",
          "--no-comments",
          "--single-transaction",
          "--exit-on-error",
          archive,
        ]),
      );
      assert.deepEqual(rows("parity_recovered"), before);
      assert.deepEqual(facts("parity_recovered"), money);
      assert.deepEqual(
        compareSchemaCatalogs(catalog("parity_recovered"), expected)
          .differences,
        [],
      );
    },
  );
  assert.equal(
    successful,
    14,
    "Every schema-parity subtest must pass before emitting the acceptance receipt",
  );
  t.diagnostic(
    `SCHEMA_PARITY_ACCEPTED=${JSON.stringify({ equivalent: true, migrationCount: migrations.length, partitionBoundaryCount: 21, physicalTestRows: 3, restored: true })}`,
  );
}

// Project the checked-in platform column policy onto columns present before
// B02/B10/B11. Missing expansion tables/columns must not be invented by fixtures.
function baselineColumnLocks() {
  const policy = read("deploy/database/ddl/98_column_locks.sql");
  let source = "";
  for (const [, table] of policy.matchAll(
    /REVOKE UPDATE ON ([a-z_]+\.[a-z_]+) FROM platform_svc;/g,
  ))
    source += `DO $$ BEGIN IF to_regclass('${table}') IS NOT NULL THEN REVOKE UPDATE ON ${table} FROM platform_svc; END IF; END $$;\n`;
  for (const [, columns, table] of policy.matchAll(
    /GRANT UPDATE\s*\(([^)]+)\) ON ([a-z_]+\.[a-z_]+) TO platform_svc;/g,
  )) {
    const names = columns.split(",").map((c) => c.trim());
    assert.ok(names.every((c) => /^[a-z_][a-z0-9_]*$/.test(c)));
    source += `DO $$ DECLARE cols text; BEGIN
      SELECT string_agg(quote_ident(attname),',' ORDER BY attnum) INTO cols FROM pg_attribute
      WHERE attrelid=to_regclass('${table}') AND attnum>0 AND NOT attisdropped AND attname=ANY(ARRAY[${names.map((c) => `'${c}'`).join(",")}]);
      IF cols IS NOT NULL THEN EXECUTE 'GRANT UPDATE (' || cols || ') ON ${table} TO platform_svc'; END IF; END $$;\n`;
  }
  return source;
}

// Seed through a PostgreSQL wire tunnel inside this test container. No published
// port, host database URL, seed runner or environment-file loader is used.
async function seedPrivateCatalog(name, label) {
  assert.match(name, /^codex-voucher-s04-[a-f0-9-]+$/);
  const info = JSON.parse(ok(docker(["inspect", name])))[0];
  assert.equal(info.Config.Labels["codex.run"], label);
  assert.equal(info.HostConfig.NetworkMode, "none");
  const { Client } = createRequire(
    resolve(root, "bff/console-bff/package.json"),
  )("pg");
  const child = spawn(
    "docker",
    ["exec", "-i", name, "nc", "127.0.0.1", "5432"],
    { env, windowsHide: true, stdio: ["pipe", "pipe", "inherit"] },
  );
  const closed = new Promise((done) => child.once("close", done));
  const wire = Duplex.from({ writable: child.stdin, readable: child.stdout });
  wire.setNoDelay = () => {};
  wire.connect = () => queueMicrotask(() => wire.emit("connect"));
  child.once("error", (error) => wire.destroy(error));
  const client = new Client({
    user: "postgres",
    database: "upgraded",
    host: "127.0.0.1",
    port: 5432,
    ssl: false,
    password: "",
    stream: wire,
    connectionTimeoutMillis: 10000,
  });
  try {
    await client.connect();
    const { seedCatalog } = await import("../seed/seed-catalog.mjs");
    await client.query("BEGIN");
    await seedCatalog(client);
    await client.query("COMMIT");
  } finally {
    await client.end();
    child.kill();
    await closed;
  }
}

if (process.argv[2] === "--seed-catalog") {
  // This branch is spawned only with the allowlisted test environment above.
  await seedPrivateCatalog(process.argv[3], process.argv[4]);
} else {
  test(
    "S04 offline entry and workflow gates",
    { timeout: 60000 },
    async (t) => {
      await t.test(
        "real entry rejects unsafe plans and evidence without real Docker",
        () => {
          const result = ok(
            command(bash, ["deploy/scripts/lib/migration-plan.test.sh"]),
          );
          assert.match(result, /^S04_GATE_TESTS_PASSED=21$/m);
          t.diagnostic("S04_GATE_TESTS_PASSED=21");
        },
      );
      const workflow = read(".github/workflows/db-init.yml");
      await t.test(
        "N05, N08 and N09 actions carry the reviewed scope through production approval",
        () => {
          const planJob = workflow.match(
            /^  cutover-plan:\n([\s\S]*?)(?=^  db-init:)/m,
          )?.[1];
          const productionJob = workflow.match(/^  db-init:\n([\s\S]+)$/m)?.[1];
          assert.ok(planJob && productionJob);
          const actions =
            /inputs\.action == 'n05-cutover' \|\| inputs\.action == 'n08-cutover' \|\| inputs\.action == 'n08-auth-cutover' \|\| inputs\.action == 'n08-rollup-cutover' \|\| inputs\.action == 'n08-notice-mirror-cutover' \|\| inputs\.action == 'n09-workforce-avatar-cutover'/;
          const scope =
            /N05_CUTOVER_SCOPE: \$\{\{ inputs\.action == 'n09-workforce-avatar-cutover' && 'workforce-avatar' \|\| inputs\.action == 'n08-notice-mirror-cutover' && 'operator-notice-mirror-outbox' \|\| inputs\.action == 'n08-rollup-cutover' && 'usage-rollup-heartbeat' \|\| inputs\.action == 'n08-auth-cutover' && 'auth-operations-role-boundary' \|\| inputs\.action == 'n08-cutover' && 'bounded-payment-and-rollup-roles' \|\| inputs\.n05_cutover_scope \}\}/;
          assert.match(workflow, /^          - n08-cutover$/m);
          assert.match(workflow, /^          - n08-auth-cutover$/m);
          assert.match(workflow, /^          - n08-rollup-cutover$/m);
          assert.match(workflow, /^          - n08-notice-mirror-cutover$/m);
          assert.match(workflow, /^          - n09-workforce-avatar-cutover$/m);
          for (const legacyScope of [
            "cancellation-settlement",
            "operator-renewal",
            "operator-notice-outbox",
          ]) {
            assert.ok(planJob.includes("n05-cutover:" + legacyScope));
          }
          assert.match(planJob, actions);
          assert.match(planJob, /\$EXPECTED_SHA" == "\$GITHUB_SHA"/);
          assert.match(planJob, /n08-cutover:bounded-payment-and-rollup-roles/);
          assert.match(
            planJob,
            /n08-auth-cutover:auth-operations-role-boundary/,
          );
          assert.match(planJob, /n08-rollup-cutover:usage-rollup-heartbeat/);
          assert.match(
            planJob,
            /n08-notice-mirror-cutover:operator-notice-mirror-outbox/,
          );
          assert.match(
            planJob,
            /n09-workforce-avatar-cutover:workforce-avatar/,
          );
          assert.match(planJob, scope);
          assert.match(planJob, /28e-n05-cutover\.sh --plan/);
          assert.doesNotMatch(planJob, /environment:|via SSH|systemd-run/);
          assert.match(productionJob, /needs: cutover-plan/);
          assert.match(
            productionJob,
            /\(inputs\.action == 'n05-cutover' \|\| inputs\.action == 'n08-cutover' \|\| inputs\.action == 'n08-auth-cutover' \|\| inputs\.action == 'n08-rollup-cutover' \|\| inputs\.action == 'n08-notice-mirror-cutover' \|\| inputs\.action == 'n09-workforce-avatar-cutover'\) && needs\.cutover-plan\.result == 'success'/,
          );
          assert.match(productionJob, /environment: production/);
          assert.match(
            productionJob,
            /n09-workforce-avatar-cutover'\) && github\.sha/,
          );
          assert.match(
            productionJob,
            /n09-workforce-avatar-cutover\|migrate-seed/,
          );
          assert.match(
            productionJob,
            /\|\| \[ \"\$DB_ACTION\" = n09-workforce-avatar-cutover \]; then/,
          );
          assert.match(productionJob, scope);
          assert.match(productionJob, /envs:[^\n]*,N05_CUTOVER_SCOPE,/);
          assert.match(
            productionJob,
            /--setenv=N05_CUTOVER_SCOPE="\$N05_CUTOVER_SCOPE"/,
          );
        },
      );
      await t.test(
        "existing opener seat actions keep their staged execution and write gate",
        () => {
          const branch = workflow.match(
            /case "\$DB_ACTION" in\n              opener-seats-preflight\|opener-seats-repair\)([\s\S]+?)\n            esac/,
          )?.[0];
          assert.ok(branch, "missing targeted opener-seat workflow branch");
          assert.ok(
            workflow.indexOf(branch) <
              workflow.indexOf('mkdir -p "$DEPLOY_DIR"'),
          );
          assert.match(workflow, /- opener-seats-preflight\n/);
          assert.match(workflow, /- opener-seats-repair\n/);
          assert.match(
            workflow,
            /reset\|migrate\|[^\n]*\|opener-seats-repair\)/,
          );
          for (const action of [
            "opener-seats-preflight",
            "opener-seats-repair",
          ]) {
            const result = ok(
              command(
                bash,
                ["-s"],
                `set -eu\nls() { :; }\nbash() {\n  [ "$RUNTIME_DIR" = /s07-runtime ]\n  case "$1" in\n    "$SRC/scripts/32-subscription-opener-seats.sh")\n      [ "$2" = preflight ] || { [ "$2" = repair ] && [ "$CONFIRM_OPENER_SEATS" = yes ]; };;\n    "$SRC/scripts/28c-restamp-ddl-baseline.sh") [ "$CONFIRM_RESTAMP" = yes ];;\n    "$SRC/scripts/30-verify-platform-baseline.sh") :;;\n    *) return 90;;\n  esac\n  printf 'S07_STAGED_CALL=%s\\n' "\${1##*/}"\n}\n${branch}\nprintf 'UNREACHABLE_SHARED_SYNC\\n'\n`,
                10000,
                {
                  DB_ACTION: action,
                  SRC: "/s07-staged/deploy",
                  DEPLOY_RUNTIME_DIR: "/s07-runtime",
                },
              ),
            );
            const calls = [...result.matchAll(/S07_STAGED_CALL=(.+)/g)].map(
              (match) => match[1],
            );
            assert.deepEqual(
              calls,
              action === "opener-seats-preflight"
                ? ["32-subscription-opener-seats.sh"]
                : [
                    "32-subscription-opener-seats.sh",
                    "28c-restamp-ddl-baseline.sh",
                    "30-verify-platform-baseline.sh",
                  ],
            );
            assert.doesNotMatch(result, /UNREACHABLE_SHARED_SYNC/);
          }
        },
      );
      await t.test(
        "verify exits from the staged bundle before shared files or env shims",
        () => {
          const branch = workflow.match(
            /if \[ "\$DB_ACTION" = verify \]; then([\s\S]+?)\n            fi/,
          )[0];
          assert.ok(
            workflow.indexOf(branch) <
              workflow.indexOf('mkdir -p "$DEPLOY_DIR"'),
          );
          assert.match(
            branch,
            /bash "\$SRC\/scripts\/30-verify-platform-baseline.sh"/,
          );
          assert.doesNotMatch(branch, /cp |sed |mkdir|CONFIRM_|28c-|29-seed/);
          const result = ok(
            command(
              bash,
              ["-s"],
              `set -eu\nbash() {\n  [ "$1" = "$SRC/scripts/30-verify-platform-baseline.sh" ]\n  [ "$RUNTIME_DIR" = /s05-runtime ]\n  printf 'S05_STAGED_VERIFY_OK\\n'\n}\n${branch}\nprintf 'UNREACHABLE_SHARED_SYNC\\n'\n`,
              10000,
              {
                DB_ACTION: "verify",
                SRC: "/s05-staged/deploy",
                DEPLOY_RUNTIME_DIR: "/s05-runtime",
              },
            ),
          );
          assert.match(result, /S05_STAGED_VERIFY_OK/);
          assert.doesNotMatch(result, /UNREACHABLE_SHARED_SYNC/);
        },
      );
      await t.test(
        "offline preview cannot reach tailnet, upload, SSH or automatic restamp",
        () => {
          for (const name of [
            "Join tailnet",
            "Upload DB scripts to worker-01",
            "Run DB action via SSH",
          ])
            assert.ok(
              workflow.includes(
                `- name: ${name}\n        if: \${{ inputs.action != 'migration-plan' }}`,
              ),
            );
          const branch = workflow.match(
            /if \[ "\$DB_ACTION" = migrate \]; then([\s\S]+?)\n            fi/,
          )[1];
          assert.match(
            branch,
            /CONFIRM_MIGRATE=yes bash "\$SRC\/scripts\/28d-apply-migrations.sh"/,
          );
          assert.match(branch, /exit 0/);
          assert.doesNotMatch(
            branch,
            /CONFIRM_RESTAMP|29-seed|sed -i|30-verify/,
          );
        },
      );
      const python = workflow
        .match(/          python3 - <<'PY'\r?\n([\s\S]*?)          PY\r?\n/)[1]
        .replace(/^ {10}/gm, "");
      const output = resolve(tmpdir(), `vx-migration-evidence-${runId}.env`);
      const evidence = {
        target_sha256: "a".repeat(64),
        backup_sha256: "b".repeat(64),
        restore_evidence: "s04-restore",
        cutover_evidence: "s04-cutover",
        quiesced_at: Math.floor(Date.now() / 1000),
        writes_stopped: true,
        restore_verified: true,
      };
      function validate(value) {
        writeFileSync(output, "");
        return command(
          process.platform === "win32" ? "python" : "python3",
          ["-c", python],
          undefined,
          10000,
          {
            GITHUB_ENV: output,
            MIGRATION_EVIDENCE:
              typeof value === "string" ? value : JSON.stringify(value),
          },
        );
      }
      try {
        await t.test(
          "the actual workflow Python exports only validated attestations",
          () => {
            ok(validate(evidence));
            const lines = readFileSync(output, "utf8").trim().split(/\r?\n/);
            assert.equal(lines.length, 7);
            assert.ok(lines.includes("MIGRATE_WRITES_STOPPED=yes"));
            assert.ok(lines.includes("MIGRATE_RESTORE_VERIFIED=yes"));
          },
        );
        const invalid = [
          ["missing field", { ...evidence, target_sha256: undefined }],
          ["unexpected field", { ...evidence, password: "forbidden" }],
          ["malformed hash", { ...evidence, backup_sha256: "invalid" }],
          [
            "newline injection",
            { ...evidence, cutover_evidence: "safe\nINJECTED=yes" },
          ],
          ["unattested writes", { ...evidence, writes_stopped: false }],
          ["string boolean", { ...evidence, restore_verified: "true" }],
          [
            "stale timestamp",
            { ...evidence, quiesced_at: evidence.quiesced_at - 3601 },
          ],
          [
            "future timestamp",
            { ...evidence, quiesced_at: evidence.quiesced_at + 120 },
          ],
          [
            "duplicate keys",
            JSON.stringify(evidence).replace("{", '{"writes_stopped":false,'),
          ],
        ];
        for (const [name, value] of invalid)
          await t.test(
            `workflow rejects ${name} without exporting evidence`,
            () => {
              assert.notEqual(validate(value).status, 0);
              assert.equal(readFileSync(output, "utf8"), "");
            },
          );
      } finally {
        unlinkSync(output);
      }
    },
  );

  test(
    "N08 Auth cutover restores the original application ACL after rehearsal",
    { timeout: 90000 },
    async () => {
      const script = read("deploy/scripts/28e-n05-cutover.sh").replaceAll(
        "\r\n",
        "\n",
      );
      const aclSql = script.match(
        /^  save auth-acl\.sql <<'AUTH_ACL_SQL'\n([\s\S]*?)^AUTH_ACL_SQL$/m,
      )?.[1];
      const verifySql = script.match(
        /^  save verify\.sql <<'AUTH_VERIFY_SQL'\n([\s\S]*?)^AUTH_VERIFY_SQL$/m,
      )?.[1];
      assert.ok(aclSql && verifySql, "missing cutover SQL");
      const migration = read(
        "deploy/database/migrations/2027-01-17-auth-operations-role-boundary.sql",
      );
      const asOwner = (db, input, extra) =>
        sql(db, `SET ROLE auth_cutover_owner;\n${input}`, extra);

      const containerId = ok(
        docker([
          "run",
          "--detach",
          "--pull=never",
          "--network",
          "none",
          "--name",
          container,
          "--label",
          `codex.run=${runId}`,
          "--env",
          "POSTGRES_HOST_AUTH_METHOD=trust",
          "postgres:18-alpine",
        ]),
      );
      try {
        for (let i = 0; ; i++) {
          if (
            docker([
              "exec",
              container,
              "pg_isready",
              "-h",
              "127.0.0.1",
              "-U",
              "postgres",
            ]).status === 0
          )
            break;
          assert.ok(i < 40, "isolated PostgreSQL did not start");
          await setTimeout(250);
        }
        ok(
          sql(
            "postgres",
            `
        CREATE ROLE auth_cutover_owner;
        CREATE ROLE svc_auth_bff;
        CREATE ROLE auth_cutover_peer;
        CREATE DATABASE auth_cutover_source OWNER auth_cutover_owner;
        CREATE DATABASE auth_cutover_restore OWNER auth_cutover_owner;
      `,
          ),
        );
        const source = "auth_cutover_source";
        const restored = "auth_cutover_restore";
        // Model an RDS catalog ACL that the logical backup does not carry.
        ok(
          sql(
            source,
            "GRANT SELECT ON pg_catalog.pg_roles TO auth_cutover_peer;",
          ),
        );
        ok(
          asOwner(
            source,
            `
        CREATE SCHEMA admin;
        CREATE SCHEMA billing;
        CREATE SCHEMA metering;
        CREATE SCHEMA provisioning;
        CREATE SEQUENCE metering.operator_subscription_notices_position_seq;
        GRANT SELECT, UPDATE, USAGE ON SEQUENCE metering.operator_subscription_notices_position_seq TO auth_cutover_owner;
        CREATE SEQUENCE metering.retained_grant_seq;
        GRANT USAGE ON SEQUENCE metering.retained_grant_seq TO auth_cutover_peer;
        GRANT USAGE ON SCHEMA admin, billing, metering, provisioning TO svc_auth_bff;
        CREATE TABLE billing.orders (status text, closed_at timestamptz, close_reason text, updated_at timestamptz);
        CREATE TABLE billing.invoices (bill_status text, updated_at timestamptz);
        CREATE TABLE billing.invoice_items (deleted_at timestamptz, updated_at timestamptz);
        CREATE TABLE billing.order_events (id int);
        CREATE TABLE metering.usage_events (id int) PARTITION BY RANGE (id);
        CREATE TABLE metering.usage_events_default PARTITION OF metering.usage_events DEFAULT;
        CREATE TABLE metering.usage_event_pools (id int) PARTITION BY RANGE (id);
        CREATE TABLE metering.usage_event_pools_default PARTITION OF metering.usage_event_pools DEFAULT;
        CREATE TABLE metering.usage_summary_hours (id int);
        CREATE TABLE metering.usage_summary_days (id int);
        CREATE TABLE metering.usage_summary_weeks (id int);
        CREATE TABLE metering.usage_summary_months (id int);
        CREATE TABLE metering.usage_summary_years (id int);
        CREATE TABLE provisioning.background_jobs (id int);
        GRANT INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA billing, metering, provisioning TO svc_auth_bff;
        GRANT UPDATE (status, closed_at, close_reason, updated_at) ON billing.orders TO svc_auth_bff;
        GRANT UPDATE (bill_status, updated_at) ON billing.invoices TO svc_auth_bff;
        GRANT UPDATE (deleted_at, updated_at) ON billing.invoice_items TO svc_auth_bff;
        GRANT UPDATE (status) ON billing.orders TO auth_cutover_peer;
        GRANT SELECT ON metering.usage_events TO svc_auth_bff;
        CREATE TABLE admin.operations_task_grants (revoked_at timestamptz, revision int);
        CREATE TABLE admin.operations_metering_profiles (id int);
        CREATE TABLE metering.operations_cost_cursor_key (id int);
        GRANT UPDATE (revoked_at, revision) ON admin.operations_task_grants TO svc_auth_bff;
        GRANT SELECT ON admin.operations_metering_profiles TO svc_auth_bff;
        GRANT INSERT ON metering.operations_cost_cursor_key TO svc_auth_bff;
        ALTER DEFAULT PRIVILEGES IN SCHEMA metering, provisioning
          GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO svc_auth_bff;
      `,
          ),
        );
        const ownerDefaults =
          "SELECT relacl IS NULL, relacl=acldefault('s',relowner) FROM pg_class " +
          "WHERE oid='metering.operator_subscription_notices_position_seq'::regclass;";
        assert.equal(ok(asOwner(source, ownerDefaults)), "f|t");
        const original = ok(asOwner(source, aclSql)).split(/\r?\n/);
        assert.ok(original.every((line) => !line.includes('"pg_catalog"')));
        const expected = original.filter((line) => line.startsWith("keep|"));
        const retainedSequenceGrant = original.find(
          (line) =>
            line.includes('"retained_grant_seq"') &&
            line.includes('"auth_cutover_peer"'),
        );
        assert.ok(retainedSequenceGrant, "missing non-owner sequence grant");
        const removedKinds = original
          .filter((line) => line.startsWith("remove|"))
          .map((line) => JSON.parse(line.slice(7))[0]);
        assert.equal(
          removedKinds.filter((kind) => kind === "relation").length,
          56,
        );
        assert.equal(
          removedKinds.filter((kind) => kind === "column").length,
          8,
        );
        assert.equal(
          removedKinds.filter((kind) => kind === "default").length,
          6,
        );
        const inverse = ok(
          asOwner(source, aclSql, ["-v", "auth_inverse=true"]),
        );
        assert.equal(inverse.split(/\r?\n/).length, removedKinds.length);
        ok(
          docker([
            "exec",
            container,
            "pg_dump",
            "-U",
            "postgres",
            "--role=auth_cutover_owner",
            "-Fc",
            "-f",
            "/tmp/auth-acl.dump",
            source,
          ]),
        );
        ok(
          docker([
            "exec",
            container,
            "pg_restore",
            "-U",
            "postgres",
            "--single-transaction",
            "--exit-on-error",
            "-d",
            restored,
            "/tmp/auth-acl.dump",
          ]),
        );
        assert.equal(ok(asOwner(restored, ownerDefaults)), "t|");
        assert.deepEqual(
          ok(asOwner(restored, aclSql)).split(/\r?\n/),
          original,
        );
        ok(
          asOwner(
            restored,
            "REVOKE USAGE ON SEQUENCE metering.retained_grant_seq FROM auth_cutover_peer;",
          ),
        );
        assert.deepEqual(
          ok(asOwner(restored, aclSql)).split(/\r?\n/),
          original.filter((line) => line !== retainedSequenceGrant),
        );
        ok(
          asOwner(
            restored,
            "GRANT USAGE ON SEQUENCE metering.retained_grant_seq TO auth_cutover_peer;",
          ),
        );
        const before = asOwner(restored, verifySql);
        assert.notEqual(before.status, 0);
        assert.match(before.stderr, /N08_AUTH_OUT_OF_SCOPE_WRITE/);
        assert.equal(
          ok(asOwner(restored, `${migration}\n${verifySql}`)),
          "N08_SCHEMA_AND_ACL_OK",
        );
        assert.deepEqual(
          ok(asOwner(restored, aclSql)).split(/\r?\n/),
          expected,
        );
        ok(asOwner(restored, `BEGIN;\n${inverse}\nCOMMIT;`));
        assert.deepEqual(
          ok(asOwner(restored, aclSql)).split(/\r?\n/),
          original,
        );
      } finally {
        ok(docker(["rm", "-f", "-v", containerId]));
      }
    },
  );

  test(
    "N09 workforce avatar cutover rehearses the approved table and grants",
    { timeout: 120000 },
    async (t) => {
      const migrationName = "2027-01-20-workforce-avatar.sql";
      const plan = ok(
        command(
          bash,
          ["deploy/scripts/28d-apply-migrations.sh", "--plan"],
          undefined,
          20000,
          {
            MIGRATE_FROM: migrationName,
            MIGRATE_UNTIL: migrationName,
            MIGRATE_TIMEOUT_SECONDS: "60",
            MIGRATE_RUN_TIMEOUT_SECONDS: "180",
          },
        ),
      );
      assert.match(plan, /^MIGRATION_SELECTED_COUNT=1$/m);
      const planHash = plan.match(
        /^MIGRATION_PLAN_SHA256=([a-f0-9]{64})$/m,
      )?.[1];
      assert.ok(planHash);
      const planGate = (hash) =>
        command(
          bash,
          ["deploy/scripts/28e-n05-cutover.sh", "--plan"],
          undefined,
          20000,
          {
            N05_CUTOVER_SCOPE: "workforce-avatar",
            MIGRATE_TARGET_SHA256: "a".repeat(64),
            MIGRATE_PLAN_SHA256: hash,
          },
        );
      assert.match(
        ok(planGate(planHash)),
        /^N09_MIGRATION_FILE=2027-01-20-workforce-avatar\.sql$/m,
      );
      assert.match(planGate("b".repeat(64)).stderr, /plan hash changed/);

      const script = read("deploy/scripts/28e-n05-cutover.sh").replaceAll(
        "\r\n",
        "\n",
      );
      const verification = script.match(
        /^  save verify\.sql <<'AVATAR_VERIFY_SQL'\n([\s\S]*?)^AVATAR_VERIFY_SQL$/m,
      )?.[1];
      const counts = script.match(
        /^save count\.sql <<'SQL'\n([\s\S]*?)^SQL$/m,
      )?.[1];
      const target = script.match(
        /^save target\.sql <<'SQL'\n([\s\S]*?)^SQL$/m,
      )?.[1];
      assert.ok(verification && counts && target);
      const migration = read("deploy/database/migrations/" + migrationName);
      const live = "vxturestudio_platform_main";
      const restored = "workforce_avatar_restore";
      const asOwner = (db, input, extra) =>
        sql(db, "SET ROLE avatar_fixture_owner;\n" + input, extra);
      const containerId = ok(
        docker([
          "run",
          "--detach",
          "--rm",
          "--pull=never",
          "--network",
          "none",
          "--name",
          container,
          "--label",
          `codex.run=${runId}`,
          "--env",
          "POSTGRES_HOST_AUTH_METHOD=trust",
          "postgres:18-alpine",
        ]),
      );
      try {
        for (let attempt = 0; ; attempt++) {
          if (
            docker([
              "exec",
              container,
              "pg_isready",
              "-h",
              "127.0.0.1",
              "-U",
              "postgres",
            ]).status === 0
          )
            break;
          assert.ok(attempt < 40, "isolated PostgreSQL did not start");
          await setTimeout(250);
        }
        ok(
          sql(
            "postgres",
            `
          CREATE ROLE avatar_fixture_owner IN ROLE pg_read_all_stats;
          CREATE ROLE platform_svc;
          CREATE ROLE svc_auth_bff;
          CREATE ROLE svc_admin_bff;
          CREATE ROLE svc_console_bff;
          CREATE ROLE svc_opera_bff;
          CREATE ROLE svc_platform_api;
          CREATE ROLE reporting_ro;
          CREATE DATABASE ${live} OWNER avatar_fixture_owner;
          CREATE DATABASE ${restored} OWNER avatar_fixture_owner;
        `,
          ),
        );
        ok(
          asOwner(
            live,
            `
          CREATE SCHEMA admin;
          GRANT USAGE ON SCHEMA admin TO platform_svc, svc_auth_bff, reporting_ro;
          ALTER DEFAULT PRIVILEGES IN SCHEMA admin
            GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO platform_svc, svc_auth_bff, svc_admin_bff, svc_console_bff;
          ALTER DEFAULT PRIVILEGES IN SCHEMA admin GRANT SELECT ON TABLES TO reporting_ro;
          CREATE TABLE admin.operator_account (id uuid PRIMARY KEY, display_name text NOT NULL);
          INSERT INTO admin.operator_account VALUES ('${id(901)}','Existing workforce profile');
          CREATE TABLE public.vx_ddl_baseline (id integer PRIMARY KEY, ddl_hash text NOT NULL);
          INSERT INTO public.vx_ddl_baseline VALUES (1,'f03040fd75fdbe2d583c8dc56d90222c');
        `,
          ),
        );
        const fingerprint = ok(asOwner(live, identitySql));
        const targetArgs = [
          "-v",
          `target=${fingerprint}`,
          "-v",
          "scope=workforce-avatar",
        ];
        ok(asOwner(live, target, targetArgs));
        assert.notEqual(
          asOwner(
            live,
            "BEGIN;\nUPDATE public.vx_ddl_baseline SET ddl_hash='stale';\n" +
              target,
            targetArgs,
          ).status,
          0,
        );
        const before = ok(asOwner(live, counts));
        const dump = ok(
          docker(["exec", container, "pg_dump", "-U", "postgres", "-d", live]),
        );
        ok(sql(restored, dump));
        assert.equal(ok(asOwner(restored, counts)), before);
        ok(asOwner(restored, migration));
        const rehearsed = ok(asOwner(restored, verification));
        assert.match(rehearsed, /^N09_AVATAR_CATALOG=\[/m);
        assert.match(rehearsed, /^N09_SCHEMA_AND_ACL_OK$/m);

        ok(asOwner(live, migration));
        assert.equal(ok(asOwner(live, verification)), rehearsed);
        assert.equal(
          ok(asOwner(live, counts))
            .split("\n")
            .filter((line) => line !== "admin.operator_avatar|0")
            .join("\n"),
          before,
        );
        assert.equal(
          ok(asOwner(live, "SELECT display_name FROM admin.operator_account;")),
          "Existing workforce profile",
        );
        assert.notEqual(asOwner(live, target, targetArgs).status, 0);

        const drift = [
          [
            "ALTER TABLE admin.operator_avatar DROP CONSTRAINT operator_avatar_operator_id_fkey;",
            "N09_AVATAR_CONSTRAINT_MISMATCH",
          ],
          [
            "GRANT SELECT ON admin.operator_avatar TO PUBLIC;",
            "N09_AVATAR_UNEXPECTED_GRANT",
          ],
          [
            "GRANT SELECT ON admin.operator_avatar TO svc_opera_bff;",
            "N09_AVATAR_UNEXPECTED_GRANT",
          ],
          [
            "GRANT UPDATE (operator_id) ON admin.operator_avatar TO svc_auth_bff;",
            "N09_AVATAR_COLUMN_ACL_MISMATCH",
          ],
          [
            "REVOKE UPDATE (bytes) ON admin.operator_avatar FROM svc_auth_bff;",
            "N09_AVATAR_COLUMN_ACL_MISMATCH",
          ],
          [
            "GRANT UPDATE ON admin.operator_avatar TO platform_svc;",
            "N09_AVATAR_TABLE_ACL_MISMATCH",
          ],
          [
            `INSERT INTO admin.operator_avatar(operator_id,content_type,bytes) VALUES ('${id(901)}','image/png',decode('01','hex'));`,
            "N09_AVATAR_SCHEMA_MISMATCH",
          ],
        ];
        for (const [change, error] of drift) {
          const result = asOwner(
            live,
            verification.replace("BEGIN READ ONLY;", `BEGIN;\n${change}`),
          );
          assert.notEqual(result.status, 0);
          assert.match(result.stderr, new RegExp(error));
        }

        assert.equal(ok(asOwner(live, verification)), rehearsed);
        t.diagnostic(
          "N09_AVATAR_REHEARSAL=1;EXISTING_TABLES_UNCHANGED=1;EMPTY_AVATAR_TABLES=2;DRIFT_CASES=" +
            drift.length,
        );
      } finally {
        const info = JSON.parse(ok(docker(["inspect", containerId])))[0];
        assert.equal(info.Id, containerId);
        assert.equal(info.Name, `/${container}`);
        assert.equal(info.Config.Labels["codex.run"], runId);
        assert.equal(info.HostConfig.NetworkMode, "none");
        ok(docker(["stop", "-t", "3", containerId]));
      }
    },
  );

  test(
    "N08 notice mirror cutover rehearses the exact queue and grants",
    { timeout: 120000 },
    async (t) => {
      const script = read("deploy/scripts/28e-n05-cutover.sh").replaceAll(
        "\r\n",
        "\n",
      );
      const verification = script.match(
        /^  save verify\.sql <<'MIRROR_VERIFY_SQL'\n([\s\S]*?)^MIRROR_VERIFY_SQL$/m,
      )?.[1];
      const counts = script.match(
        /^save count\.sql <<'SQL'\n([\s\S]*?)^SQL$/m,
      )?.[1];
      const target = script.match(
        /^save target\.sql <<'SQL'\n([\s\S]*?)^SQL$/m,
      )?.[1];
      assert.ok(
        verification && counts && target,
        "N08 mirror cutover SQL missing",
      );
      const migration = read(
        "deploy/database/migrations/2027-01-19-operator-notice-mirror-outbox.sql",
      );
      const live = "vxturestudio_platform_main";
      const restored = "notice_mirror_restore";
      const asOwner = (db, input, extra) =>
        sql(db, `SET ROLE mirror_fixture_owner;\n${input}`, extra);
      const containerId = ok(
        docker([
          "run",
          "--detach",
          "--pull=never",
          "--network",
          "none",
          "--name",
          container,
          "--label",
          `codex.run=${runId}`,
          "--env",
          "POSTGRES_HOST_AUTH_METHOD=trust",
          "postgres:18-alpine",
        ]),
      );
      try {
        for (let i = 0; ; i++) {
          if (
            docker([
              "exec",
              container,
              "pg_isready",
              "-h",
              "127.0.0.1",
              "-U",
              "postgres",
            ]).status === 0
          )
            break;
          assert.ok(i < 40, "isolated PostgreSQL did not start");
          await setTimeout(250);
        }
        ok(
          sql(
            "postgres",
            `
        CREATE ROLE mirror_fixture_owner IN ROLE pg_read_all_stats;
        CREATE ROLE platform_svc;
        CREATE ROLE reporting_ro;
        CREATE ROLE svc_admin_bff;
        CREATE ROLE svc_console_bff;
        CREATE ROLE svc_platform_api;
        CREATE ROLE svc_auth_bff;
        CREATE ROLE svc_website_bff;
        CREATE DATABASE ${live} OWNER mirror_fixture_owner;
        CREATE DATABASE ${restored} OWNER mirror_fixture_owner;
      `,
          ),
        );
        ok(
          asOwner(
            live,
            `
        CREATE SCHEMA support;
        GRANT USAGE ON SCHEMA support TO platform_svc, reporting_ro, svc_admin_bff, svc_console_bff;
        ALTER DEFAULT PRIVILEGES IN SCHEMA support GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO platform_svc;
        ALTER DEFAULT PRIVILEGES IN SCHEMA support GRANT SELECT ON TABLES TO reporting_ro;
        ALTER DEFAULT PRIVILEGES IN SCHEMA support GRANT INSERT, UPDATE ON TABLES TO svc_admin_bff, svc_console_bff, svc_auth_bff;
        CREATE TABLE support.inbox_messages (id integer PRIMARY KEY);
        INSERT INTO support.inbox_messages VALUES (1), (2);
      `,
          ),
        );
        const fingerprint = ok(asOwner(live, identitySql));
        const targetArgs = [
          "-v",
          `target=${fingerprint}`,
          "-v",
          "scope=operator-notice-mirror-outbox",
        ];
        ok(asOwner(live, target, targetArgs));
        const before = ok(asOwner(live, counts));
        const dump = ok(
          docker(["exec", container, "pg_dump", "-U", "postgres", "-d", live]),
        );
        ok(sql(restored, dump));
        assert.equal(ok(asOwner(restored, counts)), before);
        ok(asOwner(restored, migration));
        const rehearsed = ok(asOwner(restored, verification));
        assert.match(rehearsed, /^N08_MIRROR_CATALOG=\[/m);
        assert.match(rehearsed, /^N08_SCHEMA_AND_ACL_OK$/m);
        assert.equal(ok(asOwner(live, counts)), before);
        ok(asOwner(live, migration));
        assert.equal(ok(asOwner(live, verification)), rehearsed);
        assert.equal(
          ok(asOwner(live, counts)),
          `${before}\nsupport.operator_mirror_outbox|0`,
        );
        assert.notEqual(asOwner(live, target, targetArgs).status, 0);

        const drift = [
          [
            "ALTER INDEX support.idx_operator_mirror_outbox_due RENAME TO wrong_due;",
            "N08_MIRROR_INDEX_MISMATCH",
          ],
          [
            "GRANT UPDATE (title) ON support.operator_mirror_outbox TO svc_platform_api;",
            "N08_MIRROR_COLUMN_ACL_MISMATCH",
          ],
          [
            "REVOKE INSERT (body) ON support.operator_mirror_outbox FROM svc_console_bff;",
            "N08_MIRROR_COLUMN_ACL_MISMATCH",
          ],
          [
            "GRANT DELETE ON support.operator_mirror_outbox TO platform_svc;",
            "N08_MIRROR_TABLE_ACL_MISMATCH",
          ],
          [
            "GRANT SELECT ON support.operator_mirror_outbox TO PUBLIC;",
            "N08_MIRROR_UNEXPECTED_GRANT",
          ],
          [
            "INSERT INTO support.operator_mirror_outbox (reference_id,severity,title,body) VALUES ('old','info','title','body');",
            "N08_MIRROR_SCHEMA_MISMATCH",
          ],
        ];
        for (const [change, error] of drift) {
          const result = asOwner(
            live,
            verification.replace("BEGIN READ ONLY;", `BEGIN;\n${change}`),
          );
          assert.notEqual(result.status, 0);
          assert.match(result.stderr, new RegExp(error));
        }
        assert.equal(ok(asOwner(live, verification)), rehearsed);
        t.diagnostic(
          "N08_MIRROR_REHEARSAL=1;EXISTING_TABLES_UNCHANGED=1;EMPTY_QUEUES=2;DRIFT_CASES=6",
        );
      } finally {
        const info = JSON.parse(ok(docker(["inspect", containerId])))[0];
        assert.equal(info.Id, containerId);
        assert.equal(info.Name, `/${container}`);
        assert.equal(info.Config.Labels["codex.run"], runId);
        assert.equal(info.HostConfig.NetworkMode, "none");
        ok(docker(["rm", "-f", "-v", containerId]));
      }
    },
  );

  test("S04 full-history migration channel", { timeout: 240000 }, async (t) => {
    let containerId = "";
    let stream;
    const target = (db) => ok(sql(db, identitySql));
    const apply = (
      db,
      source = stream,
      hash = target(db),
      at = Math.floor(Date.now() / 1000),
    ) =>
      sql(db, source, [
        "-v",
        `target_sha256=${hash}`,
        "-v",
        `quiesced_at=${at}`,
      ]);
    const denied = (result, message) => {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr + result.stdout, new RegExp(message));
      assert.doesNotMatch(
        result.stdout,
        /MIGRATION_DONE=|MIGRATION_CHANNEL_COMPLETE=/,
      );
    };
    async function held(source, observed, work) {
      const child = spawn(
        "docker",
        [
          "exec",
          "-i",
          container,
          "psql",
          "-X",
          "-qAt",
          "-U",
          "postgres",
          "-d",
          "upgraded",
          "-v",
          "ON_ERROR_STOP=1",
        ],
        {
          cwd: root,
          env,
          windowsHide: true,
          stdio: ["pipe", "ignore", "ignore"],
        },
      );
      const closed = new Promise((done) => {
        child.once("error", done);
        child.once("close", done);
      });
      child.stdin.on("error", () => {});
      child.stdin.end(
        `SET application_name='s04-${runId}'; ${source}; SELECT pg_sleep(30);`,
      );
      try {
        let ready = false;
        for (let i = 0; i < 40; i++) {
          if (ok(sql("upgraded", observed)) === "t") {
            ready = true;
            break;
          }
          await setTimeout(100);
        }
        assert.ok(ready, "isolated competing session did not become ready");
        await work();
      } finally {
        ok(
          sql(
            "upgraded",
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='s04-${runId}' AND datname=current_database();`,
          ),
        );
        await closed;
      }
    }
    try {
      containerId = ok(
        docker([
          "run",
          "--detach",
          "--pull=never",
          "--network",
          "none",
          "--name",
          container,
          "--label",
          `codex.run=${runId}`,
          "--env",
          "POSTGRES_HOST_AUTH_METHOD=trust",
          "postgres:18-alpine",
          "-c",
          "max_prepared_transactions=10",
        ]),
      );
      t.diagnostic(`S04_CONTAINER_CREATED=${container}`);
      for (let i = 0; ; i++) {
        // The initdb server accepts socket connections before the final server starts.
        if (
          docker([
            "exec",
            container,
            "pg_isready",
            "-h",
            "127.0.0.1",
            "-U",
            "postgres",
          ]).status === 0
        )
          break;
        assert.ok(i < 40, "isolated PostgreSQL did not start");
        await setTimeout(250);
      }
      await t.test(
        "N05 preflight and backup require the reviewed database and a pending migration",
        () => {
          const script = read("deploy/scripts/28e-n05-cutover.sh").replaceAll(
            "\r\n",
            "\n",
          );
          const targetGuard = script.match(
            /^save target\.sql <<'SQL'\n([\s\S]*?)^SQL$/m,
          )?.[1];
          assert.ok(targetGuard, "N05 shared target guard SQL missing");
          const preflight = script.match(
            /^check_target\(\) \{\n[^\n]*<<'SQL'\n([\s\S]*?)^SQL$/m,
          )?.[1];
          // Run the live backup's guard before it spawns pg_dump.
          const backupGuard = script.match(
            /^save backup\.sql <<'SQL'\n([\s\S]*?)^SELECT pg_export_snapshot\(\)/m,
          )?.[1];
          assert.ok(preflight, "N05 preflight SQL missing");
          assert.ok(backupGuard, "N05 backup guard SQL missing");

          const db = "vxturestudio_platform_main";
          ok(sql("postgres", "CREATE DATABASE vxturestudio_platform_main;"));
          ok(
            sql(
              db,
              "CREATE SCHEMA billing; CREATE SCHEMA metering; CREATE TABLE metering.subscription_histories (id uuid);",
            ),
          );
          assert.match(preflight, /^\\i \/target\.sql$/m);
          assert.match(backupGuard, /^\\i \/evidence\/target\.sql$/m);
          const check = preflight.replace(
            /^\\i \/target\.sql$/m,
            () => targetGuard,
          );
          const backup =
            backupGuard.replace(
              /^\\i \/evidence\/target\.sql$/m,
              () => targetGuard,
            ) + "SELECT 'BACKUP_TARGET_OK';\nROLLBACK;\n";
          const host = ["-h", "127.0.0.1"];
          const matching = ok(sql(db, identitySql, host));
          const different = ok(sql("postgres", identitySql, host));
          const options = (scope, target) => [
            ...host,
            "-v",
            "scope=" + scope,
            "-v",
            "target=" + target,
          ];

          for (const scope of [
            "cancellation-settlement",
            "operator-renewal",
            "operator-notice-outbox",
          ]) {
            assert.equal(
              ok(sql(db, check, options(scope, matching))),
              "DRAIN=0:0:0",
            );
            assert.equal(
              ok(sql(db, backup, options(scope, matching))),
              "BACKUP_TARGET_OK",
            );
            for (const source of [check, backup]) {
              denied(
                sql(db, source, options(scope, different)),
                "division by zero",
              );
            }
          }
          ok(
            sql(
              db,
              "CREATE TABLE billing.subscription_cancellation_settlements (id uuid);",
            ),
          );
          assert.equal(
            ok(sql(db, check, options("operator-renewal", matching))),
            "DRAIN=0:0:0",
          );
          ok(
            sql(
              db,
              "ALTER TABLE metering.subscription_histories ADD COLUMN renewal_request_id uuid;",
            ),
          );
          ok(
            sql(
              db,
              "CREATE SEQUENCE metering.operator_subscription_notices_position_seq;",
            ),
          );
          for (const source of [check, backup]) {
            denied(
              sql(db, source, options("operator-notice-outbox", matching)),
              "division by zero",
            );
          }
          ok(
            sql(
              db,
              "ALTER SEQUENCE metering.operator_subscription_notices_position_seq RENAME TO isolated_sequence; CREATE TABLE metering.operator_subscription_notices (id uuid);",
            ),
          );
          for (const scope of [
            "cancellation-settlement",
            "operator-renewal",
            "operator-notice-outbox",
            "unknown",
          ]) {
            for (const source of [check, backup]) {
              denied(
                sql(db, source, options(scope, matching)),
                "division by zero",
              );
            }
          }
          ok(
            sql(
              db,
              `
            CREATE ROLE svc_auth_bff;
            CREATE TABLE billing.orders (status text);
            GRANT UPDATE (status) ON billing.orders TO svc_auth_bff;
            CREATE TABLE public.vx_ddl_baseline (id integer PRIMARY KEY, ddl_hash text);
            INSERT INTO public.vx_ddl_baseline VALUES (1, 'stale');
          `,
            ),
          );
          const auth = options("auth-operations-role-boundary", matching);
          for (const source of [check, backup]) {
            denied(sql(db, source, auth), "division by zero");
          }
          ok(
            sql(
              db,
              `
            UPDATE public.vx_ddl_baseline SET ddl_hash='ccad5de1a40fb24f64f25224917951da' WHERE id=1;
          `,
            ),
          );
          assert.equal(ok(sql(db, check, auth)), "DRAIN=0:0:0");
          assert.equal(ok(sql(db, backup, auth)), "BACKUP_TARGET_OK");
          ok(
            sql(
              db,
              "REVOKE UPDATE (status) ON billing.orders FROM svc_auth_bff;",
            ),
          );
          for (const source of [check, backup]) {
            denied(sql(db, source, auth), "division by zero");
          }
          ok(sql(db, "DROP ROLE svc_auth_bff;"));

          const rollup = options("usage-rollup-heartbeat", matching);
          ok(sql(db, "CREATE ROLE svc_usage_rollup LOGIN;"));
          for (const source of [check, backup]) {
            denied(sql(db, source, rollup), "division by zero");
          }
          ok(
            sql(
              db,
              "CREATE SCHEMA provisioning; CREATE TABLE provisioning.background_jobs (job_name text);",
            ),
          );
          assert.equal(ok(sql(db, check, rollup)), "DRAIN=0:0:0");
          assert.equal(ok(sql(db, backup, rollup)), "BACKUP_TARGET_OK");
          ok(
            sql(
              db,
              "CREATE ROLE other_owner; ALTER TABLE provisioning.background_jobs OWNER TO other_owner;",
            ),
          );
          for (const source of [check, backup]) {
            denied(sql(db, source, rollup), "division by zero");
          }
          ok(
            sql(
              db,
              "ALTER TABLE provisioning.background_jobs OWNER TO postgres; DROP ROLE other_owner; CREATE FUNCTION metering.start_usage_rollup_run(integer) RETURNS text LANGUAGE sql AS 'SELECT NULL::text';",
            ),
          );
          for (const source of [check, backup]) {
            denied(sql(db, source, rollup), "division by zero");
          }
          ok(sql(db, "DROP ROLE svc_usage_rollup;"));
        },
      );
      ok(
        docker([
          "cp",
          resolve(root, "deploy/database/migrations"),
          `${container}:/migrations`,
        ]),
      );
      // Release archives use the repository's LF policy. Windows checkout CRLF
      // must not become a different stored dollar-quoted function body in tests.
      for (const file of migrations) {
        const source = read(`deploy/database/migrations/${file}`);
        if (source.includes("\r\n"))
          ok(
            docker(
              ["exec", "-i", container, "tee", `/migrations/${file}`],
              source.replaceAll("\r\n", "\n"),
            ),
          );
      }
      ok(docker(["exec", container, "mkdir", "-p", "/verify"]));
      ok(
        docker([
          "cp",
          resolve(
            root,
            "deploy/database/verify/migration-cutover-preflight.sql",
          ),
          `${container}:/verify/migration-cutover-preflight.sql`,
        ]),
      );
      ok(
        docker([
          "cp",
          resolve(root, "deploy/database/ddl/98_column_locks.sql"),
          `${container}:/column_locks.sql`,
        ]),
      );
      ok(docker(["exec", container, "mkdir", "-p", "/ddl"]));
      ok(
        docker([
          "cp",
          resolve(root, "deploy/database/ddl/98_column_locks.sql"),
          `${container}:/ddl/98_column_locks.sql`,
        ]),
      );
      stream = ok(
        command(bash, [
          "deploy/scripts/lib/migration-plan.sh",
          "sql",
          "deploy",
        ]),
      );
      ok(sql("postgres", "CREATE DATABASE upgraded;"));
      let ddl = "";
      for (const file of readdirSync(resolve(root, "deploy/database/ddl"))
        .filter((n) => /^\d+_.*\.sql$/.test(n))
        .sort()) {
        if (
          [
            "53_wallet.sql",
            "54_wallet_cards.sql",
            "98_column_locks.sql",
          ].includes(file)
        )
          continue;
        let source = read(`deploy/database/ddl/${file}`);
        if (file === "50_metering.sql")
          source = source
            .replace(/^    renewal_request_id[^\n]*\n/m, "")
            .replace(
              /,\r?\n    CONSTRAINT chk_subscription_histories_renewal_request[^\n]*/,
              "",
            )
            .replace(
              /^CREATE UNIQUE INDEX uidx_subscription_histories_renewal_request[\s\S]*?;\r?\n/m,
              "",
            );
        if (file === "52_billing.sql")
          source = source
            .split("-- B02 refund allocation foundation:")[0]
            .replace(/^    calculation_snapshot jsonb,\r?\n/m, "")
            .replace(
              /^    CONSTRAINT chk_refunds_calculation_object[^\n]*\n/m,
              "",
            );
        if (file === "56_promotion.sql")
          source = read(
            "deploy/database/verify/fixtures/promotion-before-ownership.sql",
          );
        if (file === "90_cross_schema_fk.sql")
          source = source.split("-- Promotion B02 expansion:")[0];
        ddl += source + "\n";
      }
      ok(sql("upgraded", ddl));
      // Modern DDL includes an empty settlement table introduced on Dec27.
      // Remove it only from this initial historical fixture; the unmodified
      // full stream must create it at Dec27, after Dec14's strict repair guard.
      removeFutureSettlementFixture("upgraded");
      // Jan09 creates historical Office state; Jan15 retires it after the
      // unmodified Jan11/12/13 sequence. Fresh DDL no longer creates that state.
      // The real legacy database has these explicit names, rather than both the
      // inline clean-install names and a second historical migration constraint.
      ok(
        sql(
          "upgraded",
          "ALTER TABLE account.user_profiles RENAME CONSTRAINT user_profiles_gender_check TO chk_user_profiles_gender; ALTER TABLE tenancy.tenant_contacts RENAME CONSTRAINT tenant_contacts_gender_check TO chk_tenant_contacts_gender;",
        ),
      );
      ok(sql("upgraded", baselineColumnLocks()));
      ok(
        command(process.execPath, [
          fileURLToPath(import.meta.url),
          "--seed-catalog",
          container,
          runId,
        ]),
      );
      // The general seed has no CoSpace catalog. Full history requires the two
      // published v1 capacities checked by its narrowly scoped seat migration.
      // Model an already-canonical catalog; do not rewrite that historical SQL.
      ok(
        sql(
          "upgraded",
          `BEGIN;
           INSERT INTO product.products(id,product_code,product_name,product_type,layer)
             VALUES('${id(100201)}','cospace','CoSpace QA','collaboration_platform','L2');
           INSERT INTO product.plans(id,plan_code,plan_name) VALUES
             ('${id(100202)}','cospace-pro','CoSpace Pro QA'),
             ('${id(100203)}','cospace-business','CoSpace Business QA');
           INSERT INTO product.plan_versions(id,plan_id,version_no) VALUES
             ('${id(100204)}','${id(100202)}',1),
             ('${id(100205)}','${id(100203)}',1);
           INSERT INTO product.plan_components(plan_version_id,product_id,tier,quota) VALUES
             ('${id(100204)}','${id(100201)}','pro','{"seat.max":1}'),
             ('${id(100205)}','${id(100201)}','business','{"seat.max":5}');
           UPDATE product.plan_versions SET status='published',is_locked=true,published_at=now()
             WHERE id IN ('${id(100204)}','${id(100205)}');
           UPDATE product.plans SET current_version_id='${id(100204)}' WHERE id='${id(100202)}';
           UPDATE product.plans SET current_version_id='${id(100205)}' WHERE id='${id(100203)}';
           COMMIT;`,
        ),
      );
      // The observed pre-upgrade database already permits legacy balance rows.
      // Model that catalog state independently of the current seed implementation.
      ok(
        sql(
          "upgraded",
          "ALTER TABLE billing.payments DROP CONSTRAINT chk_payments_pay_source; ALTER TABLE billing.payments ADD CONSTRAINT chk_payments_pay_source CHECK(pay_source IN ('online','offline','voucher','balance'));",
        ),
      );
      ok(
        sql(
          "upgraded",
          `INSERT INTO account.users(id,account,phone,phone_verified_at) VALUES('${id(1)}','s04-private','+8613900004004',now());
      INSERT INTO tenancy.tenants(id,name,type,owner_user_id) VALUES('${id(2)}','S04','organization','${id(1)}');
      INSERT INTO tenancy.workspaces(id,tenant_id,name) VALUES('${id(3)}','${id(2)}','S04');\n` +
            read(
              "deploy/database/verify/fixtures/voucher-migration-legacy.sql",
            ),
        ),
      );
      const before = facts("upgraded");
      await t.test(
        "retired runtime enrollment and cluster-role migration safety",
        runtimeRetirementRegression,
      );
      await t.test(
        "Office retirement preserves unapproved data and dependencies",
        async (context) => {
          await officeRetirementRegression(context, { read, sql, ok });
        },
      );
      await t.test(
        "S07-R1a invitation migration safety",
        invitationMigrationRegression,
      );
      await t.test(
        "catalog reseed preserves legacy balance payment evidence",
        () => {
          ok(
            command(process.execPath, [
              fileURLToPath(import.meta.url),
              "--seed-catalog",
              container,
              runId,
            ]),
          );
          assert.deepEqual(facts("upgraded"), before);
        },
      );
      await t.test(
        "owner verification is read-only for every audit file",
        async (t) => {
          // Run the actual checker inside this private container. The Docker shim
          // reuses it instead of creating a connection to the production network.
          ok(
            docker([
              "exec",
              container,
              "mkdir",
              "-p",
              "/s05-checker/scripts",
              "/s05-checker/database/ddl",
              "/s05-checker/database/verify",
              "/s05-runtime/secrets",
            ]),
          );
          const put = (path, value) =>
            ok(docker(["exec", "-i", container, "tee", path], value));
          put(
            "/s05-runtime/secrets/rds-owner.env",
            "DATABASE_URL=unused-by-private-test\n",
          );
          put(
            "/s05-checker/database/ddl/00_s05.sql",
            "CREATE TABLE s05_private_fixture(id int);\n",
          );
          const shim = `docker() {
  [ "$1" = run ] || return 90
  shift
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --rm) shift ;;
      --network|--env-file|-v) shift 2 ;;
      --env) export "$2"; shift 2 ;;
      postgres:18-alpine) shift; "$@"; return $? ;;
      *) return 91 ;;
    esac
  done
}
export RUNTIME_DIR=/s05-runtime
# The URL deliberately overrides the startup default. BEGIN READ ONLY must win.
export DATABASE_URL='postgresql://postgres@127.0.0.1/upgraded?options=-c%20default_transaction_read_only%3Doff'
`;
          put(
            "/s05-checker/scripts/check.sh",
            shim + read("deploy/scripts/30-verify-platform-baseline.sh"),
          );
          const auditFiles = [
            "baseline-assertions.sql",
            "column-locks-drift.sql",
            "database-timezone.sql",
          ];
          const assertion = `DO $$ BEGIN
          IF current_user<>'postgres' OR current_setting('transaction_read_only')<>'on'
            OR current_setting('statement_timeout')<>'20s' OR current_setting('lock_timeout')<>'1s'
          THEN RAISE EXCEPTION 'S05_READONLY_POLICY_MISSING'; END IF;
        END $$; SELECT 'S05_READONLY_OK';\n`;
          for (const file of auditFiles) {
            put(`/s05-checker/database/verify/${file}`, assertion);
            ok(
              docker([
                "exec",
                container,
                "ln",
                "-s",
                `/s05-checker/database/verify/${file}`,
                `/verify/${file}`,
              ]),
            );
          }
          ok(sql("upgraded", "CREATE TABLE public.s05_write_probe(id int);"));
          const run = () =>
            docker(["exec", container, "sh", "/s05-checker/scripts/check.sh"]);
          await t.test(
            "all three audits observe owner, read-only and bounded timeouts",
            () => {
              const output = ok(run());
              assert.equal([...output.matchAll(/S05_READONLY_OK/g)].length, 3);
              assert.match(output, /baseline audit PASSED/);
            },
          );
          for (const file of auditFiles)
            await t.test(`rejects a write injected into ${file}`, () => {
              put(
                `/s05-checker/database/verify/${file}`,
                "INSERT INTO public.s05_write_probe VALUES(1);\n",
              );
              try {
                const result = run();
                assert.notEqual(result.status, 0);
                assert.match(result.stderr, /read-only transaction/);
                assert.doesNotMatch(result.stdout, /baseline audit PASSED/);
                assert.equal(
                  ok(
                    sql(
                      "upgraded",
                      "SELECT count(*) FROM public.s05_write_probe;",
                    ),
                  ),
                  "0",
                );
              } finally {
                put(`/s05-checker/database/verify/${file}`, assertion);
              }
            });
          assert.deepEqual(facts("upgraded"), before);
          t.diagnostic("S05_READONLY_TESTS_PASSED=4");
          ok(sql("upgraded", "DROP TABLE public.s05_write_probe;"));
        },
      );
      const backup = ok(
        docker([
          "exec",
          container,
          "pg_dump",
          "-U",
          "postgres",
          "-d",
          "upgraded",
          "--no-owner",
          "--no-comments",
        ]),
      );
      await t.test("rejects another database identity before DDL", () =>
        denied(
          apply("upgraded", stream, "0".repeat(64)),
          "MIGRATION_TARGET_MISMATCH",
        ),
      );
      await t.test("rejects stale cutover evidence before DDL", () =>
        denied(
          apply(
            "upgraded",
            stream,
            target("upgraded"),
            Math.floor(Date.now() / 1000) - 3601,
          ),
          "MIGRATION_CUTOVER_EVIDENCE_EXPIRED",
        ),
      );
      await t.test(
        "refuses an owner without complete transaction visibility",
        () => {
          ok(sql("upgraded", "CREATE ROLE s04_limited;"));
          const source = "SET ROLE s04_limited;\n" + stream;
          const hash = ok(
            sql("upgraded", "SET ROLE s04_limited;\n" + identitySql),
          );
          denied(
            apply("upgraded", source, hash),
            "MIGRATION_ACTIVITY_VISIBILITY_REQUIRED",
          );
        },
      );
      await t.test("rejects active transactions without terminating them", () =>
        held(
          "BEGIN",
          `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name='s04-${runId}' AND xact_start IS NOT NULL);`,
          () => denied(apply("upgraded"), "MIGRATION_TRANSACTIONS_NOT_DRAINED"),
        ),
      );
      await t.test("rejects a competing migration session", () =>
        held(
          "SELECT pg_advisory_lock(742138660,1)",
          "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted);",
          () => denied(apply("upgraded"), "MIGRATION_LOCK_BUSY"),
        ),
      );
      await t.test("rejects prepared transactions", () => {
        ok(
          sql(
            "upgraded",
            "BEGIN; SELECT 1; PREPARE TRANSACTION 's04-prepared';",
          ),
        );
        try {
          denied(
            apply("upgraded"),
            "MIGRATION_PREPARED_TRANSACTIONS_NOT_DRAINED",
          );
        } finally {
          ok(sql("upgraded", "ROLLBACK PREPARED 's04-prepared';"));
        }
      });
      await t.test(
        "rolls back a failed transaction and does not start later files",
        () => {
          const failing = stream.replace(
            `\\i /migrations/${migrations[0]}`,
            "BEGIN; CREATE TABLE public.s04_probe(id int); SELECT 1/0; COMMIT;",
          );
          denied(apply("upgraded", failing), "division by zero");
          assert.equal(
            ok(
              sql(
                "upgraded",
                "SELECT to_regclass('public.s04_probe') IS NULL;",
              ),
            ),
            "t",
          );
          assert.deepEqual(facts("upgraded"), before);
        },
      );
      let fullPassed = false;
      await t.test(
        "operator renewal rolls back its column when index creation fails",
        () => {
          const migration =
            "2026-12-17-operator-subscription-renewal-idempotency.sql";
          const source = read("deploy/database/migrations/" + migration);
          const broken = source.replace(
            "ON metering.subscription_histories (subscription_id, actor_id, renewal_request_id)",
            "ON metering.subscription_histories (missing_subscription_id, actor_id, renewal_request_id)",
          );
          assert.notEqual(broken, source);
          const renewalStream = ok(
            command(
              bash,
              ["deploy/scripts/lib/migration-plan.sh", "sql", "deploy"],
              undefined,
              60000,
              {
                MIGRATE_FROM: migration,
                MIGRATE_UNTIL: migration,
              },
            ),
          );
          const beforeColumn =
            "SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid='metering.subscription_histories'::regclass AND attname='renewal_request_id' AND NOT attisdropped);";
          assert.equal(ok(sql("upgraded", beforeColumn)), "f");
          denied(
            apply(
              "upgraded",
              renewalStream.replace(
                "\\i /migrations/" + migration,
                () => broken,
              ),
            ),
            'column "missing_subscription_id" does not exist',
          );
          assert.equal(ok(sql("upgraded", beforeColumn)), "f");
        },
      );
      await t.test(
        `replays all ${migrations.length} historical files through the real session`,
        () => {
          const result = apply("upgraded");
          ok(result);
          const done = [
            ...result.stdout.matchAll(/^MIGRATION_DONE=(.+)$/gm),
          ].map((m) => m[1].trim());
          assert.deepEqual(done, migrations);
          assert.match(result.stdout, /COLUMN_LOCKS_DONE/);
          assert.match(result.stdout, /MIGRATION_CHANNEL_COMPLETE=/);
          assert.deepEqual(facts("upgraded"), before);
          assert.equal(
            ok(
              sql(
                "upgraded",
                "SELECT to_regclass('product.runtime_gateway_profiles') IS NULL AND NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='svc_runtime_gateway');",
              ),
            ),
            "t",
          );
          fullPassed = true;
        },
      );
      if (fullPassed) {
        await t.test(
          "operator renewal verification accepts the migrated audit history",
          () => {
            const script = read("deploy/scripts/28e-n05-cutover.sh").replaceAll(
              "\r\n",
              "\n",
            );
            const verification = script.match(
              /^  save verify\.sql <<'SQL'\n([\s\S]*?)^SQL$/m,
            )?.[1];
            assert.ok(verification, "N05 renewal verification SQL missing");
            assert.equal(
              ok(sql("upgraded", verification)),
              "N05_SCHEMA_AND_ACL_OK",
            );
          },
        );
        await t.test(
          "operator notice verification rejects drift in queue indexes and permissions",
          () => {
            const script = read("deploy/scripts/28e-n05-cutover.sh").replaceAll(
              "\r\n",
              "\n",
            );
            const verification = script.match(
              /^  save verify\.sql <<'OUTBOX_SQL'\n([\s\S]*?)^OUTBOX_SQL$/m,
            )?.[1];
            assert.ok(verification, "N05 notice verification SQL missing");
            const expected = "N05_SCHEMA_AND_ACL_OK";
            assert.equal(ok(sql("upgraded", verification)), expected);

            // Abort each injected change when the guard rejects it.
            const cases = [
              [
                "ALTER INDEX metering.idx_operator_subscription_notices_due RENAME TO bad_pending_index;",
                "N05_NOTICE_INDEX_MISMATCH",
              ],
              [
                "GRANT UPDATE (action) ON metering.operator_subscription_notices TO svc_platform_api;",
                "N05_NOTICE_COLUMN_ACL_MISMATCH",
              ],
              [
                "REVOKE UPDATE (available_at) ON metering.operator_subscription_notices FROM svc_platform_api;",
                "N05_NOTICE_COLUMN_ACL_MISMATCH",
              ],
              [
                "GRANT DELETE ON metering.operator_subscription_notices TO svc_admin_bff;",
                "N05_NOTICE_TABLE_ACL_MISMATCH",
              ],
            ];
            for (const [change, error] of cases) {
              const injected = verification.replace(
                /^BEGIN READ ONLY;/,
                () => "BEGIN;\n" + change,
              );
              assert.notEqual(injected, verification);
              denied(sql("upgraded", injected), error);
            }
            assert.equal(ok(sql("upgraded", verification)), expected);
          },
        );
        await t.test(
          "usage rollup cutover rejects direct heartbeat writes and public function access",
          () => {
            const script = read("deploy/scripts/28e-n05-cutover.sh").replaceAll(
              "\r\n",
              "\n",
            );
            const verification = script.match(
              /^  save verify\.sql <<'ROLLUP_VERIFY_SQL'\n([\s\S]*?)^ROLLUP_VERIFY_SQL$/m,
            )?.[1];
            assert.ok(
              verification,
              "N08 usage rollup verification SQL missing",
            );
            assert.equal(
              ok(sql("upgraded", verification)),
              "N08_SCHEMA_AND_ACL_OK",
            );
            for (const [change, error] of [
              [
                "GRANT UPDATE (status) ON provisioning.background_jobs TO svc_usage_rollup;",
                "N08_ROLLUP_TABLE_ACL_MISMATCH",
              ],
              [
                "GRANT EXECUTE ON FUNCTION metering.start_usage_rollup_run(integer) TO PUBLIC;",
                "N08_ROLLUP_FUNCTION_SCOPE_MISMATCH",
              ],
            ]) {
              const injected = verification.replace(
                /^BEGIN READ ONLY;/,
                () => "BEGIN;\n" + change,
              );
              assert.notEqual(injected, verification);
              denied(sql("upgraded", injected), error);
            }
            assert.equal(
              ok(sql("upgraded", verification)),
              "N08_SCHEMA_AND_ACL_OK",
            );
          },
        );
        await t.test(
          "S08-R4a actual catalog and legacy partition safety",
          schemaParityRegression,
        );
        await t.test(
          "S08-R4c real read-only baseline audits",
          baselineReadonlyRegression,
        );
        await t.test(
          "final-state full history refuses its Dec14 prerequisite and retirement replays safely",
          () => {
            const guardSql =
              "SELECT pg_get_functiondef('billing.check_wallet_funding_capacity()'::regprocedure);";
            const guard = ok(sql("upgraded", guardSql));
            const finalCatalog = JSON.parse(
              ok(sql("upgraded", schemaCatalogSql)),
            );
            const futureDependencySql = `SELECT pg_get_constraintdef(oid) FROM pg_constraint
              WHERE conrelid='metering.operations_settlements'::regclass
                AND contype='f' AND confrelid='metering.usage_events'::regclass
                AND conparentid=0;`;
            const futureDependency = ok(sql("upgraded", futureDependencySql));
            assert.match(
              futureDependency,
              /FOREIGN KEY.*usage_event_id.*usage_event_created_at/,
            );
            // Earlier files commit separately before Dec14 rejects its future FK.
            // Keep those expected partial effects inside this disposable clone.
            const refusalDb = "final_history_refusal";
            const columnGrantsSql = `SELECT jsonb_agg(jsonb_build_array(n.nspname,c.relname,a.attname,a.attacl)
              ORDER BY n.nspname,c.relname,a.attnum)
              FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
              JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE a.attnum>0 AND NOT a.attisdropped
                AND (n.nspname||'.'||c.relname) IN
                  ('appoidc.oidc_clients','metering.capability_usage_events','product.platform_metrics',
                   'product.product_metrics','product.products','metering.usage_gauges');`;
            ok(
              sql(
                "postgres",
                `CREATE DATABASE ${refusalDb} TEMPLATE upgraded;`,
              ),
            );
            try {
              const grantsBefore = ok(sql(refusalDb, columnGrantsSql));
              const factsBefore = facts(refusalDb);
              const knownColumnGrantSql =
                "SELECT has_column_privilege('platform_svc','appoidc.oidc_clients','token_endpoint_auth_method','UPDATE');";
              assert.equal(ok(sql(refusalDb, knownColumnGrantSql)), "t");
              assert.equal(
                ok(
                  sql(
                    refusalDb,
                    "SELECT to_regclass('product.runtime_gateway_profiles') IS NULL AND NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='svc_runtime_gateway');",
                  ),
                ),
                "t",
              );
              const repeatedHistory = apply(refusalDb);
              assert.notEqual(repeatedHistory.status, 0);
              assert.match(
                repeatedHistory.stderr,
                /PARTITION_REPAIR_DEPENDENCY_DRIFT/,
              );
              assert.match(
                repeatedHistory.stdout,
                /MIGRATION_BEGIN=2026-12-14-partition-boundary-utc.sql/,
              );
              assert.doesNotMatch(
                repeatedHistory.stdout,
                /MIGRATION_DONE=2026-12-14-partition-boundary-utc.sql|MIGRATION_BEGIN=2027-01-14-retire-runtime-gateway.sql|MIGRATION_CHANNEL_COMPLETE=/,
              );
              assert.equal(
                ok(sql(refusalDb, futureDependencySql)),
                futureDependency,
              );
              assert.deepEqual(facts(refusalDb), factsBefore);
              assert.notEqual(
                ok(sql(refusalDb, columnGrantsSql)),
                grantsBefore,
              );
              assert.equal(
                ok(sql(refusalDb, knownColumnGrantSql)),
                "f",
                "Historical files committed their old grants before Dec14 refused the stream",
              );
            } finally {
              ok(sql("postgres", `DROP DATABASE ${refusalDb};`));
            }
            assert.deepEqual(
              JSON.parse(ok(sql("upgraded", schemaCatalogSql))),
              finalCatalog,
            );
            assert.equal(
              ok(sql("upgraded", futureDependencySql)),
              futureDependency,
            );
            assert.deepEqual(facts("upgraded"), before);
            assert.equal(ok(sql("upgraded", guardSql)), guard);
            const retirement = read(
              "deploy/database/migrations/2027-01-14-retire-runtime-gateway.sql",
            );
            ok(sql("upgraded", retirement));
            ok(sql("upgraded", retirement));
            assert.deepEqual(facts("upgraded"), before);
            assert.equal(ok(sql("upgraded", guardSql)), guard);
            assert.equal(
              ok(sql("upgraded", futureDependencySql)),
              futureDependency,
            );
            assert.deepEqual(
              JSON.parse(ok(sql("upgraded", schemaCatalogSql))),
              finalCatalog,
            );
            assert.equal(
              ok(
                sql(
                  "upgraded",
                  "SELECT to_regclass('product.runtime_gateway_profiles') IS NULL AND NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='svc_runtime_gateway');",
                ),
              ),
              "t",
            );
            ok(
              sql(
                "upgraded",
                read("deploy/database/verify/column-locks-drift.sql"),
              ),
            );
            t.diagnostic(
              "FINAL_HISTORY_REPEAT_REJECTED=PARTITION_REPAIR_DEPENDENCY_DRIFT;PRIOR_FILES_COMMITTED_IN_PRIVATE_CLONE=true;JAN14_REPLAYS=2",
            );
          },
        );
        await t.test(
          "restores the upgraded backup with final guards and grants",
          () => {
            const guardSql =
              "SELECT pg_get_functiondef('billing.check_wallet_funding_capacity()'::regprocedure);";
            const upgradedBackup = ok(
              docker([
                "exec",
                container,
                "pg_dump",
                "-U",
                "postgres",
                "-d",
                "upgraded",
                "--no-owner",
                "--no-comments",
              ]),
            );
            ok(sql("postgres", "CREATE DATABASE recovered_after;"));
            ok(sql("recovered_after", upgradedBackup));
            assert.deepEqual(facts("recovered_after"), facts("upgraded"));
            assert.equal(
              ok(sql("recovered_after", guardSql)),
              ok(sql("upgraded", guardSql)),
            );
            assert.equal(
              ok(
                sql(
                  "recovered_after",
                  "SELECT has_table_privilege('platform_svc','billing.wallet_entries','UPDATE') OR has_column_privilege('platform_svc','promotion.vouchers','id','UPDATE');",
                ),
              ),
              "f",
            );
          },
        );
      }
      await t.test(
        "restores the pre-upgrade backup only into a separate database",
        () => {
          ok(sql("postgres", "CREATE DATABASE recovered;"));
          ok(sql("recovered", backup));
          assert.deepEqual(facts("recovered"), before);
          assert.equal(
            ok(
              sql(
                "recovered",
                "SELECT to_regclass('billing.wallet_accounts') IS NULL;",
              ),
            ),
            "t",
          );
          assert.deepEqual(facts("upgraded"), before);
        },
      );
    } finally {
      if (containerId) {
        assert.match(containerId, /^[a-f0-9]{64}$/);
        const info = JSON.parse(ok(docker(["inspect", containerId])))[0];
        assert.equal(info.Id, containerId);
        assert.equal(info.Name, "/" + container);
        assert.equal(info.Config.Labels["codex.run"], runId);
        ok(docker(["rm", "--force", "--volumes", containerId]));
        assert.equal(
          ok(
            docker([
              "ps",
              "-aq",
              "--no-trunc",
              "--filter",
              "id=" + containerId,
            ]),
          ),
          "",
        );
        t.diagnostic(
          `VOUCHER_CONTAINER_CLEANUP=${JSON.stringify({ id: containerId, name: container, runId, cleaned: true, remaining: false })}`,
        );
        t.diagnostic(`S04_CONTAINER_CLEANED=${container}`);
      }
    }
  });
}

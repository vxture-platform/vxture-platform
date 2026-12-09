/**
 * Forward-only Office migration, immutable bindings and least-privilege roles.
 * @package @vxture/bff-opera
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-09
 */
import { it, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

// ============================================================================
// Use only caller-provided admin access and randomly named disposable objects.
// ============================================================================
it.runIf(
  Boolean(
    process.env.OFFICE_TEST_ADMIN_URL || process.env.OFFICE_TEST_DATABASE_URL,
  ),
)(
  "Office forward migration, schema parity, immutable sessions and runtime grants",
  async () => {
    const adminAddress = new URL(
      process.env.OFFICE_TEST_ADMIN_URL ??
        process.env.OFFICE_TEST_DATABASE_URL!,
    );
    if (!process.env.OFFICE_TEST_ADMIN_URL) {
      if (!/^\/p6_office_[a-z0-9]+$/.test(adminAddress.pathname))
        throw new Error("Disposable p6_office database required");
      adminAddress.pathname = "/postgres";
    }
    const adminUrl = adminAddress.href;
    const admin = new Pool({ connectionString: adminUrl, max: 1 });
    const suffix = randomUUID().replaceAll("-", "");
    const prefix = `office_${suffix.slice(0, 10)}`;
    const names = [
      "svc_platform_api",
      "svc_auth_bff",
      "svc_admin_bff",
      "svc_opera_bff",
      "svc_console_bff",
      "platform_svc",
    ];
    const roles = names.map((name) => `${prefix}_${name}`);
    const fixtures: { database: string; pool: Pool; url: string }[] = [];
    const clients: Pool[] = [];
    const file = (name: string) =>
      readFile(
        new URL(`../../../../deploy/database/${name}`, import.meta.url),
        "utf8",
      );
    const mapRoles = (sql: string) =>
      names.reduce(
        (value, name) => value.replaceAll(name, `${prefix}_${name}`),
        sql,
      );
    const createFixture = async (kind: string) => {
      const database = `p6_office_${kind}_${suffix}`;
      await admin.query(`CREATE DATABASE ${database}`);
      const url = new URL(adminUrl);
      url.pathname = `/${database}`;
      const pool = new Pool({ connectionString: url.href, max: 1 });
      const fixture = { database, pool, url: url.href };
      fixtures.push(fixture);
      await pool.query(`CREATE SCHEMA product; CREATE SCHEMA appoidc;
        CREATE TABLE product.products(id uuid PRIMARY KEY,product_code text,deleted_at timestamptz);
        CREATE TABLE product.product_webhooks(product_id uuid,edge_domain text);
        CREATE TABLE appoidc.oidc_clients(client_id text,product_id uuid,status text,realm text,
          client_kind text,release_channel text,token_endpoint_auth_method text,
          redirect_uris text[] NOT NULL,post_logout_redirect_uris text[],client_secret_hash text);
        GRANT USAGE ON SCHEMA product,appoidc TO ${prefix}_svc_platform_api;
        GRANT SELECT(id,product_code,deleted_at) ON product.products TO ${prefix}_svc_platform_api;
        GRANT SELECT(product_id,edge_domain) ON product.product_webhooks TO ${prefix}_svc_platform_api;
        GRANT SELECT(client_id,product_id,status,realm,client_kind,release_channel,token_endpoint_auth_method)
          ON appoidc.oidc_clients TO ${prefix}_svc_platform_api;`);
      return fixture;
    };
    const migrate = async (pool: Pool, sql: string) => {
      const client = await pool.connect();
      try {
        await client.query(sql);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    };
    const asRole = (url: string, name: string) => {
      const pool = new Pool({
        connectionString: url,
        options: `-c role=${prefix}_${name}`,
        max: 1,
      });
      clients.push(pool);
      return pool;
    };

    // ========================================================================
    // Compare actual catalog structure and grants, including physical columns.
    // ========================================================================
    const snapshot = async (pool: Pool) => ({
      columns: (
        await pool.query(`SELECT column_name,data_type,character_maximum_length,
          is_nullable,column_default FROM information_schema.columns
          WHERE table_schema='product' AND table_name='office_sessions'
          ORDER BY ordinal_position`)
      ).rows,
      constraints: (
        await pool.query(`SELECT conname,pg_get_constraintdef(oid) AS definition
          FROM pg_constraint WHERE conrelid='product.office_sessions'::regclass
          ORDER BY conname`)
      ).rows,
      indexes: (
        await pool.query(`SELECT indexname,indexdef FROM pg_indexes
          WHERE schemaname='product' AND tablename='office_sessions' ORDER BY indexname`)
      ).rows,
      trigger: (
        await pool.query(`SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger
          WHERE tgrelid='product.office_sessions'::regclass AND NOT tgisinternal`)
      ).rows,
      guard: (
        await pool.query(
          `SELECT pg_get_functiondef('product.guard_office_session()'::regprocedure) AS definition`,
        )
      ).rows,
      clientColumns: (
        await pool.query(
          `SELECT column_name,
          has_column_privilege($1,'appoidc.oidc_clients',column_name,'SELECT') AS readable,
          has_column_privilege($1,'appoidc.oidc_clients',column_name,'UPDATE') AS writable
          FROM information_schema.columns
          WHERE table_schema='appoidc' AND table_name='oidc_clients'
          ORDER BY ordinal_position`,
          [`${prefix}_svc_platform_api`],
        )
      ).rows,
      privileges: await Promise.all(
        names.map(async (name) => ({
          name,
          table: (
            await pool.query(
              `SELECT privilege,
              has_table_privilege($1,'product.office_sessions',privilege) AS allowed
              FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS privileges(privilege)
              ORDER BY privilege`,
              [`${prefix}_${name}`],
            )
          ).rows,
          columns: (
            await pool.query(
              `SELECT column_name,
              has_column_privilege($1,'product.office_sessions',column_name,'UPDATE') AS updatable
              FROM information_schema.columns
              WHERE table_schema='product' AND table_name='office_sessions'
              ORDER BY ordinal_position`,
              [`${prefix}_${name}`],
            )
          ).rows,
        })),
      ),
    });

    try {
      for (const role of roles)
        await admin.query(`CREATE ROLE ${role} NOLOGIN`);
      const foundation = mapRoles(
        await file("migrations/2027-01-09-office-sessions.sql"),
      );
      const lifecycle = mapRoles(
        await file("migrations/2027-01-11-office-enrollment-lifecycle.sql"),
      );
      const explicitRevision = await file(
        "migrations/2027-01-12-office-profile-revision-explicit.sql",
      );
      const finalMigration = mapRoles(
        await file("migrations/2027-01-13-office-product-module.sql"),
      );
      const legacy = async (pool: Pool) => {
        for (const sql of [foundation, lifecycle, explicitRevision])
          await migrate(pool, sql);
      };

      // ======================================================================
      // A nonempty legacy profile or session blocks the entire transition.
      // ======================================================================
      const profiles = await createFixture("profiles");
      await legacy(profiles.pool);
      const enrolledProduct = randomUUID();
      await profiles.pool.query("INSERT INTO product.products(id) VALUES($1)", [
        enrolledProduct,
      ]);
      await profiles.pool.query(
        `INSERT INTO product.office_profiles
        (product_id,release_channel,enabled,download_domain)
        VALUES($1,'stable',true,'legacy.example.test')`,
        [enrolledProduct],
      );
      const oldProfile = (
        await profiles.pool.query("SELECT * FROM product.office_profiles")
      ).rows;
      await expect(migrate(profiles.pool, finalMigration)).rejects.toThrow(
        "OFFICE_LEGACY_PROFILES_NOT_EMPTY",
      );
      expect(
        (await profiles.pool.query("SELECT * FROM product.office_profiles"))
          .rows,
      ).toEqual(oldProfile);
      expect(
        (
          await profiles.pool
            .query(`SELECT column_name FROM information_schema.columns
        WHERE table_schema='product' AND table_name='office_sessions'
        AND column_name='profile_revision'`)
        ).rowCount,
      ).toBe(1);

      const sessions = await createFixture("sessions");
      await legacy(sessions.pool);
      const legacyProduct = randomUUID();
      await sessions.pool.query("INSERT INTO product.products(id) VALUES($1)", [
        legacyProduct,
      ]);
      await sessions.pool.query(
        `INSERT INTO product.office_sessions
        (id,product_id,context,resource_id,resource_version,document_key,expires_at,
         lease_expires_at,edit_deadline,profile_revision,mode,acl_revision)
        VALUES($1,$2,'{}','legacy-doc','v1','legacy-key',now()+interval '5 minutes',
         now()+interval '5 minutes',now()+interval '5 minutes',1,'edit','legacy-acl')`,
        [randomUUID(), legacyProduct],
      );
      const oldSessions = (
        await sessions.pool.query("SELECT * FROM product.office_sessions")
      ).rows;
      await expect(migrate(sessions.pool, finalMigration)).rejects.toThrow(
        "OFFICE_LEGACY_SESSIONS_NOT_EMPTY",
      );
      expect(
        (await sessions.pool.query("SELECT * FROM product.office_sessions"))
          .rows,
      ).toEqual(oldSessions);
      expect(
        (await sessions.pool.query("SELECT * FROM product.office_profiles"))
          .rows,
      ).toEqual([]);

      // ======================================================================
      // Exercise the real fresh-install Office grant blocks after broad grants.
      // ======================================================================
      const fresh = await createFixture("fresh");
      await fresh.pool.query(await file("ddl/44_office_sessions.sql"));
      await fresh.pool
        .query(`GRANT USAGE ON SCHEMA product TO ${roles.join(",")};
        GRANT SELECT,INSERT,UPDATE,DELETE ON product.office_sessions TO ${roles.join(",")};
        GRANT UPDATE(id,created_at) ON product.office_sessions TO ${prefix}_platform_svc;
        GRANT SELECT(id),UPDATE(context) ON product.office_sessions TO ${prefix}_svc_opera_bff;`);
      const serviceRoles = await file("ddl/97_service_roles.sql");
      const columnLocks = await file("ddl/98_column_locks.sql");
      const clientRead = serviceRoles.match(
        /GRANT SELECT\(client_id,product_id,status,realm,client_kind,release_channel,token_endpoint_auth_method[^;]*ON appoidc\.oidc_clients TO svc_platform_api;/u,
      )?.[0];
      if (!clientRead)
        throw new Error("Missing product-client column read grant");
      expect(clientRead).toContain("redirect_uris");
      expect(clientRead).not.toContain("post_logout_redirect_uris");
      const officeRoles = serviceRoles.slice(
        serviceRoles.indexOf(
          "-- Office stores immutable product document bindings",
        ),
        serviceRoles.indexOf("-- The transitional gateway reads enrollment"),
      );
      const officeLocks = columnLocks.slice(
        columnLocks.indexOf("-- The Office trigger additionally freezes"),
        columnLocks.indexOf(
          "REVOKE UPDATE ON product.runtime_gateway_profiles",
        ),
      );
      expect(officeRoles).toContain("GRANT UPDATE(callback_events)");
      expect(officeLocks).toContain("REVOKE UPDATE(id,created_at)");
      await fresh.pool.query(mapRoles(officeRoles));
      await fresh.pool.query(mapRoles(officeLocks));
      await fresh.pool.query(mapRoles(clientRead));

      const forward = await createFixture("forward");
      await legacy(forward.pool);
      await migrate(forward.pool, finalMigration);
      const finalSchema = await snapshot(fresh.pool);
      expect(await snapshot(forward.pool)).toEqual(finalSchema);
      expect(
        finalSchema.columns.map(
          (column: { column_name: string }) => column.column_name,
        ),
      ).toEqual([
        "id",
        "product_id",
        "context",
        "resource_id",
        "resource_version",
        "document_key",
        "mode",
        "save_callback_url",
        "callback_events",
        "created_at",
      ]);
      for (const fixture of [fresh, forward]) {
        expect(
          (
            await fixture.pool.query(`SELECT
          to_regclass('product.office_profiles') AS profiles,
          to_regclass('product.idx_office_sessions_expiry') AS expiry_index,
          to_regprocedure('product.guard_office_profile()') AS profile_guard`)
          ).rows,
        ).toEqual([
          { profiles: null, expiry_index: null, profile_guard: null },
        ]);
      }

      // ======================================================================
      // The actual runtime role reads channel callbacks, never logout or secrets.
      // ======================================================================
      const repositorySource = await readFile(
        new URL(
          "../../../../services/infrastructure/office/src/office-session.repository.ts",
          import.meta.url,
        ),
        "utf8",
      );
      const bindingSql = repositorySource.match(
        /export const OFFICE_PRODUCT_BINDING_SQL = `([\s\S]*?)`;/u,
      )?.[1];
      if (!bindingSql) throw new Error("Missing Office product binding query");
      for (const fixture of [fresh, forward]) {
        const reader = asRole(fixture.url, "svc_platform_api");
        expect(
          (await reader.query("SELECT current_user AS role")).rows,
        ).toEqual([{ role: `${prefix}_svc_platform_api` }]);
        const productId = randomUUID();
        await fixture.pool.query(
          "INSERT INTO product.products(id,product_code) VALUES($1,'example')",
          [productId],
        );
        await fixture.pool.query(
          "INSERT INTO product.product_webhooks VALUES($1,'example.fixture.invalid')",
          [productId],
        );
        for (const channel of ["stable", "beta", "canary"]) {
          const clientId = `example-${channel}`;
          const redirectUris = [
            `https://${channel}.fixture.invalid/auth/callback`,
          ];
          await fixture.pool.query(
            `INSERT INTO appoidc.oidc_clients
            (client_id,product_id,status,realm,client_kind,release_channel,token_endpoint_auth_method,
             redirect_uris,post_logout_redirect_uris,client_secret_hash)
            VALUES($1,$2,'active','customer','product',$3,'client_secret_basic',$4,
             ARRAY['https://accounts.fixture.invalid/logout'],'fixture-only-unreadable')`,
            [clientId, productId, channel, redirectUris],
          );
          expect(
            (await reader.query(bindingSql, ["example", clientId, channel]))
              .rows,
          ).toEqual([
            {
              product_id: productId,
              redirect_uris: redirectUris,
              stable_domain: "example.fixture.invalid",
            },
          ]);
        }
        expect(
          (
            await reader.query(bindingSql, [
              "example",
              "example-canary",
              "beta",
            ])
          ).rows,
        ).toEqual([]);
        for (const statement of [
          "SELECT post_logout_redirect_uris FROM appoidc.oidc_clients",
          "SELECT client_secret_hash FROM appoidc.oidc_clients",
          "SELECT * FROM appoidc.oidc_clients",
          "UPDATE appoidc.oidc_clients SET redirect_uris='{}'",
        ]) {
          await expect(reader.query(statement)).rejects.toMatchObject({
            code: "42501",
          });
        }
      }

      // ======================================================================
      // Runtime inserts and receipts work; every original binding is immutable.
      // ======================================================================
      const api = asRole(forward.url, "svc_platform_api");
      const shared = asRole(forward.url, "platform_svc");
      await forward.pool.query(
        `GRANT USAGE ON SCHEMA product TO ${roles.join(",")}`,
      );
      const product = randomUUID(),
        otherProduct = randomUUID(),
        session = randomUUID();
      await forward.pool.query(
        "INSERT INTO product.products(id) VALUES($1),($2)",
        [product, otherProduct],
      );
      const insertSql = `INSERT INTO product.office_sessions
        (id,product_id,context,resource_id,resource_version,document_key,mode,save_callback_url)
        VALUES($1,$2,'{"productCode":"example","releaseChannel":"stable"}',
        'document-1','version-1','document-key-1','edit','https://example.test/api/office/save')`;
      await api.query(insertSql, [session, product]);
      expect(
        (
          await api.query(
            "SELECT id FROM product.office_sessions WHERE id=$1",
            [session],
          )
        ).rows,
      ).toEqual([{ id: session }]);
      const event = {
        eventId: "save-1",
        status: 6,
        saveUrl: null,
        receivedAt: "2026-12-09T00:00:00.000Z",
      };
      const appendSql = `UPDATE product.office_sessions
        SET callback_events=callback_events||$2::jsonb
        WHERE id=$1 AND NOT callback_events @>
        jsonb_build_array(jsonb_build_object('eventId',$3::text)) RETURNING id`;
      const attempts = await Promise.all([
        api.query(appendSql, [session, JSON.stringify([event]), event.eventId]),
        shared.query(appendSql, [
          session,
          JSON.stringify([event]),
          event.eventId,
        ]),
      ]);
      expect(attempts.map((result) => result.rowCount).sort()).toEqual([0, 1]);
      expect(
        (
          await api.query(appendSql, [
            session,
            JSON.stringify([event]),
            event.eventId,
          ])
        ).rowCount,
      ).toBe(0);
      await api.query(
        "UPDATE product.office_sessions SET callback_events=callback_events WHERE id=$1",
        [session],
      );
      for (const evidence of [[], [{ ...event, status: 2 }]]) {
        await expect(
          api.query(
            "UPDATE product.office_sessions SET callback_events=$2 WHERE id=$1",
            [session, JSON.stringify(evidence)],
          ),
        ).rejects.toThrow("OFFICE_SESSION_IMMUTABLE");
      }
      const manyEvents = Array.from({ length: 70 }, (_, index) => ({
        ...event,
        eventId: `save-${index + 2}`,
      }));
      await api.query(
        "UPDATE product.office_sessions SET callback_events=callback_events||$2::jsonb WHERE id=$1",
        [session, JSON.stringify(manyEvents)],
      );
      expect(
        (
          await api.query(
            "SELECT jsonb_array_length(callback_events) AS count FROM product.office_sessions WHERE id=$1",
            [session],
          )
        ).rows,
      ).toEqual([{ count: 71 }]);

      const anchors = [
        `product_id='${otherProduct}'`,
        "context='{}'",
        "resource_id='other'",
        "resource_version='other'",
        "document_key='other'",
        "mode='view'",
        "save_callback_url='https://other.example.test/save'",
      ];
      for (const assignment of anchors) {
        await expect(
          api.query(
            `UPDATE product.office_sessions SET ${assignment} WHERE id=$1`,
            [session],
          ),
        ).rejects.toMatchObject({ code: "42501" });
      }
      for (const assignment of anchors) {
        await expect(
          shared.query(
            `UPDATE product.office_sessions SET ${assignment} WHERE id=$1`,
            [session],
          ),
        ).rejects.toThrow("OFFICE_SESSION_IMMUTABLE");
      }
      for (const pool of [api, shared]) {
        for (const assignment of ["id=id", "created_at=created_at"]) {
          await expect(
            pool.query(
              `UPDATE product.office_sessions SET ${assignment} WHERE id=$1`,
              [session],
            ),
          ).rejects.toMatchObject({ code: "42501" });
        }
        await expect(
          pool.query("DELETE FROM product.office_sessions WHERE id=$1", [
            session,
          ]),
        ).rejects.toMatchObject({ code: "42501" });
      }
      await expect(
        forward.pool.query(
          "UPDATE product.office_sessions SET id=$2 WHERE id=$1",
          [session, randomUUID()],
        ),
      ).rejects.toThrow("OFFICE_SESSION_IMMUTABLE");
      await expect(
        forward.pool.query(
          "UPDATE product.office_sessions SET created_at=created_at+interval '1 second' WHERE id=$1",
          [session],
        ),
      ).rejects.toThrow("OFFICE_SESSION_IMMUTABLE");
      await expect(
        forward.pool.query("DELETE FROM product.office_sessions WHERE id=$1", [
          session,
        ]),
      ).rejects.toThrow("OFFICE_SESSION_IMMUTABLE");

      // ======================================================================
      // Unrelated service roles have no Office access, including column grants.
      // ======================================================================
      for (const name of names.filter(
        (name) => !["svc_platform_api", "platform_svc"].includes(name),
      )) {
        const denied = asRole(forward.url, name);
        await expect(
          denied.query("SELECT id FROM product.office_sessions"),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          denied.query(insertSql, [randomUUID(), product]),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          denied.query(
            "UPDATE product.office_sessions SET callback_events='[]'",
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          denied.query("DELETE FROM product.office_sessions"),
        ).rejects.toMatchObject({ code: "42501" });
      }

      // Replaying the final migration preserves live sessions and repairs grants.
      const beforeReplay = (
        await forward.pool.query("SELECT * FROM product.office_sessions")
      ).rows;
      await forward.pool
        .query(`GRANT SELECT(id),UPDATE(context) ON product.office_sessions TO ${prefix}_svc_opera_bff;
        GRANT UPDATE(id,created_at) ON product.office_sessions TO ${prefix}_platform_svc;`);
      for (let replay = 0; replay < 2; replay++)
        await migrate(forward.pool, finalMigration);
      expect(
        (await forward.pool.query("SELECT * FROM product.office_sessions"))
          .rows,
      ).toEqual(beforeReplay);
      expect(await snapshot(forward.pool)).toEqual(finalSchema);
    } finally {
      for (const client of clients) await client.end();
      for (const fixture of fixtures) await fixture.pool.end();
      for (const fixture of fixtures)
        await admin.query(`DROP DATABASE IF EXISTS ${fixture.database}`);
      for (const role of [...roles].reverse())
        await admin.query(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    }
  },
  60000,
);

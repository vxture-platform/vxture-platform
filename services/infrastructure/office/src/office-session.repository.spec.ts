/**
 * Office repository query binding and replay receipt refusal tests.
 * @package @vxture/service-office
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { it, expect, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { OfficeSessionService } from "./office-session.service";
import type { Pool } from "pg";
import {
  OfficeSessionRepository,
  OFFICE_AUTHORITY_SQL,
} from "./office-session.repository";
import type { OfficeCaller } from "./office.types";
it("binds all six caller dimensions and performs live subscription/seat/profile checks", async () => {
  const query = vi.fn().mockResolvedValue({ rows: [] }),
    repo = new OfficeSessionRepository({ query } as unknown as Pool);
  const caller: OfficeCaller = {
    userId: "u",
    tenantId: "t",
    workspaceId: "w",
    productCode: "p",
    clientId: "c",
    releaseChannel: "beta",
  };
  expect(await repo.authority(caller)).toBeNull();
  expect(query).toHaveBeenCalledWith(OFFICE_AUTHORITY_SQL, [
    "u",
    "t",
    "w",
    "p",
    "c",
    "beta",
  ]);
  for (const clause of [
    "office_profiles",
    "product_seats",
    "subscriptions",
    "c.realm='customer'",
    "target.client_id='office'",
  ])
    expect(OFFICE_AUTHORITY_SQL).toContain(clause);
});

// ============================================================================
// Caller-provided isolated database only; never use the application's DB URL.
// ============================================================================
it.runIf(Boolean(process.env.OFFICE_TEST_DATABASE_URL))(
  "PostgreSQL migration replay, live admission, concurrent receipts and immutable anchors",
  async () => {
    const pool = new pg.Pool({
      connectionString: process.env.OFFICE_TEST_DATABASE_URL,
    });
    try {
      await pool.query(`CREATE SCHEMA product;CREATE SCHEMA account;CREATE SCHEMA tenancy;CREATE SCHEMA appoidc;CREATE SCHEMA metering;
CREATE TABLE product.products(id uuid PRIMARY KEY,product_code text,status text,deleted_at timestamptz);
CREATE TABLE product.plan_versions(id uuid PRIMARY KEY,is_locked boolean);
CREATE TABLE product.plan_components(plan_version_id uuid,product_id uuid);
CREATE TABLE account.users(id uuid PRIMARY KEY,status text,deleted_at timestamptz);
CREATE TABLE tenancy.tenants(id uuid PRIMARY KEY,status text,deleted_at timestamptz);
CREATE TABLE tenancy.tenant_memberships(user_id uuid,tenant_id uuid,status text);
CREATE TABLE tenancy.workspaces(id uuid PRIMARY KEY,tenant_id uuid,status text,deleted_at timestamptz);
CREATE TABLE tenancy.workspace_memberships(user_id uuid,workspace_id uuid,tenant_id uuid,status text);
CREATE TABLE appoidc.oidc_clients(client_id text,product_id uuid,status text,realm text,client_kind text,release_channel text,token_endpoint_auth_method text);
CREATE TABLE metering.subscriptions(id uuid PRIMARY KEY,plan_version_id uuid,workspace_id uuid,tenant_id uuid,deleted_at timestamptz,status text,start_at timestamptz,end_at timestamptz,trial_end_at timestamptz);
CREATE TABLE metering.product_seats(subscription_id uuid,workspace_id uuid,product_id uuid,user_id uuid,revoked_at timestamptz);`);
      const migration = await readFile(
        new URL(
          "../../../../deploy/database/migrations/2027-01-09-office-sessions.sql",
          import.meta.url,
        ),
        "utf8",
      );
      // The test harness owns these temporary role names; mapping avoids changing
      // permissions or membership of any existing local service role.
      const prefix = process.env.OFFICE_TEST_ROLE_PREFIX!;
      let sql = migration;
      for (const role of [
        "svc_platform_api",
        "svc_auth_bff",
        "svc_admin_bff",
        "svc_opera_bff",
        "svc_console_bff",
        "platform_svc",
      ])
        sql = sql.replaceAll(role, `${prefix}_${role}`);
      let lifecycle = await readFile(
        new URL(
          "../../../../deploy/database/migrations/2027-01-11-office-enrollment-lifecycle.sql",
          import.meta.url,
        ),
        "utf8",
      );
      for (const role of [
        "svc_platform_api",
        "svc_auth_bff",
        "svc_admin_bff",
        "svc_opera_bff",
        "svc_console_bff",
        "platform_svc",
      ])
        lifecycle = lifecycle.replaceAll(role, `${prefix}_${role}`);
      const explicitRevision = await readFile(
        new URL(
          "../../../../deploy/database/migrations/2027-01-12-office-profile-revision-explicit.sql",
          import.meta.url,
        ),
        "utf8",
      );
      for (let replay = 0; replay < 2; replay++) {
        for (const migrationSql of [sql, lifecycle, explicitRevision])
          await pool.query(migrationSql);
      }
      expect(
        (
          await pool.query(
            `SELECT column_default FROM information_schema.columns
             WHERE table_schema='product' AND table_name='office_sessions' AND column_name='profile_revision'`,
          )
        ).rows,
      ).toEqual([{ column_default: null }]);
      const productId = randomUUID(),
        userId = randomUUID(),
        tenantId = randomUUID(),
        workspaceId = randomUUID(),
        planId = randomUUID(),
        subscriptionId = randomUUID();
      const caller: OfficeCaller = {
        userId,
        tenantId,
        workspaceId,
        productCode: "jadera",
        clientId: "jadera-client",
        releaseChannel: "stable",
      };
      await pool.query(
        `INSERT INTO product.products VALUES($1,'jadera','active',null);`,
        [productId],
      );
      await pool.query(`INSERT INTO account.users VALUES($1,'active',null)`, [
        userId,
      ]);
      await pool.query(`INSERT INTO tenancy.tenants VALUES($1,'active',null)`, [
        tenantId,
      ]);
      await pool.query(
        `INSERT INTO tenancy.workspaces VALUES($1,$2,'active',null)`,
        [workspaceId, tenantId],
      );
      await pool.query(
        `INSERT INTO tenancy.tenant_memberships VALUES($1,$2,'active')`,
        [userId, tenantId],
      );
      await pool.query(
        `INSERT INTO tenancy.workspace_memberships VALUES($1,$2,$3,'active')`,
        [userId, workspaceId, tenantId],
      );
      await pool.query(
        `INSERT INTO appoidc.oidc_clients VALUES('jadera-client',$1,'active','customer','product','stable','client_secret_basic'),('office',null,'active','customer','platform','stable','client_secret_basic')`,
        [productId],
      );
      await pool.query(`INSERT INTO product.plan_versions VALUES($1,true)`, [
        planId,
      ]);
      await pool.query(`INSERT INTO product.plan_components VALUES($1,$2)`, [
        planId,
        productId,
      ]);
      await pool.query(
        `INSERT INTO metering.subscriptions VALUES($1,$2,$3,$4,null,'active',now()-interval '1day',null,null)`,
        [subscriptionId, planId, workspaceId, tenantId],
      );
      await pool.query(
        `INSERT INTO metering.product_seats VALUES($1,$2,$3,$4,null)`,
        [subscriptionId, workspaceId, productId, userId],
      );
      const repo = new OfficeSessionRepository(pool);
      expect(await repo.authority(caller)).toBeNull();
      await pool.query(
        `INSERT INTO product.office_profiles(product_id,release_channel,enabled,download_domain) VALUES($1,'stable',true,'jadera.test')`,
        [productId],
      );
      expect(await repo.authority(caller)).toMatchObject({ productId });
      expect(
        await repo.authority({ ...caller, releaseChannel: "beta" }),
      ).toBeNull();
      let clock = Date.now();
      const service = new OfficeSessionService(repo, {
        enabled: true,
        documentServerOrigin: "https://office.test",
        callbackBase: "https://platform.test",
        jwtSecret: "fixture-only-secret".repeat(3),
        now: () => clock++,
      });
      // The runtime must explicitly bind the enrollment generation at creation.
      await expect(
        pool.query(
          `INSERT INTO product.office_sessions(id,product_id,context,resource_id,resource_version,document_key,
           expires_at,mode,acl_revision,lease_expires_at,edit_deadline)
           VALUES($1,$2,$3,'missing-revision','v1','missing-revision-key',now()+interval '8 hours 15 minutes',
           'edit','acl1',now()+interval '15 minutes',now()+interval '8 hours')`,
          [randomUUID(), productId, JSON.stringify(caller)],
        ),
      ).rejects.toMatchObject({ code: "23502", column: "profile_revision" });
      const session = await service.create(caller, {
        resourceId: "doc",
        version: "v1",
        aclRevision: "acl1",
        title: "test",
        fileType: "docx",
        mode: "edit",
        downloadUrl: "https://jadera.test/file",
      });
      const persisted = (await repo.read(session.sessionId))!;
      expect(persisted).toMatchObject({
        profileRevision: "1",
        leaseExpiresAt: session.leaseExpiresAt,
        editDeadline: session.editDeadline,
        expiresAt: session.expiresAt,
      });
      expect(
        Date.parse(persisted.expiresAt) - Date.parse(persisted.editDeadline),
      ).toBe(15 * 60 * 1000);
      const event = {
        eventId: "event-1",
        status: 4,
        saveUrl: null,
        receivedAt: new Date().toISOString(),
      };
      await Promise.all([
        repo.append(session.sessionId, event),
        repo.append(session.sessionId, event),
      ]);
      expect((await repo.read(session.sessionId))!.callbackEvents).toHaveLength(
        1,
      );
      await expect(
        pool.query(
          `UPDATE product.office_sessions SET resource_version='v2' WHERE id=$1`,
          [session.sessionId],
        ),
      ).rejects.toThrow("OFFICE_SESSION_IMMUTABLE");
      await expect(
        pool.query(
          `UPDATE product.office_sessions SET callback_events='[]' WHERE id=$1`,
          [session.sessionId],
        ),
      ).rejects.toThrow("OFFICE_SESSION_IMMUTABLE");
      await pool.query(`UPDATE metering.product_seats SET revoked_at=now()`);
      expect(await repo.authority(caller)).toBeNull();
      const connection = await pool.connect();
      try {
        await connection.query(`SET ROLE ${prefix}_svc_platform_api`);
        expect(
          (
            await connection.query(
              "SELECT count(*) FROM product.office_sessions",
            )
          ).rows[0].count,
        ).toBe("1");
        await expect(
          connection.query(`UPDATE product.office_profiles SET enabled=false`),
        ).rejects.toThrow();
        await expect(
          connection.query(
            `UPDATE product.office_sessions SET resource_version='v2'`,
          ),
        ).rejects.toThrow();
        await connection.query("RESET ROLE");
      } finally {
        connection.release();
      }
    } finally {
      await pool.end();
    }
  },
  30000,
);
it("does not invent a successful receipt when atomic update and read find no session", async () => {
  const query = vi
    .fn()
    .mockResolvedValueOnce({ rowCount: 0, rows: [] })
    .mockResolvedValueOnce({ rows: [] });
  const repo = new OfficeSessionRepository({ query } as unknown as Pool);
  await expect(
    repo.append("id", {
      eventId: "event",
      status: 4,
      saveUrl: null,
      receivedAt: new Date().toISOString(),
    }),
  ).rejects.toThrow();
});

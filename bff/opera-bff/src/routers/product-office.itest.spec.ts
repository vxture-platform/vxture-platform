/**
 * Real enrollment transactions, least-privilege roles and concurrency.
 * @package @vxture/bff-opera
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-06
 */
import { it, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Request } from "express";
import { ProductOfficeRouter } from "./product-office.router";
import type { RequestContext } from "../types/request-context";

// ============================================================================
// A caller-provided test admin creates and removes only a random owned database.
// ============================================================================
it.runIf(Boolean(process.env.OFFICE_TEST_ADMIN_URL))(
  "Office enrollment PostgreSQL roles, migration replay and conflict fencing",
  async () => {
    const adminUrl = process.env.OFFICE_TEST_ADMIN_URL!;
    const admin = new Pool({ connectionString: adminUrl, max: 1 });
    const suffix = randomUUID().replaceAll("-", "");
    const database = `p6_office_enroll_${suffix}`;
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
    let root: Pool | undefined, opera: Pool | undefined;
    try {
      await admin.query(`CREATE DATABASE ${database}`);
      const url = new URL(adminUrl);
      url.pathname = `/${database}`;
      root = new Pool({ connectionString: url.href, max: 2 });
      for (const role of roles) await root.query(`CREATE ROLE ${role} NOLOGIN`);
      await root.query(`CREATE SCHEMA product; CREATE SCHEMA appoidc; CREATE SCHEMA support;
      CREATE TABLE product.products(id uuid PRIMARY KEY,product_code text,product_name text,deleted_at timestamptz);
      CREATE TABLE product.product_webhooks(product_id uuid PRIMARY KEY,edge_domain text);
      CREATE TABLE appoidc.oidc_clients(client_id text,product_id uuid,release_channel text,status text,realm text,client_kind text,token_endpoint_auth_method text);
      CREATE TABLE support.audit_logs(actor_type text,actor_console text,actor_id uuid,action text,result text,resource_type text,resource_id text,before jsonb,after jsonb,ip_address text,user_agent text);`);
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
      const foundation = mapRoles(
        await file("migrations/2027-01-09-office-sessions.sql"),
      );
      await root.query(foundation);
      const legacyProduct = randomUUID(),
        legacySession = randomUUID();
      await root.query(
        `INSERT INTO product.products VALUES($1,'legacy-office','Legacy',NULL)`,
        [legacyProduct],
      );
      await root.query(
        `INSERT INTO product.office_sessions(id,product_id,context,resource_id,resource_version,document_key,expires_at,mode,acl_revision)
      VALUES($1,$2,'{}','legacy-doc','v1','legacy-key',now()+interval '5 minutes','edit','acl1')`,
        [legacySession, legacyProduct],
      );
      const oldExpiry = (
        await root.query(
          `SELECT expires_at FROM product.office_sessions WHERE id=$1`,
          [legacySession],
        )
      ).rows[0].expires_at;
      const migration = mapRoles(
        await file("migrations/2027-01-11-office-enrollment-lifecycle.sql"),
      );
      const explicitRevision = await file(
        "migrations/2027-01-12-office-profile-revision-explicit.sql",
      );
      // Replay the full released chain, preserving the original admission limit.
      for (let replay = 0; replay < 2; replay++) {
        for (const sql of [foundation, migration, explicitRevision])
          await root.query(sql);
        expect(
          (
            await root.query(
              `SELECT column_default FROM information_schema.columns
               WHERE table_schema='product' AND table_name='office_sessions' AND column_name='profile_revision'`,
            )
          ).rows,
        ).toEqual([{ column_default: null }]);
      }
      const preserved = (
        await root.query(
          `SELECT expires_at,edit_deadline,lease_expires_at,profile_revision::text FROM product.office_sessions WHERE id=$1`,
          [legacySession],
        )
      ).rows[0];
      expect(preserved.expires_at).toEqual(oldExpiry);
      expect(preserved.edit_deadline).toEqual(oldExpiry);
      expect(preserved.lease_expires_at).toEqual(oldExpiry);
      expect(preserved.profile_revision).toBe("1");
      // Each statement uses its own transaction so a rejection cannot mask later checks.
      const explicitSession = randomUUID();
      await expect(
        root.query(
          `INSERT INTO product.office_sessions(id,product_id,context,resource_id,resource_version,document_key,expires_at,mode,acl_revision,lease_expires_at,edit_deadline)
           SELECT $1,product_id,context,'missing-revision',resource_version,'missing-revision-key',expires_at,mode,acl_revision,lease_expires_at,edit_deadline
           FROM product.office_sessions WHERE id=$2`,
          [explicitSession, legacySession],
        ),
      ).rejects.toMatchObject({ code: "23502", column: "profile_revision" });
      expect(
        (
          await root.query(
            `INSERT INTO product.office_sessions(id,product_id,context,resource_id,resource_version,document_key,expires_at,mode,acl_revision,lease_expires_at,edit_deadline,profile_revision)
             SELECT $1,product_id,context,'explicit-revision',resource_version,'explicit-revision-key',expires_at,mode,acl_revision,lease_expires_at,edit_deadline,profile_revision
             FROM product.office_sessions WHERE id=$2 RETURNING profile_revision::text`,
            [explicitSession, legacySession],
          )
        ).rows,
      ).toEqual([{ profile_revision: "1" }]);
      const role = `${prefix}_svc_opera_bff`;
      await root.query(`GRANT USAGE ON SCHEMA product,appoidc,support TO ${role};
      GRANT SELECT ON product.products,product.product_webhooks,appoidc.oidc_clients TO ${role};
      GRANT UPDATE(product_name) ON product.products TO ${role}; GRANT INSERT ON support.audit_logs TO ${role};`);
      const product = randomUUID();
      await root.query(
        `INSERT INTO product.products VALUES($1,'generic-agent','Generic',NULL)`,
        [product],
      );
      await root.query(
        `INSERT INTO product.product_webhooks VALUES($1,'generic.example.test')`,
        [product],
      );
      await root.query(
        `INSERT INTO appoidc.oidc_clients VALUES('generic-client',$1,'stable','active','customer','product','client_secret_basic')`,
        [product],
      );
      opera = new Pool({
        connectionString: url.href,
        options: `-c role=${role}`,
        max: 2,
      });
      const router = new ProductOfficeRouter(opera);
      const req = {
        operator: { id: randomUUID() },
        capabilities: ["integration:product.manage"],
        query: {},
        headers: {},
        socket: { remoteAddress: "127.0.0.1" },
      } as unknown as Request & RequestContext;
      const input = {
        enabled: true,
        downloadDomain: "generic.example.test",
        revision: "0",
      };
      expect((await router.read(req, product, "stable")).revision).toBe("0");
      const results = await Promise.allSettled([
        router.save(req, product, "stable", input),
        router.save(req, product, "stable", input),
      ]);
      expect(
        results.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect(
        results.filter((result) => result.status === "rejected"),
      ).toHaveLength(1);
      expect(
        (await root.query("SELECT count(*) FROM support.audit_logs")).rows[0]
          .count,
      ).toBe("1");
      await expect(
        router.save(req, product, "stable", {
          ...input,
          revision: "1",
          downloadDomain: "other.example.test",
        }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        router.save(req, product, "beta", input),
      ).rejects.toMatchObject({ status: 400 });
      const disabled = await router.save(req, product, "stable", {
        ...input,
        revision: "1",
        enabled: false,
      });
      expect(disabled.revision).toBe("2");
      await expect(
        opera.query("UPDATE product.office_profiles SET revision=1"),
      ).rejects.toThrow();
      await expect(
        opera.query("UPDATE product.office_sessions SET context='{}'"),
      ).rejects.toThrow();
      expect(
        (await root.query("SELECT count(*) FROM support.audit_logs")).rows[0]
          .count,
      ).toBe("2");
    } finally {
      await opera?.end();
      await root?.end();
      await admin.query(`DROP DATABASE IF EXISTS ${database}`);
      for (const role of [...roles].reverse())
        await admin.query(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    }
  },
  30000,
);

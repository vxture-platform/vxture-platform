/**
 * Enrollment capability, step-up and strict command boundaries.
 * @package @vxture/bff-opera
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-06
 */
import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import type { Request } from "express";
import type { Pool } from "pg";
import {
  ProductOfficeRouter,
  parseOfficeEnrollment,
} from "./product-office.router";
import { REQUIRE_STEP_UP } from "../auth/step-up.decorator";
import type { RequestContext } from "../types/request-context";

const body = {
  enabled: true,
  downloadDomain: "agent.example.test",
  revision: "0",
};
describe("Office enrollment", () => {
  it("refuses caller identity, provider secrets, URLs and lossy revisions", () => {
    for (const patch of [
      { productId: "other" },
      { jwtSecret: "secret" },
      { clientId: "other" },
      { downloadDomain: "https://agent.example.test/file" },
      { downloadDomain: "127.0.0.1:8080" },
      { revision: 1 },
      { revision: "-1" },
      { enabled: "true" },
    ])
      expect(() => parseOfficeEnrollment({ ...body, ...patch })).toThrow();
    expect(parseOfficeEnrollment(body)).toEqual(body);
  });
  it("requires management step-up and rejects unprivileged access before SQL", async () => {
    expect(
      Reflect.getMetadata(REQUIRE_STEP_UP, ProductOfficeRouter.prototype.save),
    ).toBe(true);
    const pool = { query: vi.fn(), connect: vi.fn() };
    const router = new ProductOfficeRouter(pool as unknown as Pool);
    const req = {
      operator: { id: "11111111-1111-4111-8111-111111111111" },
      capabilities: [],
      query: {},
    } as unknown as Request & RequestContext;
    await expect(
      router.read(req, req.operator!.id, "stable"),
    ).rejects.toThrow();
    await expect(
      router.save(req, req.operator!.id, "stable", body),
    ).rejects.toThrow();
    expect(pool.query).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });
});

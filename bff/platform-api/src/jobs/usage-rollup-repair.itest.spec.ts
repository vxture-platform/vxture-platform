/**
 * Verify the metering recovery command against an isolated PostgreSQL instance.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-31
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { runUsageRollupRepair } from "./usage-rollup-repair";

afterEach(() => vi.unstubAllEnvs());

describe("usage rollup repair command", () => {
  it("rejects non-canonical, non-increasing and unrecognized arguments before connecting", async () => {
    vi.stubEnv("USAGE_ROLLUP_DATABASE_URL", "");
    const start = "2026-12-30T08:00:00Z";
    const end = "2026-12-30T09:00:00Z";
    for (const args of [
      [],
      ["2026-02-30T08:00:00Z", end],
      ["2026-12-30T08:10:00Z", end],
      [start, start],
      [end, start],
      [start, end, "--force"],
    ]) {
      await expect(runUsageRollupRepair(args)).rejects.toThrow("Usage:");
    }
    await expect(runUsageRollupRepair([start, end])).rejects.toThrow(
      "requires the svc_usage_rollup role",
    );
  });
});

const DB = process.env.USAGE_ROLLUP_REPAIR_ITEST_URL;

describe.skipIf(!DB)(
  "usage rollup repair command with a dedicated role",
  () => {
    it("previews by default and persists only when asked to apply", async () => {
      const url = new URL(DB!);
      if (
        url.hostname !== "127.0.0.1" ||
        url.username !== "svc_usage_rollup" ||
        url.pathname !== "/metering_batch4"
      ) {
        throw new Error(
          "An isolated loopback metering_batch4 database is required",
        );
      }
      vi.stubEnv("USAGE_ROLLUP_DATABASE_URL", url.href);
      const to = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 9 * 3_600_000;
      const utc = (value: number) =>
        new Date(value).toISOString().replace(".000Z", "Z");
      const range = [utc(to - 3_600_000), utc(to)];

      await expect(runUsageRollupRepair(range)).resolves.toMatchObject({
        mode: "preview",
        updatedRows: 0,
      });
      await expect(
        runUsageRollupRepair([...range, "--apply"]),
      ).resolves.toMatchObject({
        mode: "apply",
        missingSourceBuckets: 0,
      });
    });
  },
);

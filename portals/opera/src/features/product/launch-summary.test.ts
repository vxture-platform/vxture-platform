/**
 * Launch summaries must retain failures and unconfirmed evidence after release.
 * @package @vxture/opera
 * @layer Presentation
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { describe, expect, it } from "vitest";
import { CHECKLIST_STAGES } from "./lifecycle";
import { summarizeLaunchChecks, type LaunchSummaryRow } from "./launch-summary";

function passingRows(): LaunchSummaryRow[] {
  return CHECKLIST_STAGES.map(({ key }) => ({
    stage: key,
    required: true,
    status: "pass",
  }));
}

describe("launch evidence summary", () => {
  it("completes only when all four stages have passing required evidence", () => {
    expect(summarizeLaunchChecks(passingRows())).toMatchObject({
      complete: true,
      failed: 0,
      pending: 0,
    });
  });

  it.each(["fail", "pending", "unchecked", "probing"] as const)(
    "retains a required %s regardless of other passing stages",
    (status) => {
      const rows = passingRows();
      rows[1]!.status = status;
      const result = summarizeLaunchChecks(rows);
      expect(result.complete).toBe(false);
      expect(result.stages[1]!.complete).toBe(false);
      expect(result.failed).toBe(status === "fail" ? 1 : 0);
      expect(result.pending).toBe(status === "fail" ? 0 : 1);
    },
  );

  it("counts failed checks and manual confirmations independently", () => {
    const result = summarizeLaunchChecks([
      ...passingRows(),
      { stage: "configure", required: true, status: "fail" },
      { stage: "verify", required: true, status: "fail" },
      { stage: "prelaunch", required: true, status: "pending" },
    ]);
    expect(result).toMatchObject({ complete: false, failed: 2, pending: 1 });
  });

  it("does not count advisory evidence as a mandatory failure", () => {
    expect(
      summarizeLaunchChecks([
        ...passingRows(),
        { stage: "verify", required: false, status: "fail" },
      ]).complete,
    ).toBe(true);
  });

  it("cannot complete an empty or missing stage", () => {
    expect(summarizeLaunchChecks([]).complete).toBe(false);
    expect(summarizeLaunchChecks(passingRows().slice(1)).complete).toBe(false);
  });
  it("explicitly inapplicable required evidence is neither a failure nor pending", () => {
    const rows = passingRows();
    rows[2]!.status = "skipped";
    rows[3]!.status = "skipped";
    rows[2]!.required = false;
    rows[3]!.required = false;
    expect(summarizeLaunchChecks(rows)).toMatchObject({
      complete: true,
      failed: 0,
      pending: 0,
    });
  });
});
